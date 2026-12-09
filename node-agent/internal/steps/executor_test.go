package steps_test

import (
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
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/artifact"
	"nexus.local/node-agent/internal/manager"
	"nexus.local/node-agent/internal/profile"
	"nexus.local/node-agent/internal/redact"
	"nexus.local/node-agent/internal/steps"
	"nexus.local/node-agent/internal/testkit"
	"nexus.local/node-agent/internal/traffic"
)

const nodeID = "nod_01JZ0000000000000000000000"

const app = `import http.server, os
V = os.environ["NEXUS_VERSION"]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = ("payments " + V + " " + os.environ.get("NODE_NAME", "") + " " + self.path).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", int(os.environ["PORT"])), H).serve_forever()
`

const suite = `#!/bin/sh
echo "suite on $NODE_NAME with token=$API_TOKEN"
case "$1" in
  fail) echo "2 of 9 cases failed"; exit 3 ;;
  hang) sleep 30 ;;
esac
echo "PASS: 9 cases"
`

type artifacts struct {
	srv   *httptest.Server
	files map[string][]byte
}

func (a *artifacts) art(file string) *contracts.Artifact {
	sum := sha256.Sum256(a.files[file])
	return &contracts.Artifact{Type: "tarball", Ref: a.srv.URL + "/" + file, SHA256: hex.EncodeToString(sum[:])}
}

func newArtifacts(t *testing.T) *artifacts {
	a := &artifacts{files: map[string][]byte{
		"payments-1.0.tgz":   testkit.Tarball(t, testkit.TarEntry{Name: "app.py", Body: app}),
		"payments-1.1.tgz":   testkit.Tarball(t, testkit.TarEntry{Name: "app.py", Body: app}, testkit.TarEntry{Name: "NOTES", Body: "1.1"}),
		"regression-4.2.tgz": testkit.Tarball(t, testkit.TarEntry{Name: "bin/", Type: '5', Mode: 0o755}, testkit.TarEntry{Name: "bin/regression", Body: suite, Mode: 0o755}),
		"evil-1.0.tgz":       testkit.Tarball(t, testkit.TarEntry{Name: "../../etc/cron.d/evil", Body: "* * * * * root id"}),
	}}
	a.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, ok := a.files[strings.TrimPrefix(r.URL.Path, "/")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(b)
	}))
	t.Cleanup(a.srv.Close)
	return a
}

type node struct {
	dir   string
	exe   *steps.Executor
	proxy *traffic.Embedded
	reg   *steps.Registry
}

func newNode(t *testing.T, dev bool) *node {
	t.Helper()
	dir := t.TempDir()
	reg, err := steps.OpenRegistry(filepath.Join(dir, "instances.json"))
	if err != nil {
		t.Fatal(err)
	}
	sup := &manager.Supervised{Dev: dev, LogDir: filepath.Join(dir, "logs"), StartWait: 300 * time.Millisecond}
	t.Cleanup(sup.Close)
	proxy := traffic.NewEmbedded("127.0.0.1", filepath.Join(dir, "routes.json"))
	t.Cleanup(proxy.Close)
	if err := os.MkdirAll(filepath.Join(dir, "secrets"), 0o700); err != nil {
		t.Fatal(err)
	}
	exe := steps.New(steps.Config{
		ReleasesDir: filepath.Join(dir, "releases"), SecretsDir: filepath.Join(dir, "secrets"), NodeName: "eu-1-a", Region: "eu-1",
		Fetcher: artifact.NewFetcher(filepath.Join(dir, "cache"), 1<<20), Limits: artifact.DefaultLimits(), Registry: reg,
		Managers: map[string]manager.Manager{"supervised": sup}, Traffic: proxy, Interp: profile.LookupInterpreters(exec.LookPath),
		Redact: redact.New(),
	})
	return &node{dir: dir, exe: exe, proxy: proxy, reg: reg}
}

func freePort(t *testing.T) int {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func get(t *testing.T, port int) string {
	t.Helper()
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/hello", port))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return string(b)
}

func run(t *testing.T, n *node, j contracts.Job) steps.Outcome {
	t.Helper()
	var lines []string
	out := n.exe.Execute(context.Background(), j, func(l ...string) { lines = append(lines, l...) })
	out.Output["_lines"] = lines
	return out
}

func want(t *testing.T, what string, out steps.Outcome, typ string, code contracts.StepErrorCode, applied string) {
	t.Helper()
	if out.Type != typ || (code != "" && out.ErrorCode != code) || out.SideEffects.Applied != applied || out.SideEffects.Resources == nil {
		t.Fatalf("%s: got %s %s applied=%s (%s), want %s %s applied=%s", what, out.Type, out.ErrorCode, out.SideEffects.Applied, out.Message, typ, code, applied)
	}
}

func TestStepsAgainstRealProcesses(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is needed for this test")
	}
	arts := newArtifacts(t)
	n := newNode(t, true)
	public := freePort(t)
	now := time.Now()
	job := func(kind contracts.StepKind, version string) contracts.Job {
		j := testkit.Job(nodeID, kind, now)
		j.Service, j.Version = "payments", version
		if j.Params.Artifact != nil {
			j.Params.Artifact = arts.art("payments-" + version + ".tgz")
		}
		if j.Params.Runtime != nil {
			j.Params.Runtime = &contracts.RuntimeSpec{Type: contracts.RuntimeTypePython, Manager: contracts.ProcessManagerSupervised}
		}
		if j.Params.Port != nil {
			j.Params.Port = testkit.Ptr(int64(public))
		}
		if kind == contracts.StepKindSwitchTraffic {
			j.Params.ToVersion, j.Params.FromVersion = version, ""
		}
		return j
	}

	// pull: download, verify, unpack; a second pull is a cache hit.
	out := run(t, n, job(contracts.StepKindPull, "1.0"))
	want(t, "pull", out, "succeeded", "", "yes")
	if out.Output["cached"] != false || out.Output["digest"] != "sha256:"+arts.art("payments-1.0.tgz").SHA256 {
		t.Fatalf("pull output %v", out.Output)
	}
	out = run(t, n, job(contracts.StepKindPull, "1.0"))
	want(t, "cached pull", out, "succeeded", "", "no")
	if out.Output["cached"] != true {
		t.Fatalf("second pull was not a cache hit: %v", out.Output)
	}

	// A digest that does not match the plan, and an archive that escapes its folder.
	bad := job(contracts.StepKindPull, "1.1")
	bad.Params.Artifact.SHA256 = testkit.SHA
	want(t, "digest mismatch", run(t, n, bad), "failed", contracts.StepErrorCodeDigestMismatch, "no")
	if _, err := os.Stat(n.exe.ReleaseDir(steps.SiteKey("site-a"), "payments", "1.1")); !os.IsNotExist(err) {
		t.Fatal("a release was unpacked from an artifact that failed its digest")
	}
	evil := job(contracts.StepKindPull, "1.0")
	evil.Service, evil.Params.Artifact = "evil", arts.art("evil-1.0.tgz")
	want(t, "unsafe archive", run(t, n, evil), "failed", contracts.StepErrorCodePullFailed, "no")

	// start: refused before a pull, then beside nothing on an internal port; again is a no-op.
	want(t, "start before pull", run(t, n, job(contracts.StepKindStart, "1.1")), "failed", contracts.StepErrorCodeStartFailed, "no")
	out = run(t, n, job(contracts.StepKindStart, "1.0"))
	want(t, "start", out, "succeeded", "", "yes")
	p10, _ := out.Output["internalPort"].(int)
	if p10 < 20000 || p10 > 29999 || out.Output["runtime"] != "python" || !strings.HasPrefix(out.Output["instance"].(string), "nexus-") {
		t.Fatalf("start output %v", out.Output)
	}
	want(t, "start again", run(t, n, job(contracts.StepKindStart, "1.0")), "succeeded", "", "no")

	// health_check and bake on 127.0.0.1.
	hc := job(contracts.StepKindHealthCheck, "1.0")
	hc.Params.Probes, hc.Params.IntervalSec = testkit.Ptr[int64](2), testkit.Ptr[int64](1)
	out = run(t, n, hc)
	want(t, "health", out, "succeeded", "", "no")
	if out.Output["passed"] != true {
		t.Fatalf("health output %v", out.Output)
	}
	bake := job(contracts.StepKindBake, "1.0")
	bake.Params.DurationSec, bake.Params.IntervalSec = testkit.Ptr[int64](1), testkit.Ptr[int64](1)
	want(t, "bake", run(t, n, bake), "succeeded", "", "no")
	want(t, "health of a version not started", run(t, n, job(contracts.StepKindHealthCheck, "1.1")), "failed", contracts.StepErrorCodeHealthCheckFailed, "no")

	// switch_traffic: the public port serves 1.0, then 1.1 started beside it.
	out = run(t, n, job(contracts.StepKindSwitchTraffic, "1.0"))
	want(t, "switch to 1.0", out, "succeeded", "", "yes")
	if body := get(t, public); !strings.HasPrefix(body, "payments 1.0 eu-1-a /hello") {
		t.Fatalf("public port answered %q", body)
	}
	want(t, "pull 1.1", run(t, n, job(contracts.StepKindPull, "1.1")), "succeeded", "", "yes")
	want(t, "start 1.1", run(t, n, job(contracts.StepKindStart, "1.1")), "succeeded", "", "yes")
	sw := job(contracts.StepKindSwitchTraffic, "1.1")
	sw.Params.ToVersion, sw.Params.FromVersion = "1.1", "1.0"
	out = run(t, n, sw)
	want(t, "switch to 1.1", out, "succeeded", "", "yes")
	if out.Output["from"] != "1.0" || out.Output["to"] != "1.1" || out.Output["adapter"] != "embedded" || out.Output["port"] != public {
		t.Fatalf("switch output %v", out.Output)
	}
	if body := get(t, public); !strings.HasPrefix(body, "payments 1.1") {
		t.Fatalf("after the switch the public port answered %q", body)
	}
	want(t, "switch again", run(t, n, sw), "succeeded", "", "no")

	// stop: never the version taking traffic; the old one stops, and stopping it again is a no-op.
	stopActive := job(contracts.StepKindStop, "1.1")
	stopActive.Params.StopVersion = "1.1"
	want(t, "stop the active version", run(t, n, stopActive), "failed", contracts.StepErrorCodeStopFailed, "no")
	stopOld := job(contracts.StepKindStop, "1.0")
	stopOld.Params.StopVersion = "1.0"
	out = run(t, n, stopOld)
	want(t, "stop 1.0", out, "succeeded", "", "yes")
	if out.Output["stopped"] != true {
		t.Fatalf("stop output %v", out.Output)
	}
	out = run(t, n, stopOld)
	want(t, "stop 1.0 again", out, "succeeded", "", "no")
	if out.Output["stopped"] != false {
		t.Fatalf("second stop output %v", out.Output)
	}
	if body := get(t, public); !strings.HasPrefix(body, "payments 1.1") {
		t.Fatalf("stopping the old version broke traffic: %q", body)
	}
	svcs := n.exe.Services(context.Background())
	if len(svcs) != 1 || svcs[0].Version != "1.1" || !svcs[0].Active || svcs[0].SiteID == nil || *svcs[0].SiteID != "site-a" {
		t.Fatalf("services %+v", svcs)
	}
}

func TestRunSuite(t *testing.T) {
	arts := newArtifacts(t)
	n := newNode(t, true)
	secret := "tok-9f8e7d6c5b4a"
	if err := os.WriteFile(filepath.Join(n.dir, "secrets", "regression.env"), []byte("# suite secrets\nAPI_TOKEN="+secret+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	suiteJob := func(args ...string) contracts.Job {
		j := testkit.Job(nodeID, contracts.StepKindRunSuite, time.Now())
		j.Params.Artifact, j.Params.Args, j.TimeoutSec = arts.art("regression-4.2.tgz"), args, 20
		return j
	}
	want(t, "suite before pull", run(t, n, suiteJob()), "failed", contracts.StepErrorCodeSuiteFailed, "no")
	pull := testkit.Job(nodeID, contracts.StepKindPull, time.Now())
	pull.Service, pull.Version, pull.Params.Artifact = "regression", "4.2", arts.art("regression-4.2.tgz")
	want(t, "pull suite", run(t, n, pull), "succeeded", "", "yes")

	out := run(t, n, suiteJob())
	want(t, "suite pass", out, "succeeded", "", "no")
	tailLines, _ := out.Output["outputTail"].([]string)
	if out.Output["exitCode"] != 0 || !testkit.HasLine(tailLines, "PASS: 9 cases") || !testkit.HasLine(tailLines, "suite on eu-1-a") {
		t.Fatalf("suite output %v", out.Output)
	}
	for _, l := range append(tailLines, out.Output["_lines"].([]string)...) {
		if strings.Contains(l, secret) {
			t.Fatalf("secret in suite output: %q", l)
		}
	}
	if !testkit.HasLine(out.Output["_lines"].([]string), "token=[REDACTED]") {
		t.Fatalf("streamed lines %v", out.Output["_lines"])
	}

	out = run(t, n, suiteJob("fail"))
	want(t, "suite fail", out, "failed", contracts.StepErrorCodeSuiteFailed, "no")
	if out.Output["exitCode"] != 3 || !testkit.HasLine(out.Output["outputTail"].([]string), "2 of 9 cases failed") {
		t.Fatalf("failed suite output %v", out.Output)
	}

	hang := suiteJob("hang")
	hang.TimeoutSec = 1
	began := time.Now()
	out = run(t, n, hang)
	want(t, "suite timeout", out, "failed", contracts.StepErrorCodeSuiteFailed, "no")
	if !strings.Contains(out.Message, "1s timeout") || time.Since(began) > 10*time.Second {
		t.Fatalf("timeout: %s after %s", out.Message, time.Since(began))
	}

	if err := os.Chmod(filepath.Join(n.dir, "secrets", "regression.env"), 0o644); err != nil {
		t.Fatal(err)
	}
	out = run(t, n, suiteJob())
	want(t, "readable secrets file", out, "failed", contracts.StepErrorCodeSuiteFailed, "no")
	if !strings.Contains(out.Message, "0600") {
		t.Fatalf("message %q", out.Message)
	}
}

func TestSupervisedNeedsDevMode(t *testing.T) {
	arts := newArtifacts(t)
	n := newNode(t, false)
	pull := testkit.Job(nodeID, contracts.StepKindPull, time.Now())
	pull.Service, pull.Version, pull.Params.Artifact = "payments", "1.0", arts.art("payments-1.0.tgz")
	want(t, "pull", run(t, n, pull), "succeeded", "", "yes")
	start := testkit.Job(nodeID, contracts.StepKindStart, time.Now())
	start.Service, start.Version, start.Params.Artifact = "payments", "1.0", arts.art("payments-1.0.tgz")
	start.Params.Runtime = &contracts.RuntimeSpec{Type: contracts.RuntimeTypePython, Manager: contracts.ProcessManagerSupervised}
	want(t, "supervised without --dev", run(t, n, start), "failed", contracts.StepErrorCodeUnsupportedRuntime, "no")
	start.Params.Runtime.Manager = contracts.ProcessManagerSystemd
	want(t, "manager not on this node", run(t, n, start), "failed", contracts.StepErrorCodeUnsupportedRuntime, "no")
	if len(n.reg.All()) != 0 {
		t.Fatal("a refused start was recorded")
	}
}

// fakeManager records starts; nothing runs until Start.
type fakeManager struct {
	name    string
	running map[string]bool
	starts  []manager.Instance
}

func (f *fakeManager) Name() string { return f.name }
func (f *fakeManager) Start(_ context.Context, inst manager.Instance) error {
	f.starts = append(f.starts, inst)
	f.running[inst.Name] = true
	return nil
}
func (f *fakeManager) Stop(_ context.Context, inst manager.Instance) (bool, error) {
	was := f.running[inst.Name]
	delete(f.running, inst.Name)
	return was, nil
}
func (f *fakeManager) Running(_ context.Context, inst manager.Instance) (bool, error) {
	return f.running[inst.Name], nil
}
func (f *fakeManager) RunOnce(context.Context, manager.Instance) (manager.Result, error) {
	return manager.Result{}, nil
}

func TestRestoreBringsBackInstancesAfterAReboot(t *testing.T) {
	dir := t.TempDir()
	reg, err := steps.OpenRegistry(filepath.Join(dir, "instances.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "secrets"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "secrets", "payments.env"), []byte("DB_PASSWORD=pw-0123456789\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, rec := range []steps.Record{
		{SiteID: "site-a", SiteKey: "k", Service: "payments", Version: "1.8", Manager: "systemd", Instance: "nexus-k-payments@1.8", Port: 20001,
			Argv: []string{"/usr/bin/python3", "app.py"}, Env: map[string]string{"PORT": "20001"}},
		{SiteID: "site-a", SiteKey: "k", Service: "payments", Version: "1.7", Manager: "systemd", Instance: "nexus-k-payments@1.7", Port: 20002},
		{SiteID: "site-a", SiteKey: "k", Service: "report", Version: "1.0", Manager: "cron", Instance: "nexus-k-report@1.0", Schedule: "0 * * * *"},
		{SiteID: "site-a", SiteKey: "k", Service: "old", Version: "1.0", Manager: "gone", Instance: "nexus-k-old@1.0", Port: 20003},
	} {
		if err := reg.Put(rec); err != nil {
			t.Fatal(err)
		}
	}
	sd := &fakeManager{name: "systemd", running: map[string]bool{"nexus-k-payments@1.7": true}}
	exe := steps.New(steps.Config{Registry: reg, SecretsDir: filepath.Join(dir, "secrets"), Managers: map[string]manager.Manager{"systemd": sd},
		Traffic: traffic.NewEmbedded("127.0.0.1", filepath.Join(dir, "routes.json"))})
	if errs := exe.Restore(context.Background()); len(errs) != 0 {
		t.Fatal(errs)
	}
	if len(sd.starts) != 1 || sd.starts[0].Name != "nexus-k-payments@1.8" || sd.starts[0].Env["DB_PASSWORD"] != "pw-0123456789" ||
		sd.starts[0].Env["PORT"] != "20001" {
		t.Fatalf("restored %+v", sd.starts)
	}
	if errs := exe.Restore(context.Background()); len(errs) != 0 || len(sd.starts) != 1 {
		t.Fatalf("a second restore started %d more", len(sd.starts)-1)
	}
}
