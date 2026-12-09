package checkenv_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/checkenv"
	"nexus.local/node-agent/internal/enrol"
	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/profile"
	"nexus.local/node-agent/internal/state"
	"nexus.local/node-agent/internal/testkit"
)

const allowYAML = `
kinds: [pull, start, health_check, switch_traffic, stop, run_suite, bake]
services: [checkout, payments, regression]
artifactSources: ["http://artifacts:8090/"]
managers: [supervised, systemd]
runtimes: [node, python, binary]
maxTimeoutSec: 1800
`

func level(rs []checkenv.Result, name string) checkenv.Level {
	worst := checkenv.Level("")
	for _, r := range rs {
		if r.Name != name {
			continue
		}
		switch {
		case r.Level == checkenv.Fail, worst == "":
			worst = r.Level
		case r.Level == checkenv.Warn && worst == checkenv.OK:
			worst = r.Level
		}
	}
	return worst
}

// healthz answers /node/v1/healthz like the fleet's node API.
var healthz = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/node/v1/healthz" {
		http.NotFound(w, r)
		return
	}
	_, _ = w.Write([]byte("ok"))
})

func setup(t *testing.T) (checkenv.Input, testkit.CA) {
	t.Helper()
	ca := testkit.NewCA(t)
	srv := httptest.NewUnstartedServer(healthz)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{ca.ServerCert(t, true, "127.0.0.1")}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "state")
	if err := os.Mkdir(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	allowPath := filepath.Join(dir, "allow.yaml")
	if err := os.WriteFile(allowPath, []byte(allowYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	return checkenv.Input{GOOS: "linux", GOARCH: "amd64", StateDir: stateDir, AllowlistPath: allowPath, FleetURL: srv.URL,
		Pin: pin.Fingerprint(ca.Cert), Managers: []string{"systemd", "supervised"}, HasToken: true,
		Interp: profile.Interpreters{Node: "/usr/bin/node", Python: "/usr/bin/python3"}}, ca
}

func TestAHealthyHostPasses(t *testing.T) {
	in, _ := setup(t)
	rs := checkenv.Run(context.Background(), in)
	if checkenv.Failed(rs) {
		var b bytes.Buffer
		checkenv.Format(&b, rs)
		t.Fatalf("checks failed:\n%s", b.String())
	}
	for _, name := range []string{"os", "arch", "allowlist", "process managers", "runtimes", "state dir", "CA pin", "fleet"} {
		if level(rs, name) != checkenv.OK {
			t.Errorf("%s: %s", name, level(rs, name))
		}
	}
	if level(rs, "enrolment") != checkenv.Warn {
		t.Errorf("enrolment before enrolling: %s", level(rs, "enrolment"))
	}
}

func TestChecksThatFail(t *testing.T) {
	cases := []struct {
		name  string
		check string
		want  checkenv.Level
		mod   func(t *testing.T, in *checkenv.Input)
	}{
		{"macOS", "os", checkenv.Fail, func(_ *testing.T, in *checkenv.Input) { in.GOOS = "darwin" }},
		{"macOS in dev mode", "os", checkenv.Warn, func(_ *testing.T, in *checkenv.Input) { in.GOOS, in.Dev = "darwin", true }},
		{"no process manager", "process managers", checkenv.Fail, func(_ *testing.T, in *checkenv.Input) { in.Managers = nil }},
		{"allowlisted manager missing", "process managers", checkenv.Warn, func(_ *testing.T, in *checkenv.Input) { in.Managers = []string{"systemd"} }},
		{"allowlisted runtime missing", "runtimes", checkenv.Warn, func(_ *testing.T, in *checkenv.Input) { in.Interp.Node = "" }},
		{"bad allowlist", "allowlist", checkenv.Fail, func(t *testing.T, in *checkenv.Input) {
			if err := os.WriteFile(in.AllowlistPath, []byte(allowYAML+"commands: [sh]\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}},
		{"missing allowlist", "allowlist", checkenv.Fail, func(_ *testing.T, in *checkenv.Input) { in.AllowlistPath += ".missing" }},
		{"state dir others can read", "state dir", checkenv.Fail, func(t *testing.T, in *checkenv.Input) {
			if err := os.Chmod(in.StateDir, 0o755); err != nil {
				t.Fatal(err)
			}
		}},
		{"node key others can read", "node key", checkenv.Fail, func(t *testing.T, in *checkenv.Input) {
			if err := os.WriteFile(filepath.Join(in.StateDir, "node.key"), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}},
		{"no pin", "CA pin", checkenv.Fail, func(_ *testing.T, in *checkenv.Input) { in.Pin = "" }},
		{"wrong pin", "fleet", checkenv.Fail, func(t *testing.T, in *checkenv.Input) { in.Pin = pin.Fingerprint(testkit.NewCA(t).Cert) }},
		{"plain http fleet", "fleet", checkenv.Fail, func(_ *testing.T, in *checkenv.Input) {
			in.FleetURL = strings.Replace(in.FleetURL, "https", "http", 1)
		}},
		{"no fleet URL", "fleet", checkenv.Fail, func(_ *testing.T, in *checkenv.Input) { in.FleetURL = "" }},
		{"fleet without healthz", "fleet", checkenv.Warn, func(t *testing.T, in *checkenv.Input) {
			srv := httptest.NewUnstartedServer(http.NotFoundHandler())
			ca := testkit.NewCA(t)
			srv.TLS = &tls.Config{Certificates: []tls.Certificate{ca.ServerCert(t, true, "127.0.0.1")}}
			srv.StartTLS()
			t.Cleanup(srv.Close)
			in.FleetURL, in.Pin = srv.URL, pin.Fingerprint(ca.Cert)
		}},
		{"TLS 1.2 only fleet", "fleet", checkenv.Fail, func(t *testing.T, in *checkenv.Input) {
			srv := httptest.NewUnstartedServer(healthz)
			ca := testkit.NewCA(t)
			srv.TLS = &tls.Config{Certificates: []tls.Certificate{ca.ServerCert(t, true, "127.0.0.1")}, MaxVersion: tls.VersionTLS12}
			srv.StartTLS()
			t.Cleanup(srv.Close)
			in.FleetURL, in.Pin = srv.URL, pin.Fingerprint(ca.Cert)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in, _ := setup(t)
			c.mod(t, &in)
			rs := checkenv.Run(context.Background(), in)
			if got := level(rs, c.check); got != c.want {
				t.Fatalf("%s: %s, want %s", c.check, got, c.want)
			}
			if checkenv.Failed(rs) != (c.want == checkenv.Fail) {
				t.Fatalf("Failed = %v", checkenv.Failed(rs))
			}
		})
	}
}

func TestFleetCheckWithALocalCA(t *testing.T) {
	ca := testkit.NewCA(t)
	srv := httptest.NewUnstartedServer(healthz)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{ca.ServerCert(t, false, "127.0.0.1")}} // no CA in the chain
	srv.StartTLS()
	defer srv.Close()
	in, _ := setup(t)
	in.FleetURL, in.Pin = srv.URL, pin.Fingerprint(ca.Cert)
	if level(checkenv.Run(context.Background(), in), "fleet") != checkenv.Fail {
		t.Fatal("verified a chain without the CA")
	}
	in.LocalCA = ca.Cert
	if level(checkenv.Run(context.Background(), in), "fleet") != checkenv.OK {
		t.Fatal("the local CA copy was not used")
	}
}

func TestRevokedNodeFailsTheCheck(t *testing.T) {
	in, ca := setup(t)
	signer := testkit.NewSigner(t, "k1")
	// Enrol against a fake fleet so the state directory holds a real enrolment.
	enrolSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req contracts.EnrolRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		block, _ := pem.Decode([]byte(req.PublicKeyPEM))
		pub, _ := x509.ParsePKIXPublicKey(block.Bytes)
		_ = json.NewEncoder(w).Encode(contracts.EnrolResponse{NodeID: "nod_01JZCHECK000000000000000000", Region: "eu-1", GridZone: "DE",
			Environments: []string{"staging"}, ClientCertPEM: string(ca.ClientCertPEM(nil, pub.(*ecdsa.PublicKey), "nod_01JZCHECK000000000000000000", 30*24*time.Hour)),
			CaCertPEM: string(ca.PEM), FleetSigningKeys: []contracts.SigningKey{{KeyID: "k1", PublicKey: signer.PublicB64()}}})
	}))
	enrolSrv.TLS = &tls.Config{Certificates: []tls.Certificate{ca.ServerCert(t, true, "127.0.0.1")}}
	enrolSrv.StartTLS()
	defer enrolSrv.Close()
	if _, err := enrol.Enrol(context.Background(), enrol.Options{FleetURL: enrolSrv.URL, Token: "bootstrap-token-0123456789", Name: "eu-1-a",
		Pin: in.Pin, Paths: state.Paths{Root: in.StateDir}}); err != nil {
		t.Fatal(err)
	}
	if got := level(checkenv.Run(context.Background(), in), "enrolment"); got != checkenv.OK {
		t.Fatalf("enrolled node: %s", got)
	}
	if err := os.WriteFile(state.Paths{Root: in.StateDir}.Revoked(), []byte("2026-12-08T12:00:00Z\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rs := checkenv.Run(context.Background(), in)
	if level(rs, "enrolment") != checkenv.Fail || !checkenv.Failed(rs) {
		t.Fatalf("revoked node: %s", level(rs, "enrolment"))
	}
	var b bytes.Buffer
	checkenv.Format(&b, rs)
	if !strings.Contains(b.String(), "nexus-agent enrol --force") {
		t.Fatalf("the check does not say how to recover:\n%s", b.String())
	}
}
