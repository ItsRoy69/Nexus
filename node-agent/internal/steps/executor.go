// Package steps runs one verified job's step on this node: pull, start, health_check,
// switch_traffic, stop, run_suite and bake, each idempotent except run_suite (C8 kinds table).
// It reports facts only; what happens next is the orchestrator's decision (D16).
package steps

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/artifact"
	"nexus.local/node-agent/internal/health"
	"nexus.local/node-agent/internal/manager"
	"nexus.local/node-agent/internal/profile"
	"nexus.local/node-agent/internal/redact"
	"nexus.local/node-agent/internal/traffic"
	"nexus.local/node-agent/internal/verify"
)

var envKeyPattern = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)

// Config is everything the executor needs; the agent builds it once.
type Config struct {
	ReleasesDir  string
	SecretsDir   string // optional: <dir>/<service>.env holds that service's secrets (mode 0600)
	NodeName     string
	Region       string
	WorkloadUser string
	Fetcher      *artifact.Fetcher
	Limits       artifact.Limits
	Registry     *Registry
	Managers     map[string]manager.Manager
	Cron         *manager.Cron
	Container    *manager.Container
	Traffic      traffic.Adapter
	Interp       profile.Interpreters
	Redact       *redact.Redactor
	PortMin      int
	PortMax      int
	Now          func() time.Time
}

// Outcome is a step's result as the node reports it.
type Outcome struct {
	Type        string // succeeded, failed or canceled
	ErrorCode   contracts.StepErrorCode
	Message     string
	Output      map[string]any
	SideEffects contracts.NodeSideEffects
	CPUMs       int64
	WallMs      int64
}

// Executor runs steps, one at a time per site and service.
type Executor struct {
	cfg   Config
	locks sync.Map // site key + service → *sync.Mutex
}

// New returns an executor.
func New(cfg Config) *Executor {
	if cfg.PortMin == 0 {
		cfg.PortMin, cfg.PortMax = 20000, 29999
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Redact == nil {
		cfg.Redact = redact.New()
	}
	return &Executor{cfg: cfg}
}

// SiteKey is the short, stable name a site gets on the node: process names, folders and routes.
func SiteKey(siteID string) string {
	sum := sha256.Sum256([]byte(siteID))
	return hex.EncodeToString(sum[:])[:12]
}

// ReleaseDir is where a version of a site's service is unpacked.
func (e *Executor) ReleaseDir(siteKey, service, version string) string {
	return filepath.Join(e.cfg.ReleasesDir, siteKey, service, version)
}

type marker struct {
	SHA256      string `json:"sha256"`
	ExtractedAt string `json:"extractedAt"`
}

func (e *Executor) releaseReady(dir, sha string) bool {
	b, err := os.ReadFile(dir + ".release.json")
	if err != nil {
		return false
	}
	var m marker
	if json.Unmarshal(b, &m) != nil || m.SHA256 != sha {
		return false
	}
	fi, err := os.Stat(dir)
	return err == nil && fi.IsDir()
}

// ResolveRuntime detects an "auto" runtime from a pulled release, for the verifier.
func (e *Executor) ResolveRuntime(job contracts.Job) (string, bool, error) {
	p := job.Params
	if p.Runtime == nil || p.Artifact == nil || p.Runtime.Type != contracts.RuntimeTypeAuto || p.Artifact.Type != "tarball" {
		return "", false, nil
	}
	dir := e.ReleaseDir(SiteKey(job.SiteID), job.Service, job.Version)
	if !e.releaseReady(dir, p.Artifact.SHA256) {
		return "", false, nil
	}
	t, err := profile.Detect(dir, job.Service)
	return t, err == nil, err
}

func (e *Executor) lock(key string) func() {
	m, _ := e.locks.LoadOrStore(key, &sync.Mutex{})
	mu := m.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// Execute runs the job's step. logf receives redacted output lines as they come. When ctx ends
// early the outcome says what the step saw; the caller decides whether that is a cancel, a
// timeout or a shutdown.
func (e *Executor) Execute(ctx context.Context, job contracts.Job, logf func(lines ...string)) Outcome {
	start := e.cfg.Now()
	defer e.lock(SiteKey(job.SiteID) + "/" + job.Service)()
	var out Outcome
	switch job.Kind {
	case contracts.StepKindPull:
		out = e.pull(ctx, job)
	case contracts.StepKindStart:
		out = e.start(ctx, job)
	case contracts.StepKindHealthCheck:
		out = e.health(ctx, job, false)
	case contracts.StepKindBake:
		out = e.health(ctx, job, true)
	case contracts.StepKindSwitchTraffic:
		out = e.switchTraffic(ctx, job)
	case contracts.StepKindStop:
		out = e.stop(ctx, job)
	case contracts.StepKindRunSuite:
		out = e.runSuite(ctx, job, logf)
	default:
		out = failed(contracts.StepErrorCodeUnsupportedRuntime, "kind %s is not supported", job.Kind)
	}
	if out.Output == nil {
		out.Output = map[string]any{}
	}
	if out.SideEffects.Resources == nil {
		out.SideEffects.Resources = []contracts.NodeSideEffectResource{}
	}
	if out.SideEffects.Applied == "" {
		out.SideEffects.Applied = "no"
	}
	out.Message = e.cfg.Redact.String(out.Message)
	out.WallMs = e.cfg.Now().Sub(start).Milliseconds()
	return out
}

func failed(code contracts.StepErrorCode, format string, args ...any) Outcome {
	return Outcome{Type: "failed", ErrorCode: code, Message: fmt.Sprintf(format, args...),
		SideEffects: contracts.NodeSideEffects{Applied: "no", Reversible: true}}
}

func succeeded(output map[string]any, applied bool, res ...contracts.NodeSideEffectResource) Outcome {
	a := "no"
	if applied {
		a = "yes"
	}
	if res == nil {
		res = []contracts.NodeSideEffectResource{}
	}
	return Outcome{Type: "succeeded", Output: output, SideEffects: contracts.NodeSideEffects{Applied: a, Reversible: true, Resources: res}}
}

func instanceBase(siteKey, service string) string { return "nexus-" + siteKey + "-" + service }

func (e *Executor) pull(ctx context.Context, job contracts.Job) Outcome {
	a := *job.Params.Artifact
	if a.Type == "container" {
		if e.cfg.Container == nil {
			return failed(contracts.StepErrorCodeUnsupportedRuntime, "this node has no container manager")
		}
		image, err := manager.PinnedImage(a.Ref, a.SHA256)
		if err != nil {
			return failed(contracts.StepErrorCodePullFailed, "%v", err)
		}
		if e.cfg.Container.ImagePresent(ctx, image) {
			return succeeded(map[string]any{"cached": true, "bytes": 0, "digest": "sha256:" + a.SHA256}, false)
		}
		r, err := e.cfg.Container.Pull(ctx, image)
		if err != nil || r.ExitCode != 0 {
			return failed(contracts.StepErrorCodePullFailed, "image pull failed: %s", tail(r, err))
		}
		return succeeded(map[string]any{"cached": false, "bytes": 0, "digest": "sha256:" + a.SHA256}, true,
			contracts.NodeSideEffectResource{Kind: "image", ID: image, Change: "created"})
	}
	key := SiteKey(job.SiteID)
	dir := e.ReleaseDir(key, job.Service, job.Version)
	if e.releaseReady(dir, a.SHA256) {
		n, _, _ := artifact.HashFile(filepath.Join(e.cfg.Fetcher.CacheDir, a.SHA256+".tgz"))
		return succeeded(map[string]any{"cached": true, "bytes": n, "digest": "sha256:" + a.SHA256}, false)
	}
	res, err := e.cfg.Fetcher.Fetch(ctx, a)
	switch {
	case errors.Is(err, artifact.ErrDigestMismatch):
		return failed(contracts.StepErrorCodeDigestMismatch, "the downloaded artifact's sha256 does not match the plan")
	case err != nil:
		return failed(contracts.StepErrorCodePullFailed, "%v", err)
	}
	if err := artifact.Extract(ctx, res.Path, dir, e.cfg.Limits); err != nil {
		return failed(contracts.StepErrorCodePullFailed, "%v", err)
	}
	m, _ := json.Marshal(marker{SHA256: a.SHA256, ExtractedAt: e.cfg.Now().UTC().Format(time.RFC3339)})
	if err := os.WriteFile(dir+".release.json", m, 0o644); err != nil {
		return failed(contracts.StepErrorCodePullFailed, "record release: %v", err)
	}
	return succeeded(map[string]any{"cached": res.Cached, "bytes": res.Bytes, "digest": res.Digest}, true,
		contracts.NodeSideEffectResource{Kind: "release", ID: job.Service + "@" + job.Version, Change: "created"})
}

// secrets reads <SecretsDir>/<service>.env. A file others can read is refused.
func (e *Executor) secrets(service string) (map[string]string, error) {
	out := map[string]string{}
	if e.cfg.SecretsDir == "" {
		return out, nil
	}
	path := filepath.Join(e.cfg.SecretsDir, service+".env")
	fi, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	if fi.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("secret file for %s must be mode 0600", service)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || !envKeyPattern.MatchString(k) || verify.ReservedEnv(k) {
			return nil, fmt.Errorf("secret file for %s has a bad line", service)
		}
		out[k] = v
		e.cfg.Redact.AddSecret(v)
	}
	return out, sc.Err()
}

func (e *Executor) allocPort(key string) (int, error) {
	used := e.cfg.Registry.UsedPorts()
	span := e.cfg.PortMax - e.cfg.PortMin + 1
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	first := int(h.Sum32() % uint32(span))
	for i := 0; i < span; i++ {
		p := e.cfg.PortMin + (first+i)%span
		if used[p] {
			continue
		}
		ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)))
		if err != nil {
			continue
		}
		_ = ln.Close()
		return p, nil
	}
	return 0, errors.New("no free internal port")
}

func (e *Executor) instance(rec Record, secrets map[string]string) manager.Instance {
	env := map[string]string{}
	for k, v := range rec.Env {
		env[k] = v
	}
	for k, v := range secrets {
		env[k] = v
	}
	return manager.Instance{
		Name: rec.Instance, Base: instanceBase(rec.SiteKey, rec.Service), SiteKey: rec.SiteKey, Service: rec.Service,
		Version: rec.Version, ReleaseDir: rec.ReleaseDir, Argv: rec.Argv, Env: env, Port: rec.Port,
		Image: rec.Image, ContainerPort: 8080, Schedule: rec.Schedule, User: e.cfg.WorkloadUser,
	}
}

func (e *Executor) running(ctx context.Context, rec Record) bool {
	m, ok := e.cfg.Managers[rec.Manager]
	if !ok {
		return false
	}
	ok, err := m.Running(ctx, e.instance(rec, nil))
	return err == nil && ok
}

func (e *Executor) start(ctx context.Context, job contracts.Job) Outcome {
	rt, a := *job.Params.Runtime, *job.Params.Artifact
	key := SiteKey(job.SiteID)
	if rec, ok := e.cfg.Registry.Get(key, job.Service, job.Version); ok && e.running(ctx, rec) {
		return succeeded(map[string]any{"instance": rec.Instance, "internalPort": rec.Port, "runtime": rec.Runtime, "manager": rec.Manager}, false)
	}
	m, ok := e.cfg.Managers[string(rt.Manager)]
	if !ok {
		return failed(contracts.StepErrorCodeUnsupportedRuntime, "process manager %s is not available on this node", rt.Manager)
	}
	rec := Record{SiteID: job.SiteID, SiteKey: key, Service: job.Service, Version: job.Version, Manager: m.Name(),
		Instance: instanceBase(key, job.Service) + "@" + job.Version, Schedule: rt.Schedule, StartedAt: e.cfg.Now().UTC().Format(time.RFC3339)}
	if old, ok := e.cfg.Registry.Get(key, job.Service, job.Version); ok {
		rec.Port, rec.PublicPort = old.Port, old.PublicPort
	}
	if rt.Manager != contracts.ProcessManagerCron && rec.Port == 0 {
		p, err := e.allocPort(rec.Instance)
		if err != nil {
			return failed(contracts.StepErrorCodeStartFailed, "%v", err)
		}
		rec.Port = p
	}
	if job.Params.Port != nil {
		rec.PublicPort = int(*job.Params.Port)
	}
	env := map[string]string{"NODE_NAME": e.cfg.NodeName, "REGION": e.cfg.Region}
	if a.Type == "container" {
		image, err := manager.PinnedImage(a.Ref, a.SHA256)
		if err != nil {
			return failed(contracts.StepErrorCodeStartFailed, "%v", err)
		}
		rec.Image, rec.Runtime = image, "container"
		r := strings.NewReplacer("{port}", "8080", "{version}", job.Version)
		for _, arg := range rt.Entrypoint {
			rec.Argv = append(rec.Argv, r.Replace(arg))
		}
		for k, v := range rt.Env {
			env[k] = v
		}
	} else {
		dir := e.ReleaseDir(key, job.Service, job.Version)
		if !e.releaseReady(dir, a.SHA256) {
			return failed(contracts.StepErrorCodeStartFailed, "%s %s is not pulled on this node", job.Service, job.Version)
		}
		cmd, err := profile.Resolve(profile.Input{Spec: rt, ReleaseDir: dir, Service: job.Service, Version: job.Version, Port: rec.Port, Interp: e.cfg.Interp})
		if err != nil {
			return failed(contracts.StepErrorCodeUnsupportedRuntime, "%v", err)
		}
		rec.Argv, rec.Runtime, rec.ReleaseDir = cmd.Argv, cmd.Type, dir
		for k, v := range cmd.Env {
			env[k] = v
		}
	}
	rec.Env = env
	secrets, err := e.secrets(job.Service)
	if err != nil {
		return failed(contracts.StepErrorCodeStartFailed, "%v", err)
	}
	if err := m.Start(ctx, e.instance(rec, secrets)); err != nil {
		if errors.Is(err, manager.ErrDevOnly) {
			return failed(contracts.StepErrorCodeUnsupportedRuntime, "%v", err)
		}
		return failed(contracts.StepErrorCodeStartFailed, "%v", err)
	}
	if err := e.cfg.Registry.Put(rec); err != nil {
		return Outcome{Type: "failed", ErrorCode: contracts.StepErrorCodeInternal, Message: "started, but could not record the instance: " + err.Error(),
			SideEffects: contracts.NodeSideEffects{Applied: "yes", Reversible: true, Resources: []contracts.NodeSideEffectResource{{Kind: "process", ID: rec.Instance, Change: "created"}}}}
	}
	return succeeded(map[string]any{"instance": rec.Instance, "internalPort": rec.Port, "runtime": rec.Runtime, "manager": rec.Manager}, true,
		contracts.NodeSideEffectResource{Kind: "process", ID: rec.Instance, Change: "created"})
}

func intOr(p *int64, d int) int {
	if p == nil {
		return d
	}
	return int(*p)
}

func (e *Executor) health(ctx context.Context, job contracts.Job, bake bool) Outcome {
	key := SiteKey(job.SiteID)
	rec, ok := e.cfg.Registry.Get(key, job.Service, job.Version)
	if !ok || rec.Port == 0 {
		return failed(contracts.StepErrorCodeHealthCheckFailed, "%s %s is not running with a port on this node", job.Service, job.Version)
	}
	p := job.Params
	spec := health.Spec{Port: rec.Port, Path: p.Path, ExpectStatus: intOr(p.ExpectStatus, 200), Probes: intOr(p.Probes, 4),
		Interval: time.Duration(intOr(p.IntervalSec, 5)) * time.Second, Timeout: time.Duration(intOr(p.ProbeTimeoutSec, 2)) * time.Second}
	if bake {
		spec.Probes = max(1, intOr(p.DurationSec, 60)/intOr(p.IntervalSec, 5))
	}
	probes, passed, err := health.Check(ctx, spec)
	out := map[string]any{"probes": probes, "passed": passed}
	if err != nil {
		o := failed(contracts.StepErrorCodeHealthCheckFailed, "%v", err)
		o.Output = out
		return o
	}
	if !passed {
		good := 0
		for _, pr := range probes {
			if pr.Status == spec.ExpectStatus {
				good++
			}
		}
		o := failed(contracts.StepErrorCodeHealthCheckFailed, "%d of %d probes of %s returned %d", good, len(probes), spec.Path, spec.ExpectStatus)
		o.Output = out
		return o
	}
	return succeeded(out, false)
}

func (e *Executor) switchTraffic(ctx context.Context, job contracts.Job) Outcome {
	key := SiteKey(job.SiteID)
	to, from := job.Params.ToVersion, job.Params.FromVersion
	rec, ok := e.cfg.Registry.Get(key, job.Service, to)
	if !ok {
		return failed(contracts.StepErrorCodeSwitchFailed, "%s %s is not started on this node", job.Service, to)
	}
	if rec.Manager == "cron" {
		if e.cfg.Cron == nil {
			return failed(contracts.StepErrorCodeUnsupportedRuntime, "this node has no cron manager")
		}
		inst := e.instance(rec, nil)
		prev, had, _ := e.cfg.Cron.ActiveVersion(inst)
		if had && prev == to {
			return succeeded(map[string]any{"from": prev, "to": to, "adapter": "cron"}, false)
		}
		if err := e.cfg.Cron.Activate(inst); err != nil {
			return failed(contracts.StepErrorCodeSwitchFailed, "%v", err)
		}
		if v, ok, err := e.cfg.Cron.ActiveVersion(inst); err != nil || !ok || v != to {
			return Outcome{Type: "failed", ErrorCode: contracts.StepErrorCodeTrafficStateUnknown, Message: "cron file could not be read back",
				SideEffects: contracts.NodeSideEffects{Applied: "unknown", Reversible: true, Resources: []contracts.NodeSideEffectResource{}}}
		}
		return succeeded(map[string]any{"from": nullable(prev, had), "to": to, "adapter": "cron"}, true,
			contracts.NodeSideEffectResource{Kind: "schedule", ID: rec.Service, Change: "modified"})
	}
	port := rec.PublicPort
	if job.Params.Port != nil {
		port = int(*job.Params.Port)
	}
	if port == 0 {
		return failed(contracts.StepErrorCodeSwitchFailed, "%s has no public port", job.Service)
	}
	cur, has, curErr := e.cfg.Traffic.Current(ctx, key, job.Service)
	if curErr == nil && has && cur.UpstreamPort == rec.Port && (cur.PublicPort == 0 || cur.PublicPort == port) {
		return succeeded(map[string]any{"from": cur.Version, "to": to, "adapter": e.cfg.Traffic.Name(), "port": port}, false)
	}
	if !e.running(ctx, rec) {
		return failed(contracts.StepErrorCodeSwitchFailed, "%s %s is not running", job.Service, to)
	}
	err := e.cfg.Traffic.Switch(ctx, traffic.Route{SiteKey: key, SiteID: job.SiteID, Service: job.Service, PublicPort: port, Version: to, UpstreamPort: rec.Port})
	switch {
	case errors.Is(err, traffic.ErrUnconfirmed):
		return Outcome{Type: "failed", ErrorCode: contracts.StepErrorCodeTrafficStateUnknown, Message: err.Error(),
			SideEffects: contracts.NodeSideEffects{Applied: "unknown", Reversible: true, Resources: []contracts.NodeSideEffectResource{}}}
	case err != nil:
		return failed(contracts.StepErrorCodeSwitchFailed, "%v", err)
	}
	rec.PublicPort = port
	_ = e.cfg.Registry.Put(rec)
	prev := from
	if has && cur.Version != "" {
		prev = cur.Version
	}
	return succeeded(map[string]any{"from": nullable(prev, prev != ""), "to": to, "adapter": e.cfg.Traffic.Name(), "port": port}, true,
		contracts.NodeSideEffectResource{Kind: "route", ID: job.Service + ":" + strconv.Itoa(port), Change: "modified"})
}

func nullable(s string, ok bool) any {
	if !ok {
		return nil
	}
	return s
}

func (e *Executor) stop(ctx context.Context, job contracts.Job) Outcome {
	key := SiteKey(job.SiteID)
	v := job.Params.StopVersion
	rec, ok := e.cfg.Registry.Get(key, job.Service, v)
	if !ok {
		return succeeded(map[string]any{"stopped": false}, false)
	}
	if rec.Manager == "cron" {
		if e.cfg.Cron != nil {
			if active, had, _ := e.cfg.Cron.ActiveVersion(e.instance(rec, nil)); had && active == v {
				return failed(contracts.StepErrorCodeStopFailed, "%s %s is the scheduled version; switch to another first", job.Service, v)
			}
		}
	} else if cur, has, err := e.cfg.Traffic.Current(ctx, key, job.Service); err == nil && has && cur.UpstreamPort == rec.Port {
		return failed(contracts.StepErrorCodeStopFailed, "%s %s takes the service's traffic; switch it away first", job.Service, v)
	}
	m, ok := e.cfg.Managers[rec.Manager]
	if !ok {
		return failed(contracts.StepErrorCodeStopFailed, "process manager %s is not available on this node", rec.Manager)
	}
	stopped, err := m.Stop(ctx, e.instance(rec, nil))
	if err != nil {
		return failed(contracts.StepErrorCodeStopFailed, "%v", err)
	}
	if err := e.cfg.Registry.Delete(key, job.Service, v); err != nil {
		return failed(contracts.StepErrorCodeStopFailed, "stopped, but could not update the instance list: %v", err)
	}
	if !stopped {
		return succeeded(map[string]any{"stopped": false}, false)
	}
	return succeeded(map[string]any{"stopped": true}, true, contracts.NodeSideEffectResource{Kind: "process", ID: rec.Instance, Change: "deleted"})
}

func (e *Executor) runSuite(ctx context.Context, job contracts.Job, logf func(lines ...string)) Outcome {
	rt, a := *job.Params.Runtime, *job.Params.Artifact
	key := SiteKey(job.SiteID)
	m, ok := e.cfg.Managers[string(rt.Manager)]
	if !ok {
		return failed(contracts.StepErrorCodeUnsupportedRuntime, "process manager %s is not available on this node", rt.Manager)
	}
	env := map[string]string{"NODE_NAME": e.cfg.NodeName, "REGION": e.cfg.Region}
	inst := manager.Instance{Name: instanceBase(key, job.Service) + "-suite@" + job.Version, Base: instanceBase(key, job.Service),
		SiteKey: key, Service: job.Service, Version: job.Version, User: e.cfg.WorkloadUser}
	if a.Type == "container" {
		image, err := manager.PinnedImage(a.Ref, a.SHA256)
		if err != nil {
			return failed(contracts.StepErrorCodeSuiteFailed, "%v", err)
		}
		inst.Image, inst.Argv = image, job.Params.Args
		for k, v := range rt.Env {
			env[k] = v
		}
	} else {
		dir := e.ReleaseDir(key, job.Service, job.Version)
		if !e.releaseReady(dir, a.SHA256) {
			return failed(contracts.StepErrorCodeSuiteFailed, "%s %s is not pulled on this node", job.Service, job.Version)
		}
		cmd, err := profile.Resolve(profile.Input{Spec: rt, ReleaseDir: dir, Service: job.Service, Version: job.Version, Args: job.Params.Args, Interp: e.cfg.Interp})
		if err != nil {
			return failed(contracts.StepErrorCodeUnsupportedRuntime, "%v", err)
		}
		inst.Argv, inst.ReleaseDir = cmd.Argv, dir
		for k, v := range cmd.Env {
			env[k] = v
		}
	}
	secrets, err := e.secrets(job.Service)
	if err != nil {
		return failed(contracts.StepErrorCodeSuiteFailed, "%v", err)
	}
	for k, v := range secrets {
		env[k] = v
	}
	inst.Env = env
	inst.OnLine = func(line string) {
		if logf != nil {
			logf(e.cfg.Redact.String(line))
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(job.TimeoutSec)*time.Second)
	defer cancel()
	res, err := m.RunOnce(runCtx, inst)
	outTail := e.cfg.Redact.Lines(lastLines(string(res.Output), 50))
	out := map[string]any{"exitCode": res.ExitCode, "outputTail": outTail}
	cpu := res.CPU.Milliseconds()
	switch {
	case ctx.Err() != nil:
		return Outcome{Type: "canceled", ErrorCode: contracts.StepErrorCodeCanceled, Message: "suite was stopped", Output: out, CPUMs: cpu,
			SideEffects: contracts.NodeSideEffects{Applied: "no", Reversible: true, Resources: []contracts.NodeSideEffectResource{}}}
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		o := failed(contracts.StepErrorCodeSuiteFailed, "suite ran past its %ds timeout", job.TimeoutSec)
		o.Output, o.CPUMs = out, cpu
		return o
	case errors.Is(err, manager.ErrDevOnly):
		return failed(contracts.StepErrorCodeUnsupportedRuntime, "%v", err)
	case err != nil:
		o := failed(contracts.StepErrorCodeSuiteFailed, "suite could not run: %v", err)
		o.Output = out
		return o
	case res.ExitCode != 0:
		o := failed(contracts.StepErrorCodeSuiteFailed, "suite exited with status %d", res.ExitCode)
		o.Output, o.CPUMs = out, cpu
		return o
	}
	o := succeeded(out, false)
	o.CPUMs = cpu
	return o
}

func lastLines(s string, n int) []string {
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return []string{}
	}
	lines := strings.Split(s, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

func tail(r manager.Result, err error) string {
	if err != nil {
		return err.Error()
	}
	l := lastLines(string(r.Output), 3)
	if len(l) == 0 {
		return fmt.Sprintf("exit status %d", r.ExitCode)
	}
	return strings.Join(l, " | ")
}

// Services lists what runs on the node for heartbeats.
func (e *Executor) Services(ctx context.Context) []contracts.NodeService {
	out := []contracts.NodeService{}
	for _, rec := range e.cfg.Registry.All() {
		if !e.running(ctx, rec) && rec.Manager != "cron" {
			continue
		}
		active := false
		if rec.Manager == "cron" && e.cfg.Cron != nil {
			v, ok, _ := e.cfg.Cron.ActiveVersion(e.instance(rec, nil))
			active = ok && v == rec.Version
		} else if cur, has, err := e.cfg.Traffic.Current(ctx, rec.SiteKey, rec.Service); err == nil && has {
			active = cur.UpstreamPort == rec.Port
		}
		site := rec.SiteID
		out = append(out, contracts.NodeService{SiteID: &site, Service: rec.Service, Version: rec.Version, Active: active})
	}
	return out
}

// Restore starts every recorded instance that is not running when the agent starts: supervised
// processes die with the agent, and systemd instances are started, not enabled, so after a reboot
// the agent brings them back. Scheduled (cron) instances need nothing; containers have a restart
// policy, so they are started only if they are gone.
func (e *Executor) Restore(ctx context.Context) []error {
	var errs []error
	for _, rec := range e.cfg.Registry.All() {
		m, ok := e.cfg.Managers[rec.Manager]
		if !ok || rec.Manager == "cron" || e.running(ctx, rec) {
			continue
		}
		secrets, err := e.secrets(rec.Service)
		if err == nil {
			err = m.Start(ctx, e.instance(rec, secrets))
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("restore %s: %w", rec.Instance, err))
		}
	}
	return errs
}
