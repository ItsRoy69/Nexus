// Package checkenv validates the host before the agent runs (nexus-agent check): the OS and
// architecture, the process managers and runtimes it can use, the state directory's permissions,
// the allowlist, the CA pin, and that the fleet answers over TLS with the pinned CA.
package checkenv

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/allow"
	"nexus.local/node-agent/internal/enrol"
	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/profile"
	"nexus.local/node-agent/internal/state"
)

// Level grades one check.
type Level string

const (
	OK   Level = "OK"
	Warn Level = "WARN"
	Fail Level = "FAIL"
)

// Result is one check's verdict.
type Result struct {
	Name   string
	Level  Level
	Detail string
}

// Input is what the checks look at; the command fills it from the environment.
type Input struct {
	GOOS, GOARCH  string
	Dev           bool
	StateDir      string
	AllowlistPath string
	FleetURL      string
	Pin           string // normalised pin, or ""
	PinErr        error  // why there is no pin
	LocalCA       *x509.Certificate
	Managers      []string // process managers this host can use
	Interp        profile.Interpreters
	HasToken      bool
	DialTimeout   time.Duration
	Now           func() time.Time
}

// Run runs every check.
func Run(ctx context.Context, in Input) []Result {
	if in.Now == nil {
		in.Now = time.Now
	}
	if in.DialTimeout == 0 {
		in.DialTimeout = 5 * time.Second
	}
	var out []Result
	add := func(name string, l Level, format string, args ...any) {
		out = append(out, Result{Name: name, Level: l, Detail: fmt.Sprintf(format, args...)})
	}

	switch {
	case in.GOOS == "linux":
		add("os", OK, "linux")
	case in.Dev:
		add("os", Warn, "%s is for development only (--dev)", in.GOOS)
	default:
		add("os", Fail, "%s is not supported; customer-managed nodes run Linux", in.GOOS)
	}
	if in.GOARCH == "amd64" || in.GOARCH == "arm64" {
		add("arch", OK, "%s", in.GOARCH)
	} else {
		add("arch", Warn, "%s is not tested", in.GOARCH)
	}

	list, allowErr := allow.Load(in.AllowlistPath)
	if allowErr != nil {
		add("allowlist", Fail, "%s: %v", in.AllowlistPath, allowErr)
	} else {
		add("allowlist", OK, "%s: %d kinds, %d services, %d sources, managers %s, runtimes %s, max timeout %ds",
			in.AllowlistPath, len(list.Kinds), len(list.Services), len(list.ArtifactSources),
			strings.Join(list.Managers, ","), strings.Join(list.Runtimes, ","), list.MaxTimeoutSec)
	}

	if len(in.Managers) == 0 {
		add("process managers", Fail, "none available: install systemd, cron or Docker (supervised needs --dev)")
	} else {
		add("process managers", OK, "%s", strings.Join(in.Managers, ", "))
		if allowErr == nil {
			for _, m := range list.Managers {
				if !slices.Contains(in.Managers, m) {
					lvl, why := Warn, "is in the allowlist but not available here"
					if m == string(contracts.ProcessManagerSupervised) {
						why = "is in the allowlist but runs only with --dev"
					}
					add("process managers", lvl, "%s %s", m, why)
				}
			}
		}
	}

	have := map[string]string{"node": in.Interp.Node, "python": in.Interp.Python, "java": in.Interp.Java}
	var found []string
	for _, rt := range []string{"node", "python", "java"} {
		if have[rt] != "" {
			found = append(found, rt+"="+have[rt])
		}
	}
	add("runtimes", OK, "binary, go%s", prefixed(", ", strings.Join(found, ", ")))
	if allowErr == nil {
		for _, rt := range list.Runtimes {
			if p, known := have[rt]; known && p == "" {
				add("runtimes", Warn, "%s is in the allowlist but its interpreter is not on PATH", rt)
			}
		}
	}

	out = append(out, stateChecks(in.StateDir)...)
	paths := state.Paths{Root: in.StateDir}
	enrolled := enrol.Enrolled(paths)
	var id enrol.Identity
	var idErr error
	if enrolled {
		id, idErr = enrol.Load(paths, in.Now)
	}

	pinValue, localCA := in.Pin, in.LocalCA
	switch {
	case in.Pin != "":
		add("CA pin", OK, "%s", in.Pin)
		if enrolled && idErr == nil && id.Record.CAFingerprint != in.Pin {
			add("CA pin", Warn, "differs from the CA this node enrolled with; the agent will enrol again")
		}
	case enrolled && idErr == nil:
		pinValue, localCA = id.Record.CAFingerprint, id.CA
		add("CA pin", OK, "%s (saved at enrolment)", pinValue)
	default:
		why := "set NEXUS_CA_FINGERPRINT or NEXUS_CA_FINGERPRINT_FILE"
		if in.PinErr != nil {
			why = in.PinErr.Error()
		}
		add("CA pin", Fail, "%s", why)
	}

	revokedAt, revoked := revokedMark(paths)
	switch {
	case enrolled && idErr == nil && revoked:
		add("enrolment", Fail, "the fleet refused node %s's certificate (401) at %s: the node is revoked or unknown to the fleet; "+
			"get a new enrolment token and run: nexus-agent enrol --force", id.Record.NodeID, revokedAt)
	case enrolled && idErr == nil:
		left := id.Leaf.NotAfter.Sub(in.Now())
		lvl := OK
		if left < 7*24*time.Hour {
			lvl = Warn
		}
		add("enrolment", lvl, "node %s (%s, region %s); certificate valid until %s", id.Record.NodeID, id.Record.Name,
			id.Record.Region, id.Leaf.NotAfter.UTC().Format(time.RFC3339))
	case enrolled:
		add("enrolment", Fail, "%v", idErr)
	case in.HasToken:
		add("enrolment", Warn, "not enrolled yet; `nexus-agent run` enrols with the token")
	default:
		add("enrolment", Warn, "not enrolled and no NEXUS_ENROL_TOKEN or NEXUS_ENROL_TOKEN_FILE")
	}

	target := in.FleetURL
	if target == "" && enrolled && idErr == nil {
		target = id.Record.NodeAPIURL
	}
	switch {
	case target == "":
		add("fleet", Fail, "NEXUS_FLEET_URL is not set")
	case pinValue == "":
		add("fleet", Fail, "can't check %s without a CA pin", target)
	default:
		status, err := probeFleet(ctx, target, pinValue, localCA, in.DialTimeout)
		switch {
		case err != nil:
			add("fleet", Fail, "%s: %v", target, err)
		case status == http.StatusOK:
			add("fleet", OK, "%s answers /node/v1/healthz over TLS 1.3 with the pinned CA", target)
		default:
			add("fleet", Warn, "%s: TLS with the pinned CA works, but /node/v1/healthz answered %d", target, status)
		}
	}
	return out
}

// revokedMark reads the mark the agent leaves when the fleet answers its heartbeat with 401.
func revokedMark(p state.Paths) (string, bool) {
	b, err := os.ReadFile(p.Revoked())
	if err != nil {
		return "", false
	}
	at := strings.TrimSpace(string(b))
	if len(at) > 40 {
		at = at[:40]
	}
	return at, true
}

func prefixed(p, s string) string {
	if s == "" {
		return ""
	}
	return p + s
}

func stateChecks(dir string) []Result {
	var out []Result
	fi, err := os.Stat(dir)
	switch {
	case errors.Is(err, os.ErrNotExist):
		parent := filepath.Dir(dir)
		if pfi, perr := os.Stat(parent); perr != nil || !pfi.IsDir() {
			return append(out, Result{"state dir", Fail, fmt.Sprintf("%s does not exist and neither does %s", dir, parent)})
		}
		return append(out, Result{"state dir", Warn, fmt.Sprintf("%s does not exist yet; it is created with mode 0700", dir)})
	case err != nil:
		return append(out, Result{"state dir", Fail, err.Error()})
	case !fi.IsDir():
		return append(out, Result{"state dir", Fail, dir + " is not a directory"})
	}
	if err := state.CheckPrivateDir(dir); err != nil {
		out = append(out, Result{"state dir", Fail, err.Error()})
	} else {
		out = append(out, Result{"state dir", OK, dir + " is private (0700)"})
	}
	key := state.Paths{Root: dir}.Key()
	if _, err := os.Stat(key); err == nil {
		if err := state.CheckPrivateFile(key); err != nil {
			out = append(out, Result{"node key", Fail, err.Error()})
		} else {
			out = append(out, Result{"node key", OK, "mode 0600"})
		}
	}
	return out
}

// probeFleet asks the fleet's /node/v1/healthz over TLS, verifying its chain against the pinned
// CA before anything is sent. err is a connection or TLS failure; otherwise status is the answer.
func probeFleet(ctx context.Context, fleetURL, pinValue string, localCA *x509.Certificate, timeout time.Duration) (int, error) {
	u, err := url.Parse(fleetURL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return 0, errors.New("fleet URL must be https://host[:port]")
	}
	hc := &http.Client{
		Transport: &http.Transport{
			Proxy:               http.ProxyFromEnvironment,
			TLSClientConfig:     pin.EnrolConfig(u.Hostname(), pinValue, localCA),
			TLSHandshakeTimeout: timeout,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       timeout,
	}
	defer hc.CloseIdleConnections()
	base := strings.TrimSuffix(strings.TrimSuffix(u.Path, "/"), "/node/v1")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.Scheme+"://"+u.Host+base+"/node/v1/healthz", nil)
	if err != nil {
		return 0, err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, nil
}

// Failed reports whether any check failed.
func Failed(rs []Result) bool {
	return slices.ContainsFunc(rs, func(r Result) bool { return r.Level == Fail })
}

// Format prints one line per check.
func Format(w io.Writer, rs []Result) {
	for _, r := range rs {
		fmt.Fprintf(w, "%-5s %-17s %s\n", r.Level, r.Name, r.Detail)
	}
}
