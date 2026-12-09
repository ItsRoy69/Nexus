// Package verify runs the checks a node makes before it runs any job (C9), in this order: the
// Ed25519 signature over the canonical job as received with unknown fields refused, the job's
// nodeId, its validity window, the persisted replay store, and the local allowlist. The first
// failure refuses the job with the matching code. Nothing in a job is ever run through a shell.
package verify

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/allow"
	"nexus.local/node-agent/internal/replay"
)

// Tolerance is the clock tolerance on the validity window (C9, E7.8).
const Tolerance = 30 * time.Second

// MaxValidity bounds how far ahead a job may expire, which also bounds the replay store.
const MaxValidity = 48 * time.Hour

// replayRetention keeps a job ID a little past the end of its window.
const replayRetention = 5 * time.Minute

var (
	jobIDPattern   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	serviceName    = regexp.MustCompile(`^[a-z][a-z0-9-]{1,39}$`)
	versionPattern = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`)
	pathPattern    = regexp.MustCompile(`^/[A-Za-z0-9._~/-]{0,200}$`)
	envKeyPattern  = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
	sha256Pattern  = regexp.MustCompile(`^[a-f0-9]{64}$`)
	cronField      = regexp.MustCompile(`^[0-9*/,-]+$`)
)

// Refusal is a job the node won't run, with the code it reports.
type Refusal struct {
	Code    contracts.StepErrorCode
	Message string
}

func (r *Refusal) Error() string { return string(r.Code) + ": " + r.Message }

// RuntimeResolver returns the runtime type a start or run_suite job would run with, detecting
// it from the pulled release when the type is "auto". ok is false when it can't tell yet.
type RuntimeResolver func(job contracts.Job) (runtimeType string, ok bool, err error)

// Verifier holds what the checks need. Keys are the fleet signing keys from enrolment.
type Verifier struct {
	NodeID  string
	Keys    map[string]ed25519.PublicKey
	Replay  *replay.Store
	Allow   contracts.NodeAllowList
	Dev     bool
	Now     func() time.Time
	Resolve RuntimeResolver
}

// Check runs the checks in order. The job is recorded as seen once it passes the replay check,
// so it can never run twice, whatever the allowlist says.
func (v *Verifier) Check(raw []byte) (contracts.Job, *Refusal) {
	job, err := contracts.VerifySignedJobJSON(raw, v.Keys)
	if err != nil {
		return contracts.Job{}, &Refusal{contracts.StepErrorCodeSignatureInvalid, describeSignatureError(err)}
	}
	if !jobIDPattern.MatchString(job.JobID) {
		return job, notAllowed("job has no usable jobId")
	}
	if job.NodeID != v.NodeID {
		return job, &Refusal{contracts.StepErrorCodeWrongNode, "job is addressed to another node"}
	}
	now := v.Now()
	nb, err1 := time.Parse(time.RFC3339Nano, job.NotBefore)
	na, err2 := time.Parse(time.RFC3339Nano, job.NotAfter)
	switch {
	case err1 != nil || err2 != nil || na.Before(nb):
		return job, &Refusal{contracts.StepErrorCodeJobExpired, "job validity window is unreadable"}
	case now.Before(nb.Add(-Tolerance)):
		return job, &Refusal{contracts.StepErrorCodeJobExpired, "job is not valid yet; check the node's clock"}
	case now.After(na.Add(Tolerance)):
		return job, &Refusal{contracts.StepErrorCodeJobExpired, "job has expired"}
	case na.Sub(now) > MaxValidity:
		return job, notAllowed("job validity window is longer than %s", MaxValidity)
	}
	fresh, err := v.Replay.Add(job.JobID, na.Add(Tolerance+replayRetention))
	if err != nil {
		return job, &Refusal{contracts.StepErrorCodeInternal, "can't record the job ID, so the job is not run"}
	}
	if !fresh {
		return job, &Refusal{contracts.StepErrorCodeReplayed, "job was already received"}
	}
	if r := v.checkAllowed(job); r != nil {
		return job, r
	}
	return job, nil
}

// Recheck re-verifies a job this node accepted before it restarted: the signature, the nodeId and
// the allowlist. The replay store already holds the job from its first delivery, so it is not
// consulted; instead inWindow reports whether the job's validity window is still open.
func (v *Verifier) Recheck(raw []byte) (job contracts.Job, inWindow bool, r *Refusal) {
	job, err := contracts.VerifySignedJobJSON(raw, v.Keys)
	if err != nil {
		return contracts.Job{}, false, &Refusal{contracts.StepErrorCodeSignatureInvalid, describeSignatureError(err)}
	}
	if !jobIDPattern.MatchString(job.JobID) {
		return job, false, notAllowed("job has no usable jobId")
	}
	if job.NodeID != v.NodeID {
		return job, false, &Refusal{contracts.StepErrorCodeWrongNode, "job is addressed to another node"}
	}
	now := v.Now()
	nb, err1 := time.Parse(time.RFC3339Nano, job.NotBefore)
	na, err2 := time.Parse(time.RFC3339Nano, job.NotAfter)
	inWindow = err1 == nil && err2 == nil && !now.Before(nb.Add(-Tolerance)) && !now.After(na.Add(Tolerance))
	if r := v.checkAllowed(job); r != nil {
		return job, inWindow, r
	}
	return job, inWindow, nil
}

// PeekJobID returns the jobId of a job that failed verification, so the refusal can be reported
// against it, or "" when there is no usable ID.
func PeekJobID(raw []byte) string {
	var env struct {
		Job struct {
			JobID string `json:"jobId"`
		} `json:"job"`
	}
	if json.Unmarshal(raw, &env) != nil || !jobIDPattern.MatchString(env.Job.JobID) {
		return ""
	}
	return env.Job.JobID
}

func describeSignatureError(err error) string {
	switch {
	case errors.Is(err, contracts.ErrUnknownKey):
		return "job is signed with an unknown key"
	case errors.Is(err, contracts.ErrBadSignature):
		return "job signature does not verify"
	case errors.Is(err, contracts.ErrNonInteger):
		return "job carries a non-integer number, which the signed format refuses"
	}
	msg := err.Error()
	if len(msg) > 200 {
		msg = msg[:200]
	}
	return "job is not in the signed format: " + msg
}

func notAllowed(format string, args ...any) *Refusal {
	return &Refusal{contracts.StepErrorCodeNotAllowed, fmt.Sprintf(format, args...)}
}

func (v *Verifier) checkAllowed(job contracts.Job) *Refusal {
	a := v.Allow
	if !allow.ContainsKind(a.Kinds, job.Kind) {
		return notAllowed("kind %s is not in the allowlist", job.Kind)
	}
	if !serviceName.MatchString(job.Service) {
		return notAllowed("service name is not valid")
	}
	if !allow.Contains(a.Services, job.Service) {
		return notAllowed("service %s is not in the allowlist", job.Service)
	}
	if !versionPattern.MatchString(job.Version) {
		return notAllowed("version is not valid")
	}
	if job.TimeoutSec < 1 || job.TimeoutSec > a.MaxTimeoutSec {
		return notAllowed("timeout of %ds is outside the allowlist's %ds", job.TimeoutSec, a.MaxTimeoutSec)
	}
	if job.SiteID == "" || job.Attempt < 1 || !sha256Pattern.MatchString(job.PlanHash) {
		return notAllowed("job is missing its site, attempt or plan hash")
	}
	p := job.Params
	if p.Port != nil && (*p.Port < 1024 || *p.Port > 65535) {
		return notAllowed("port is outside 1024-65535")
	}
	switch job.Kind {
	case contracts.StepKindPull:
		if p.Artifact == nil {
			return notAllowed("pull needs an artifact")
		}
		return v.checkArtifact(*p.Artifact)
	case contracts.StepKindStart, contracts.StepKindRunSuite:
		if p.Artifact == nil || p.Runtime == nil {
			return notAllowed("%s needs an artifact and a runtime", job.Kind)
		}
		if r := v.checkArtifact(*p.Artifact); r != nil {
			return r
		}
		if len(p.Args) > 64 {
			return notAllowed("too many suite arguments")
		}
		for _, arg := range p.Args {
			if len(arg) > 256 || strings.ContainsAny(arg, "\x00\n\r") {
				return notAllowed("suite argument is not valid")
			}
		}
		return v.checkRuntime(job, *p.Runtime, *p.Artifact)
	case contracts.StepKindHealthCheck, contracts.StepKindBake:
		if !ValidPath(p.Path) {
			return notAllowed("health check target must be a path on the service, such as /healthz (E12.1)")
		}
		if !inRange(p.ExpectStatus, 100, 599) || !inRange(p.Probes, 1, 10) || !inRange(p.IntervalSec, 1, 60) ||
			!inRange(p.ProbeTimeoutSec, 1, 30) || !inRange(p.DurationSec, 1, 3600) {
			return notAllowed("health check settings are out of range")
		}
		if job.Kind == contracts.StepKindBake && p.DurationSec == nil {
			return notAllowed("bake needs durationSec")
		}
	case contracts.StepKindSwitchTraffic:
		if !versionPattern.MatchString(p.ToVersion) {
			return notAllowed("switch_traffic needs toVersion")
		}
		if p.FromVersion != "" && !versionPattern.MatchString(p.FromVersion) {
			return notAllowed("fromVersion is not valid")
		}
	case contracts.StepKindStop:
		if !versionPattern.MatchString(p.StopVersion) {
			return notAllowed("stop needs stopVersion")
		}
	default:
		return notAllowed("kind %s is not supported", job.Kind)
	}
	return nil
}

func (v *Verifier) checkArtifact(a contracts.Artifact) *Refusal {
	if a.Type != "tarball" && a.Type != "container" {
		return notAllowed("artifact type %q is not supported", a.Type)
	}
	if !sha256Pattern.MatchString(a.SHA256) {
		return notAllowed("artifact digest is not a sha256")
	}
	if !allow.SourceAllowed(v.Allow.ArtifactSources, a) {
		return notAllowed("artifact source is not in the allowlist")
	}
	return nil
}

func (v *Verifier) checkRuntime(job contracts.Job, rt contracts.RuntimeSpec, art contracts.Artifact) *Refusal {
	m := string(rt.Manager)
	if !allow.Contains(v.Allow.Managers, m) {
		return notAllowed("manager %q is not in the allowlist", m)
	}
	if rt.Manager == contracts.ProcessManagerSupervised && !v.Dev {
		return notAllowed("the supervised manager runs only in development (--dev)")
	}
	if (art.Type == "container") != (rt.Manager == contracts.ProcessManagerContainer) {
		return notAllowed("container images run only under the container manager, and only images do")
	}
	if rt.Manager == contracts.ProcessManagerCron {
		if job.Kind == contracts.StepKindRunSuite {
			return notAllowed("suites don't run under cron")
		}
		if !ValidCron(rt.Schedule) {
			return notAllowed("cron needs a five-field schedule")
		}
	} else if rt.Schedule != "" {
		return notAllowed("a schedule needs the cron manager")
	}
	switch rt.Launcher {
	case "", contracts.RuntimeLauncherNone:
	case contracts.RuntimeLauncherPm2:
		if rt.Type != contracts.RuntimeTypeNode && rt.Type != contracts.RuntimeTypeAuto {
			return notAllowed("pm2 launches node services only")
		}
	case contracts.RuntimeLauncherUvicorn, contracts.RuntimeLauncherGunicorn:
		if rt.Type != contracts.RuntimeTypePython && rt.Type != contracts.RuntimeTypeAuto {
			return notAllowed("%s launches python services only", rt.Launcher)
		}
	default:
		return notAllowed("launcher %q is not supported", rt.Launcher)
	}
	typ := string(rt.Type)
	if rt.Type == contracts.RuntimeTypeAuto && v.Resolve != nil {
		resolved, ok, err := v.Resolve(job)
		if err != nil {
			return notAllowed("runtime detection failed: %v", err)
		}
		if ok {
			typ = resolved
		}
	}
	if typ == "auto" {
		if !allow.Contains(v.Allow.Runtimes, "auto") {
			return notAllowed("runtime auto is not in the allowlist")
		}
	} else if !allow.Contains(v.Allow.Runtimes, typ) {
		return notAllowed("runtime %s is not in the allowlist", typ)
	}
	for _, arg := range rt.Entrypoint {
		if arg == "" || len(arg) > 512 || strings.ContainsAny(arg, "\x00\n\r") {
			return notAllowed("entrypoint argument is not valid")
		}
	}
	for k, val := range rt.Env {
		if !envKeyPattern.MatchString(k) {
			return notAllowed("environment variable name %q is not valid", k)
		}
		if ReservedEnv(k) {
			return notAllowed("environment variable %s is set by the node and can't be overridden", k)
		}
		if strings.ContainsAny(val, "\x00\n\r") {
			return notAllowed("environment variable %s has a control character", k)
		}
	}
	return nil
}

// ValidPath accepts only a path on the service itself: no scheme, host or port, no dot segments.
func ValidPath(p string) bool {
	if !pathPattern.MatchString(p) || strings.HasPrefix(p, "//") {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// ValidCron accepts a five-field cron schedule of digits, "*", "/", "," and "-".
func ValidCron(s string) bool {
	fields := strings.Fields(s)
	if len(fields) != 5 || len(s) > 100 {
		return false
	}
	for _, f := range fields {
		if !cronField.MatchString(f) {
			return false
		}
	}
	return true
}

// ReservedEnv names the variables the node sets itself or that could change how a program loads.
// The catalog may not set them (they would let a catalog entry run code it does not name).
func ReservedEnv(k string) bool {
	switch k {
	case "PATH", "PORT", "HOST", "NODE_NAME", "REGION",
		// Variables that make an interpreter or shell load other code.
		"NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONINSPECT",
		"JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH",
		"BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "IFS", "PS4", "PERL5OPT", "PERL5LIB", "RUBYOPT", "GCONV_PATH":
		return true
	}
	return strings.HasPrefix(k, "LD_") || strings.HasPrefix(k, "DYLD_") || strings.HasPrefix(k, "NEXUS_")
}

func inRange(p *int64, lo, hi int64) bool { return p == nil || (*p >= lo && *p <= hi) }
