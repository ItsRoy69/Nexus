package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/spool"
	"nexus.local/node-agent/internal/testkit"
)

const e2eNodeID = "nod_01JZE2E0000000000000000000"

const e2eApp = `import http.server, os
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = ("payments " + os.environ["NEXUS_VERSION"] + " on " + os.environ.get("NODE_NAME", "?")).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", int(os.environ["PORT"])), H).serve_forever()
`

func waitFinal(t *testing.T, f *testkit.FakeFleet, jobID string) (contracts.NodeEvent, []string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		evs := f.Events(jobID)
		if n := len(evs); n > 0 && spool.IsTerminal(evs[n-1].Type) {
			types := make([]string, n)
			for i, e := range evs {
				types[i] = e.Type
			}
			return evs[n-1], types
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no final event for %s", jobID)
	return contracts.NodeEvent{}, nil
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedBuffer) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

func publicGet(t *testing.T, port int) string {
	t.Helper()
	var last error
	for i := 0; i < 50; i++ {
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", port))
		if err == nil {
			b, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode == 200 {
				return string(b)
			}
			last = fmt.Errorf("status %d", resp.StatusCode)
		} else {
			last = err
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("public port %d: %v", port, last)
	return ""
}

// TestRunEndToEnd runs the real command against a fake fleet: it enrols with the pinned CA, takes
// signed jobs over mTLS, deploys a Python service with the supervised manager and switches the
// embedded proxy to it; after a restart it brings the service and its route back without the fleet.
func TestRunEndToEnd(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is needed for this test")
	}
	tgz := testkit.Tarball(t, testkit.TarEntry{Name: "app.py", Body: e2eApp})
	arts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/payments-1.8.tgz" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(tgz)
	}))
	defer arts.Close()

	f := testkit.NewFakeFleet(t, e2eNodeID, token)
	srv := httptest.NewUnstartedServer(f)
	srv.TLS = f.ServerTLS(t, "127.0.0.1")
	srv.StartTLS()
	defer srv.Close()
	f.URL = srv.URL
	ca := f.CA

	dir := t.TempDir()
	allowPath := filepath.Join(dir, "allow.yaml")
	allowYAML := fmt.Sprintf("kinds: [pull, start, health_check, switch_traffic, stop, run_suite, bake]\nservices: [payments]\n"+
		"artifactSources: [%q]\nmanagers: [supervised]\nruntimes: [python]\nmaxTimeoutSec: 600\n", arts.URL+"/")
	if err := os.WriteFile(allowPath, []byte(allowYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	public := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	vars := map[string]string{
		"NEXUS_FLEET_URL": srv.URL, "NEXUS_ENROL_TOKEN": token, "NEXUS_NODE_NAME": "eu-1-a", "NEXUS_STATE_DIR": filepath.Join(dir, "state"),
		"NEXUS_ALLOWLIST": allowPath, "NEXUS_CA_FINGERPRINT": pin.Fingerprint(ca.Cert), "NEXUS_SECRETS_DIR": filepath.Join(dir, "secrets"),
		"NEXUS_PROXY_BIND": "127.0.0.1", "NEXUS_LOG_LEVEL": "debug",
	}
	start := func() (stop func() int, logs *lockedBuffer) {
		ctx, cancel := context.WithCancel(context.Background())
		logs = &lockedBuffer{}
		done := make(chan int, 1)
		go func() { done <- run(ctx, []string{"run", "--dev"}, env(vars), io.Discard, logs) }()
		return func() int {
			cancel()
			select {
			case code := <-done:
				return code
			case <-time.After(30 * time.Second):
				t.Fatal("agent did not stop")
				return -1
			}
		}, logs
	}

	stop, logs := start()
	now := time.Now()
	job := func(kind contracts.StepKind) contracts.Job {
		j := testkit.Job(e2eNodeID, kind, now)
		j.Service, j.Version = "payments", "1.8"
		art := &contracts.Artifact{Type: "tarball", Ref: arts.URL + "/payments-1.8.tgz", SHA256: sha256hex(tgz)}
		switch kind {
		case contracts.StepKindPull:
			j.Params.Artifact = art
		case contracts.StepKindStart:
			j.Params.Artifact, j.Params.Port = art, testkit.Ptr(int64(public))
			j.Params.Runtime = &contracts.RuntimeSpec{Type: contracts.RuntimeTypePython, Manager: contracts.ProcessManagerSupervised}
		case contracts.StepKindHealthCheck:
			j.Params.Probes, j.Params.IntervalSec = testkit.Ptr[int64](2), testkit.Ptr[int64](1)
		case contracts.StepKindSwitchTraffic:
			j.Params.ToVersion, j.Params.FromVersion, j.Params.Port = "1.8", "", testkit.Ptr(int64(public))
		}
		return j
	}
	for _, kind := range []contracts.StepKind{contracts.StepKindPull, contracts.StepKindStart, contracts.StepKindHealthCheck, contracts.StepKindSwitchTraffic} {
		j := job(kind)
		f.Send(t, j)
		ev, types := waitFinal(t, f, j.JobID)
		if ev.Type != "succeeded" || strings.Join(types, ",") != "accepted,started,succeeded" {
			t.Fatalf("%s: %v %+v\nlogs:\n%s", kind, types, ev, logs.String())
		}
	}
	if body := publicGet(t, public); body != "payments 1.8 on eu-1-a" {
		t.Fatalf("public port answered %q", body)
	}
	elsewhere := testkit.Job("nod_01JZ9999999999999999999999", contracts.StepKindPull, now)
	f.Send(t, elsewhere)
	if ev, _ := waitFinal(t, f, elsewhere.JobID); ev.Type != "rejected" || ev.ErrorCode != string(contracts.StepErrorCodeWrongNode) {
		t.Fatalf("job for another node: %+v", ev)
	}
	if code := stop(); code != 0 {
		t.Fatalf("run exited %d\n%s", code, logs.String())
	}
	enrols, names := f.Enrolments()
	beats := f.Beats()
	if enrols != 1 || names[0] != "eu-1-a" || len(beats) == 0 || beats[0].AgentVersion != version || beats[0].Capabilities.Os == "" || f.Unauthenticated() != 0 {
		t.Fatalf("enrols %d %v, beats %d, calls without a client certificate %d", enrols, names, len(beats), f.Unauthenticated())
	}
	if strings.Contains(logs.String(), token) {
		t.Fatal("the enrolment token is in the logs")
	}

	// After a restart the node uses its saved enrolment and brings back the process and its route.
	stop, logs = start()
	defer stop()
	if body := publicGet(t, public); body != "payments 1.8 on eu-1-a" {
		t.Fatalf("after restart the public port answered %q\n%s", body, logs.String())
	}
	if n, _ := f.Enrolments(); n != 1 {
		t.Fatalf("enrolled %d times", n)
	}
}

func sha256hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
