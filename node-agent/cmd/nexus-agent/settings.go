package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"nexus.local/node-agent/internal/pin"
)

var nodeNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// settings come from the environment (docs/build-interfaces.md) and the --dev flag. The token is
// a secret: it is never logged or printed.
type settings struct {
	FleetURL     string
	Token        string
	NodeName     string
	StateDir     string
	Allowlist    string
	Pin          string
	PinErr       error
	PinFile      string
	CACertFile   string
	CACertStrict bool // NEXUS_CA_CERT_FILE was set explicitly
	ReleasesDir  string
	SecretsDir   string
	Traffic      string
	CaddyAdmin   string
	ProxyBind    string
	PortMin      int
	PortMax      int
	WorkloadUser string
	MaxJobs      int
	LogLevel     slog.Level
	Dev          bool
}

func envOr(getenv func(string) string, key, def string) string {
	if v := strings.TrimSpace(getenv(key)); v != "" {
		return v
	}
	return def
}

// loadSettings reads the environment. With waitPin it waits up to pinWait for a fingerprint file
// that the fleet has not written yet (Compose starts the nodes beside the fleet).
func loadSettings(ctx context.Context, getenv func(string) string, dev bool, pinWait time.Duration) (settings, error) {
	s := settings{
		FleetURL:     envOr(getenv, "NEXUS_FLEET_URL", ""),
		StateDir:     envOr(getenv, "NEXUS_STATE_DIR", "/var/lib/nexus"),
		Allowlist:    envOr(getenv, "NEXUS_ALLOWLIST", "/etc/nexus/allow.yaml"),
		SecretsDir:   envOr(getenv, "NEXUS_SECRETS_DIR", "/etc/nexus/secrets"),
		Traffic:      envOr(getenv, "NEXUS_TRAFFIC", "embedded"),
		CaddyAdmin:   envOr(getenv, "NEXUS_CADDY_ADMIN", "http://127.0.0.1:2019"),
		ProxyBind:    envOr(getenv, "NEXUS_PROXY_BIND", "127.0.0.1"),
		WorkloadUser: envOr(getenv, "NEXUS_WORKLOAD_USER", "nexus-svc"),
		Dev:          dev,
	}
	s.ReleasesDir = envOr(getenv, "NEXUS_RELEASES_DIR", filepath.Join(s.StateDir, "releases"))
	var errs []error

	tok, tokFile := envOr(getenv, "NEXUS_ENROL_TOKEN", ""), envOr(getenv, "NEXUS_ENROL_TOKEN_FILE", "")
	switch {
	case tok != "" && tokFile != "":
		errs = append(errs, errors.New("set NEXUS_ENROL_TOKEN or NEXUS_ENROL_TOKEN_FILE, not both"))
	case tokFile != "":
		b, err := os.ReadFile(tokFile)
		if err != nil {
			errs = append(errs, fmt.Errorf("NEXUS_ENROL_TOKEN_FILE: %w", err))
		}
		s.Token = strings.TrimSpace(string(b))
	default:
		s.Token = tok
	}

	s.NodeName = envOr(getenv, "NEXUS_NODE_NAME", "")
	if s.NodeName == "" {
		h, err := os.Hostname()
		if err != nil {
			errs = append(errs, fmt.Errorf("NEXUS_NODE_NAME is not set and the host name is unknown: %w", err))
		}
		s.NodeName = h
	}
	if s.NodeName != "" && !nodeNamePattern.MatchString(s.NodeName) {
		errs = append(errs, errors.New("NEXUS_NODE_NAME must be 1-64 letters, digits, dots, dashes or underscores"))
	}

	fp, fpFile := envOr(getenv, "NEXUS_CA_FINGERPRINT", ""), envOr(getenv, "NEXUS_CA_FINGERPRINT_FILE", "")
	switch {
	case fp != "" && fpFile != "":
		errs = append(errs, errors.New("set NEXUS_CA_FINGERPRINT or NEXUS_CA_FINGERPRINT_FILE, not both"))
	case fp != "":
		s.Pin, s.PinErr = pin.ParseFingerprint(fp)
	case fpFile != "":
		s.PinFile = fpFile
		s.Pin, s.PinErr = waitForPin(ctx, fpFile, pinWait)
	default:
		s.PinErr = errors.New("set NEXUS_CA_FINGERPRINT or NEXUS_CA_FINGERPRINT_FILE")
	}
	if f := envOr(getenv, "NEXUS_CA_CERT_FILE", ""); f != "" {
		s.CACertFile, s.CACertStrict = f, true
	} else if s.PinFile != "" {
		if sib := filepath.Join(filepath.Dir(s.PinFile), "ca.crt"); fileExists(sib) {
			s.CACertFile = sib
		}
	}

	switch s.Traffic {
	case "embedded", "caddy":
	default:
		errs = append(errs, errors.New("NEXUS_TRAFFIC must be embedded or caddy"))
	}
	lo, hi, err := parseRange(envOr(getenv, "NEXUS_PORT_RANGE", "20000-29999"))
	if err != nil {
		errs = append(errs, err)
	}
	s.PortMin, s.PortMax = lo, hi
	s.MaxJobs = 4
	if v := envOr(getenv, "NEXUS_MAX_JOBS", ""); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 32 {
			errs = append(errs, errors.New("NEXUS_MAX_JOBS must be 1-32"))
		}
		s.MaxJobs = n
	}
	if err := s.LogLevel.UnmarshalText([]byte(envOr(getenv, "NEXUS_LOG_LEVEL", "info"))); err != nil {
		errs = append(errs, errors.New("NEXUS_LOG_LEVEL must be debug, info, warn or error"))
	}
	return s, errors.Join(errs...)
}

func parseRange(v string) (int, int, error) {
	a, b, ok := strings.Cut(v, "-")
	lo, err1 := strconv.Atoi(strings.TrimSpace(a))
	hi, err2 := strconv.Atoi(strings.TrimSpace(b))
	if !ok || err1 != nil || err2 != nil || lo < 1024 || hi > 65535 || hi-lo < 10 {
		return 0, 0, errors.New("NEXUS_PORT_RANGE must look like 20000-29999 (within 1024-65535, at least 10 ports)")
	}
	return lo, hi, nil
}

func fileExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular()
}

// waitForPin reads the fingerprint file, waiting for it to appear.
func waitForPin(ctx context.Context, path string, wait time.Duration) (string, error) {
	deadline := time.Now().Add(wait)
	for {
		p, err := pin.ReadFingerprintFile(path)
		if err == nil || !errors.Is(err, os.ErrNotExist) || time.Now().After(deadline) {
			return p, err
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(time.Second):
		}
	}
}
