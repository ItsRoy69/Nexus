package manager

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"nexus.local/node-agent/internal/state"
)

// Systemd runs each version as an instance of a hardened template unit, nexus-<site>-<service>@.service.
// The instance's command, environment file and release folder come from a drop-in.
type Systemd struct {
	Runner     Runner
	UnitDir    string // /etc/systemd/system
	EnvDir     string // root-only folder for instance environment files
	User       string // the unprivileged workload user
	Systemctl  string
	SystemdRun string
}

func (s *Systemd) Name() string { return "systemd" }

// UnitName is the instance unit, e.g. nexus-3f2a9c1b04de-checkout@2.3.service.
func UnitName(inst Instance) string {
	return inst.Base + "@" + EscapeInstance(inst.Version) + ".service"
}

// EscapeInstance escapes characters systemd does not allow in an instance name (systemd-escape).
func EscapeInstance(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-' || c == ':' {
			if i == 0 && c == '.' {
				fmt.Fprintf(&b, `\x%02x`, c)
				continue
			}
			b.WriteByte(c)
			continue
		}
		fmt.Fprintf(&b, `\x%02x`, c)
	}
	return b.String()
}

// TemplateUnit is the hardened template every instance of a service shares.
func (s *Systemd) TemplateUnit(inst Instance) string {
	return fmt.Sprintf(`# Managed by nexus-agent. One instance per version; the command comes from the instance's drop-in.
[Unit]
Description=NEXUS %s (%%I)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=%s
Group=%s
Restart=on-failure
RestartSec=2
TimeoutStopSec=20
KillMode=control-group
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
SystemCallArchitectures=native
CapabilityBoundingSet=
AmbientCapabilities=
`, inst.Service, s.User, s.User)
}

// DropIn is the instance's command, environment file and read-only release folder.
func (s *Systemd) DropIn(inst Instance) (string, error) {
	if err := checkWord("release folder", inst.ReleaseDir); err != nil {
		return "", err
	}
	if strings.ContainsAny(inst.ReleaseDir, " \t\"'\\") {
		return "", fmt.Errorf("release folder %q can't be used in a unit", inst.ReleaseDir)
	}
	exec, err := QuoteExec(inst.Argv)
	if err != nil {
		return "", err
	}
	dir := strings.ReplaceAll(inst.ReleaseDir, "%", "%%")
	return fmt.Sprintf("[Service]\nEnvironmentFile=%s\nWorkingDirectory=%s\nReadOnlyPaths=%s\nExecStart=\nExecStart=%s\n",
		strings.ReplaceAll(s.envFile(inst), "%", "%%"), dir, dir, exec), nil
}

// QuoteExec renders an argv for ExecStart: each word double-quoted, with systemd's specifier (%)
// and variable ($) characters escaped, so nothing in it is expanded.
func QuoteExec(argv []string) (string, error) {
	if len(argv) == 0 {
		return "", fmt.Errorf("empty command")
	}
	words := make([]string, len(argv))
	for i, a := range argv {
		if err := checkWord("command", a); err != nil {
			return "", err
		}
		r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "%", "%%", "$", "$$")
		words[i] = `"` + r.Replace(a) + `"`
	}
	return strings.Join(words, " "), nil
}

// EnvFile renders an EnvironmentFile: sorted KEY="value" lines.
func EnvFile(env map[string]string) ([]byte, error) {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b bytes.Buffer
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`)
	for _, k := range keys {
		if err := checkWord("environment", env[k]); err != nil {
			return nil, err
		}
		fmt.Fprintf(&b, "%s=\"%s\"\n", k, r.Replace(env[k]))
	}
	return b.Bytes(), nil
}

func (s *Systemd) envFile(inst Instance) string {
	return filepath.Join(s.EnvDir, inst.Base+"@"+EscapeInstance(inst.Version)+".env")
}

func (s *Systemd) dropInPath(inst Instance) string {
	return filepath.Join(s.UnitDir, UnitName(inst)+".d", "10-nexus.conf")
}

func (s *Systemd) ctl(ctx context.Context, args ...string) (Result, error) {
	return s.Runner.Run(ctx, Cmd{Argv: append([]string{s.Systemctl}, args...)})
}

// Start writes the template, drop-in and environment file, reloads systemd and starts the unit.
func (s *Systemd) Start(ctx context.Context, inst Instance) error {
	if ok, err := s.Running(ctx, inst); err != nil {
		return err
	} else if ok {
		return nil
	}
	envData, err := EnvFile(inst.Env)
	if err != nil {
		return err
	}
	drop, err := s.DropIn(inst)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.EnvDir, 0o700); err != nil {
		return fmt.Errorf("systemd: %w", err)
	}
	if err := state.WriteFileAtomic(s.envFile(inst), envData, 0o600); err != nil {
		return err
	}
	if err := os.MkdirAll(s.UnitDir, 0o755); err != nil {
		return fmt.Errorf("systemd: %w", err)
	}
	tpl := filepath.Join(s.UnitDir, inst.Base+"@.service")
	if old, err := os.ReadFile(tpl); err != nil || string(old) != s.TemplateUnit(inst) {
		if err := state.WriteFileAtomic(tpl, []byte(s.TemplateUnit(inst)), 0o644); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Dir(s.dropInPath(inst)), 0o755); err != nil {
		return fmt.Errorf("systemd: %w", err)
	}
	if err := state.WriteFileAtomic(s.dropInPath(inst), []byte(drop), 0o644); err != nil {
		return err
	}
	if r, err := s.ctl(ctx, "daemon-reload"); err != nil || r.ExitCode != 0 {
		return fmt.Errorf("systemd: daemon-reload failed: %s", outputOr(r, err))
	}
	if r, err := s.ctl(ctx, "start", UnitName(inst)); err != nil || r.ExitCode != 0 {
		return fmt.Errorf("systemd: start %s failed: %s", UnitName(inst), outputOr(r, err))
	}
	if ok, err := s.Running(ctx, inst); err != nil || !ok {
		return fmt.Errorf("systemd: %s did not become active", UnitName(inst))
	}
	return nil
}

// Running asks systemd whether the unit is active.
func (s *Systemd) Running(ctx context.Context, inst Instance) (bool, error) {
	r, err := s.ctl(ctx, "is-active", "--quiet", UnitName(inst))
	if err != nil {
		return false, fmt.Errorf("systemd: %w", err)
	}
	return r.ExitCode == 0, nil
}

// Stop stops the unit and removes its drop-in and environment file.
func (s *Systemd) Stop(ctx context.Context, inst Instance) (bool, error) {
	running, err := s.Running(ctx, inst)
	if err != nil {
		return false, err
	}
	if running {
		if r, err := s.ctl(ctx, "stop", UnitName(inst)); err != nil || r.ExitCode != 0 {
			return false, fmt.Errorf("systemd: stop %s failed: %s", UnitName(inst), outputOr(r, err))
		}
	}
	_ = os.RemoveAll(filepath.Dir(s.dropInPath(inst)))
	_ = os.Remove(s.envFile(inst))
	if r, err := s.ctl(ctx, "daemon-reload"); err != nil || r.ExitCode != 0 {
		return running, fmt.Errorf("systemd: daemon-reload failed: %s", outputOr(r, err))
	}
	return running, nil
}

// RunOnce runs a suite as a transient, hardened unit and waits for it.
func (s *Systemd) RunOnce(ctx context.Context, inst Instance) (Result, error) {
	envData, err := EnvFile(inst.Env)
	if err != nil {
		return Result{}, err
	}
	if err := os.MkdirAll(s.EnvDir, 0o700); err != nil {
		return Result{}, fmt.Errorf("systemd: %w", err)
	}
	ef := s.envFile(inst)
	if err := state.WriteFileAtomic(ef, envData, 0o600); err != nil {
		return Result{}, err
	}
	defer os.Remove(ef)
	for _, a := range inst.Argv {
		if err := checkWord("command", a); err != nil {
			return Result{}, err
		}
	}
	argv := []string{s.SystemdRun, "--wait", "--collect", "--pipe", "--quiet",
		"--unit=" + inst.Base + "-suite-" + EscapeInstance(inst.Version) + "-" + randomSuffix(),
		"--uid=" + s.User, "--gid=" + s.User, "--working-directory=" + inst.ReleaseDir,
		"--property=EnvironmentFile=" + ef, "--property=NoNewPrivileges=yes", "--property=ProtectSystem=strict",
		"--property=ProtectHome=yes", "--property=PrivateTmp=yes", "--property=PrivateDevices=yes",
		"--property=ReadOnlyPaths=" + inst.ReleaseDir, "--"}
	return s.Runner.Run(ctx, Cmd{Argv: append(argv, inst.Argv...), OnLine: inst.OnLine})
}

func randomSuffix() string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func outputOr(r Result, err error) string {
	if err != nil {
		return err.Error()
	}
	out := strings.TrimSpace(string(r.Output))
	if len(out) > 300 {
		out = out[len(out)-300:]
	}
	if out == "" {
		return fmt.Sprintf("exit status %d", r.ExitCode)
	}
	return out
}
