package main

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/agent"
	"nexus.local/node-agent/internal/allow"
	"nexus.local/node-agent/internal/artifact"
	"nexus.local/node-agent/internal/checkenv"
	"nexus.local/node-agent/internal/enrol"
	"nexus.local/node-agent/internal/fleet"
	"nexus.local/node-agent/internal/manager"
	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/profile"
	"nexus.local/node-agent/internal/redact"
	"nexus.local/node-agent/internal/replay"
	"nexus.local/node-agent/internal/spool"
	"nexus.local/node-agent/internal/state"
	"nexus.local/node-agent/internal/steps"
	"nexus.local/node-agent/internal/traffic"
	"nexus.local/node-agent/internal/verify"
)

// maxArtifactBytes bounds one downloaded artifact.
const maxArtifactBytes = 2 << 30

func capabilities(s settings, managers []string, interp profile.Interpreters) contracts.NodeCapabilities {
	rts := []string{"auto", "binary", "go"}
	if interp.Node != "" {
		rts = append(rts, "node")
	}
	if interp.Python != "" {
		rts = append(rts, "python")
	}
	if interp.Java != "" {
		rts = append(rts, "java")
	}
	for _, m := range managers {
		if m == "container" {
			rts = append(rts, "container")
		}
	}
	return contracts.NodeCapabilities{Managers: managers, Runtimes: rts, Traffic: s.Traffic, Os: runtime.GOOS, Arch: runtime.GOARCH}
}

// localCA loads the trusted local copy of the fleet CA when there is one. An explicitly configured
// file must match the pin; an auto-detected one that doesn't is ignored.
func localCA(s settings, log *slog.Logger) (*x509.Certificate, error) {
	if s.CACertFile == "" || s.Pin == "" {
		return nil, nil
	}
	ca, err := pin.LoadPinnedCA(s.CACertFile, s.Pin)
	if err != nil {
		if s.CACertStrict {
			return nil, err
		}
		log.Warn("ignoring the CA certificate next to the fingerprint file", "error", err.Error())
		return nil, nil
	}
	return ca, nil
}

// ensureEnrolled loads the node's enrolment, or enrols (again) with the token: the first time,
// when the configured pin no longer matches the enrolled CA, when the stored enrolment can't be
// used, or always with force (then with a new key, for a node the fleet revoked). Transient
// failures are retried until ctx ends; a refusal by the fleet is final.
func ensureEnrolled(ctx context.Context, s settings, paths state.Paths, caps contracts.NodeCapabilities, log *slog.Logger, force bool) (enrol.Identity, error) {
	if enrol.Enrolled(paths) && !force {
		id, err := enrol.Load(paths, time.Now)
		switch {
		case err == nil && (s.Pin == "" || s.Pin == id.Record.CAFingerprint):
			return id, nil
		case err == nil && s.Token == "":
			return enrol.Identity{}, errors.New("the configured CA fingerprint differs from the one this node enrolled with; set an enrolment token to enrol again")
		case err == nil:
			log.Warn("the configured CA fingerprint differs from the one this node enrolled with; enrolling again")
		case s.Token == "":
			return enrol.Identity{}, err
		default:
			log.Warn("the stored enrolment can't be used; enrolling again", "error", err.Error())
		}
	}
	switch {
	case s.Token == "":
		return enrol.Identity{}, errors.New("the node is not enrolled: set NEXUS_ENROL_TOKEN or NEXUS_ENROL_TOKEN_FILE")
	case s.Pin == "":
		return enrol.Identity{}, fmt.Errorf("can't enrol without the fleet CA pin: %w", s.PinErr)
	case s.FleetURL == "":
		return enrol.Identity{}, errors.New("can't enrol: NEXUS_FLEET_URL is not set")
	}
	ca, err := localCA(s, log)
	if err != nil {
		return enrol.Identity{}, err
	}
	opts := enrol.Options{FleetURL: s.FleetURL, Token: s.Token, Name: s.NodeName, Pin: s.Pin, LocalCA: ca,
		Capabilities: caps, AgentVersion: version, Paths: paths, Now: time.Now, NewKey: force}
	wait := time.Second
	for {
		id, err := enrol.Enrol(ctx, opts)
		if err == nil {
			log.Info("enrolled", "nodeId", id.Record.NodeID, "region", id.Record.Region, "gridZone", id.Record.GridZone)
			return id, nil
		}
		if fleet.IsPermanent(err) {
			return enrol.Identity{}, fmt.Errorf("the fleet refused the enrolment: %w", err)
		}
		wait = min(wait*2, time.Minute)
		log.Warn("enrolment failed; retrying", "error", err.Error(), "retryInMs", wait.Milliseconds())
		select {
		case <-ctx.Done():
			return enrol.Identity{}, ctx.Err()
		case <-time.After(wait):
		}
	}
}

func cmdEnrol(ctx context.Context, s settings, log *slog.Logger, stdout io.Writer, force bool) error {
	paths := state.Paths{Root: s.StateDir}
	if err := paths.Ensure(); err != nil {
		return err
	}
	interp := profile.LookupInterpreters(exec.LookPath)
	caps := capabilities(s, manager.Available(s.Dev, exec.LookPath), interp)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	id, err := ensureEnrolled(ctx, s, paths, caps, log, force)
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "enrolled as %s (region %s, grid zone %s)\n", id.Record.NodeID, id.Record.Region, id.Record.GridZone)
	return nil
}

func cmdCheck(ctx context.Context, s settings, settingsErr error, stdout io.Writer) int {
	interp := profile.LookupInterpreters(exec.LookPath)
	in := checkenv.Input{
		GOOS: runtime.GOOS, GOARCH: runtime.GOARCH, Dev: s.Dev, StateDir: s.StateDir, AllowlistPath: s.Allowlist,
		FleetURL: s.FleetURL, Pin: s.Pin, PinErr: s.PinErr, Managers: manager.Available(s.Dev, exec.LookPath),
		Interp: interp, HasToken: s.Token != "",
	}
	var first []checkenv.Result
	if settingsErr != nil {
		first = append(first, checkenv.Result{Name: "settings", Level: checkenv.Fail, Detail: settingsErr.Error()})
	}
	if s.Pin != "" && s.CACertFile != "" {
		ca, err := pin.LoadPinnedCA(s.CACertFile, s.Pin)
		switch {
		case err == nil:
			in.LocalCA = ca
		case s.CACertStrict:
			first = append(first, checkenv.Result{Name: "CA certificate", Level: checkenv.Fail, Detail: "NEXUS_CA_CERT_FILE: " + err.Error()})
		}
	}
	results := append(first, checkenv.Run(ctx, in)...)
	checkenv.Format(stdout, results)
	if checkenv.Failed(results) {
		return 1
	}
	return 0
}

func load1() float64 {
	b, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0
	}
	f, err := strconv.ParseFloat(strings.Fields(string(b) + " 0")[0], 64)
	if err != nil || f < 0 {
		return 0
	}
	return f
}

func cmdRun(ctx context.Context, s settings, log *slog.Logger) error {
	paths := state.Paths{Root: s.StateDir}
	if err := paths.Ensure(); err != nil {
		return err
	}
	list, err := allow.Load(s.Allowlist)
	if err != nil {
		return fmt.Errorf("allowlist: %w", err)
	}
	interp := profile.LookupInterpreters(exec.LookPath)
	available := manager.Available(s.Dev, exec.LookPath)
	caps := capabilities(s, available, interp)
	id, err := ensureEnrolled(ctx, s, paths, caps, log, false)
	if err != nil {
		return err
	}
	log = log.With("nodeId", id.Record.NodeID)
	keys, err := id.SigningKeys()
	if err != nil {
		return err
	}
	tlsCfg, err := id.TLSConfig()
	if err != nil {
		return err
	}
	client, err := fleet.New(id.Record.NodeAPIURL, tlsCfg)
	if err != nil {
		return err
	}
	defer client.CloseIdle()
	replays, err := replay.Open(paths.Replay(), time.Now)
	if err != nil {
		return err
	}
	sp, err := spool.Open(paths.Spool(), time.Now)
	if err != nil {
		return err
	}
	red := redact.New(s.Token)

	runner := manager.ExecRunner{MaxOutput: 64 << 10}
	managers := map[string]manager.Manager{}
	var cron *manager.Cron
	var container *manager.Container
	var supervised *manager.Supervised
	for _, m := range available {
		switch m {
		case "systemd":
			systemctl, _ := exec.LookPath("systemctl")
			systemdRun, _ := exec.LookPath("systemd-run")
			managers[m] = &manager.Systemd{Runner: runner, UnitDir: "/etc/systemd/system", EnvDir: paths.Env(),
				User: s.WorkloadUser, Systemctl: systemctl, SystemdRun: systemdRun}
		case "cron":
			cron = &manager.Cron{Dir: "/etc/cron.d", User: s.WorkloadUser}
			managers[m] = cron
		case "container":
			docker, _ := exec.LookPath("docker")
			container = &manager.Container{Runner: runner, Docker: docker, EnvDir: paths.Env()}
			managers[m] = container
		case "supervised":
			supervised = &manager.Supervised{Dev: s.Dev, LogDir: paths.Logs()}
			managers[m] = supervised
		}
	}
	if supervised != nil {
		defer supervised.Close()
	}

	var adapter traffic.Adapter
	switch s.Traffic {
	case "caddy":
		c, err := traffic.NewCaddy(s.CaddyAdmin)
		if err != nil {
			return err
		}
		adapter = c
	default:
		emb := traffic.NewEmbedded(s.ProxyBind, paths.Routes())
		defer emb.Close()
		adapter = emb
	}

	reg, err := steps.OpenRegistry(paths.Instances())
	if err != nil {
		return err
	}
	exe := steps.New(steps.Config{
		ReleasesDir: s.ReleasesDir, SecretsDir: s.SecretsDir, NodeName: id.Record.Name, Region: id.Record.Region,
		WorkloadUser: s.WorkloadUser, Fetcher: artifact.NewFetcher(paths.Cache(), maxArtifactBytes), Limits: artifact.DefaultLimits(),
		Registry: reg, Managers: managers, Cron: cron, Container: container, Traffic: adapter, Interp: interp, Redact: red,
		PortMin: s.PortMin, PortMax: s.PortMax, Now: time.Now,
	})
	if err := os.MkdirAll(s.ReleasesDir, 0o755); err != nil {
		return fmt.Errorf("releases dir: %w", err)
	}
	// Bring back what ran before a restart: supervised processes first, then their routes.
	for _, err := range exe.Restore(ctx) {
		log.Warn("could not restart an instance", "error", red.String(err.Error()))
	}
	if emb, ok := adapter.(*traffic.Embedded); ok {
		if err := emb.Restore(ctx); err != nil {
			log.Warn("could not restore every route", "error", red.String(err.Error()))
		}
	}
	verifier := &verify.Verifier{NodeID: id.Record.NodeID, Keys: keys, Replay: replays, Allow: list, Dev: s.Dev, Now: time.Now, Resolve: exe.ResolveRuntime}
	ag := agent.New(agent.Config{
		Fleet: client, Spool: sp, Verifier: verifier, Exec: exe, Redact: red, Log: log, AgentVersion: version,
		Capabilities: caps, MaxJobs: s.MaxJobs, Load1: load1,
		// The mark lets `nexus-agent check` say that the node needs to be enrolled again.
		OnRevoked: func(revoked bool) {
			var err error
			if revoked {
				err = state.WriteFileAtomic(paths.Revoked(), []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o600)
			} else if err = os.Remove(paths.Revoked()); errors.Is(err, os.ErrNotExist) {
				err = nil
			}
			if err != nil {
				log.Warn("can't update the revoked mark", "error", err.Error())
			}
		},
	})
	log.Info("agent running", "region", id.Record.Region, "managers", strings.Join(available, ","), "traffic", s.Traffic,
		"allowedKinds", len(list.Kinds), "allowedServices", len(list.Services))
	return ag.Run(ctx)
}
