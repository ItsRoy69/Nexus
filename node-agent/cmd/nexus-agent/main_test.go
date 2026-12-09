package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/testkit"
)

const token = "sentinel-token-7c1e4b2a9d"

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestVersionAndUsage(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run(context.Background(), []string{"version"}, env(nil), &out, &errb); code != 0 || strings.TrimSpace(out.String()) != version {
		t.Fatalf("version: %d %q", code, out.String())
	}
	for _, args := range [][]string{nil, {"frobnicate"}, {"run", "extra"}, {"run", "--no-such-flag"}, {"run", "--force"}, {"check", "--force"}} {
		if code := run(context.Background(), args, env(nil), &out, &errb); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
}

func TestLoadSettings(t *testing.T) {
	ca := testkit.NewCA(t)
	fp := pin.Fingerprint(ca.Cert)
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "token")
	if err := os.WriteFile(tokenFile, []byte(token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pinDir := filepath.Join(dir, "fleet-public")
	if err := os.Mkdir(pinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pinDir, "ca-fingerprint"), []byte(fp+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pinDir, "ca.crt"), ca.PEM, 0o644); err != nil {
		t.Fatal(err)
	}
	base := map[string]string{"NEXUS_FLEET_URL": "https://fleet:8443", "NEXUS_NODE_NAME": "eu-1-a", "NEXUS_ENROL_TOKEN": token, "NEXUS_CA_FINGERPRINT": fp}

	s, err := loadSettings(context.Background(), env(base), true, 0)
	if err != nil {
		t.Fatal(err)
	}
	if s.Token != token || s.Pin != fp || s.StateDir != "/var/lib/nexus" || s.ReleasesDir != "/var/lib/nexus/releases" ||
		s.Allowlist != "/etc/nexus/allow.yaml" || s.Traffic != "embedded" || s.ProxyBind != "127.0.0.1" || s.PortMin != 20000 ||
		s.PortMax != 29999 || s.MaxJobs != 4 || s.WorkloadUser != "nexus-svc" || !s.Dev {
		t.Fatalf("defaults %+v", s)
	}

	withFiles := map[string]string{"NEXUS_FLEET_URL": "https://fleet:8443", "NEXUS_NODE_NAME": "eu-1-a",
		"NEXUS_ENROL_TOKEN_FILE": tokenFile, "NEXUS_CA_FINGERPRINT_FILE": filepath.Join(pinDir, "ca-fingerprint")}
	s, err = loadSettings(context.Background(), env(withFiles), false, 0)
	if err != nil || s.Token != token || s.Pin != fp || s.CACertFile != filepath.Join(pinDir, "ca.crt") || s.CACertStrict {
		t.Fatalf("from files: %+v %v", s, err)
	}

	bad := map[string]map[string]string{
		"both tokens":        {"NEXUS_ENROL_TOKEN_FILE": tokenFile},
		"both fingerprints":  {"NEXUS_CA_FINGERPRINT_FILE": filepath.Join(pinDir, "ca-fingerprint")},
		"bad traffic":        {"NEXUS_TRAFFIC": "nginx"},
		"bad port range":     {"NEXUS_PORT_RANGE": "80-90"},
		"tiny port range":    {"NEXUS_PORT_RANGE": "20000-20005"},
		"bad max jobs":       {"NEXUS_MAX_JOBS": "0"},
		"bad log level":      {"NEXUS_LOG_LEVEL": "loud"},
		"bad node name":      {"NEXUS_NODE_NAME": "eu 1; rm -rf /"},
		"missing token file": {"NEXUS_ENROL_TOKEN": "", "NEXUS_ENROL_TOKEN_FILE": filepath.Join(dir, "nope")},
	}
	for name, over := range bad {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range over {
			m[k] = v
		}
		_, err := loadSettings(context.Background(), env(m), false, 0)
		if err == nil {
			t.Errorf("%s: accepted", name)
		} else if strings.Contains(err.Error(), token) {
			t.Errorf("%s: the error shows the token", name)
		}
	}
	s, _ = loadSettings(context.Background(), env(map[string]string{"NEXUS_NODE_NAME": "x"}), false, 0)
	if s.PinErr == nil {
		t.Error("no pin and no error")
	}
	s, _ = loadSettings(context.Background(), env(map[string]string{"NEXUS_NODE_NAME": "x", "NEXUS_CA_FINGERPRINT": "sha256:zz"}), false, 0)
	if s.PinErr == nil {
		t.Error("a malformed pin was accepted")
	}
}

func TestCheckAndEnrolNeverPrintTheToken(t *testing.T) {
	dir := t.TempDir()
	e := env(map[string]string{"NEXUS_FLEET_URL": "https://127.0.0.1:1", "NEXUS_NODE_NAME": "eu-1-a", "NEXUS_ENROL_TOKEN": token,
		"NEXUS_STATE_DIR": filepath.Join(dir, "state"), "NEXUS_ALLOWLIST": filepath.Join(dir, "allow.yaml"),
		"NEXUS_CA_FINGERPRINT": pin.Fingerprint(testkit.NewCA(t).Cert), "NEXUS_PORT_RANGE": "1-2"})
	var out, errb bytes.Buffer
	if code := run(context.Background(), []string{"check"}, e, &out, &errb); code != 1 {
		t.Fatalf("check on a broken setup: exit %d\n%s", code, out.String())
	}
	if !strings.Contains(out.String(), "FAIL  settings") || !strings.Contains(out.String(), "FAIL  allowlist") {
		t.Fatalf("check output:\n%s", out.String())
	}
	if code := run(context.Background(), []string{"enrol"}, e, &out, &errb); code != 1 {
		t.Fatalf("enrol with bad settings: exit %d", code)
	}
	if code := run(context.Background(), []string{"enrol", "--force"}, e, &out, &errb); code != 1 {
		t.Fatalf("enrol --force with bad settings: exit %d", code)
	}
	if strings.Contains(out.String()+errb.String(), token) {
		t.Fatal("the enrolment token was printed")
	}
}
