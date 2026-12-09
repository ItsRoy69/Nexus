// Package e2e runs the fleet's two real HTTP servers in process (C8 plain HTTP, C9 over TLS
// with client certificates) against Postgres, and drives them the way the cloud and a node
// agent do. Needs FLEET_TEST_DATABASE_URL; skipped only when it is unset (see testdb).
package e2e

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/admission"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/httpapi"
	"nexus.local/fleet/internal/nodeapi"
	"nexus.local/fleet/internal/pki"
	"nexus.local/fleet/internal/service"
	"nexus.local/fleet/internal/testdb"
	"nexus.local/fleet/internal/webhook"
)

const (
	serviceToken = "test-service-token-0123456789"
	hmacSecret   = "test-run-events-secret-0123456789"
	bootstrap    = "test-bootstrap-token-0123456789"
)

type cloudSink struct {
	mu     sync.Mutex
	events []c.RunEvent
	bad    int
	dump   *dumper
}

func (s *cloudSink) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	ts := r.Header.Get("X-Nexus-Timestamp")
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.Header.Get("X-Nexus-Signature") != webhook.Signature([]byte(hmacSecret), ts, body) {
		s.bad++
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	var ev c.RunEvent
	_ = json.Unmarshal(body, &ev)
	s.events = append(s.events, ev)
	s.dump.write("run-event", http.StatusOK, body)
	w.WriteHeader(http.StatusNoContent)
}

func (s *cloudSink) has(typ c.RunEventType) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.events {
		if e.Type == typ {
			return true
		}
	}
	return false
}

// dumper writes every response body to FLEET_E2E_DUMP_DIR when it is set, so the TypeScript
// contract validators can check what the Go servers really send. Off by default.
type dumper struct {
	mu  sync.Mutex
	dir string
	n   int
}

func (d *dumper) write(name string, status int, body []byte) {
	if d == nil || d.dir == "" || len(body) == 0 {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.n++
	clean := strings.Trim(strings.NewReplacer("/", "_", "?", "_", "=", "_", "&", "_", " ", "_").Replace(name), "_")
	_ = os.WriteFile(filepath.Join(d.dir, fmt.Sprintf("%02d_%d_%s.json", d.n, status, clean)), body, 0o600)
}

type client struct {
	t    *testing.T
	http *http.Client
	base string
	auth string
	dump *dumper
}

func (cl client) do(method, path string, in any, out any) int {
	cl.t.Helper()
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			cl.t.Fatal(err)
		}
		body = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, cl.base+path, body)
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cl.auth != "" {
		req.Header.Set("Authorization", cl.auth)
	}
	resp, err := cl.http.Do(req)
	if err != nil {
		cl.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	cl.dump.write(method+" "+req.URL.Path, resp.StatusCode, raw)
	if out != nil && len(raw) > 0 && resp.StatusCode < 300 {
		if b, ok := out.(*[]byte); ok {
			*b = raw
		} else if err := json.Unmarshal(raw, out); err != nil {
			cl.t.Fatalf("%s %s: decode %s: %v", method, path, raw, err)
		}
	}
	return resp.StatusCode
}

// TestMain holds the shared test database lock while this package's tests run.
func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

func TestCloudToNodeOverRealServers(t *testing.T) {
	pool := testdb.Open(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ca, _, err := pki.Generate(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	key, _ := c.PrivateKeyFromSeed("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
	dump := &dumper{dir: os.Getenv("FLEET_E2E_DUMP_DIR")}
	sink := &cloudSink{dump: dump}
	cloud := httptest.NewServer(sink)
	defer cloud.Close()

	// C9 over TLS on a random port; the advertised URL uses the name in the server certificate.
	certs, err := ca.NewServerCerts([]string{"localhost"}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", ca.ServerTLSConfig(certs))
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	nodeURL := "https://localhost:" + port
	svc := service.New(service.Options{
		Pool: pool, Clock: clock.Real{}, Logger: log, SigningKey: key, KeyID: "fleet-e2e", CA: ca,
		Caps: admission.Caps{PerSite: 2, Fleet: 4}, NodeAPIURL: nodeURL, BootstrapToken: bootstrap,
		Sandbox: []service.SandboxNode{{Name: "eu-1-a", Region: "eu-1", GridZone: "DE", Environments: []string{"staging", "production"},
			Power: c.NodePower{IdleW: 35, MaxW: 120}, CostPerHour: c.Money{Amount: 0.05, Currency: "USD"}}},
		Sender: webhook.NewSender(hmacSecret, 2*time.Second),
	})
	c9 := &http.Server{Handler: nodeapi.New(svc, log, nodeapi.Limits{}), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = c9.Serve(ln) }()
	defer c9.Close()
	c8srv := httptest.NewServer(httpapi.New(svc, serviceToken, log))
	defer c8srv.Close()
	go svc.RunDeliverer(ctx)
	go svc.RunMonitor(ctx, 200*time.Millisecond)

	// The node pins the CA, enrols with only server TLS, then uses its client certificate.
	roots := x509.NewCertPool()
	roots.AddCert(ca.Cert)
	nodeKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	spki, _ := x509.MarshalPKIXPublicKey(&nodeKey.PublicKey)
	anon := client{t: t, base: nodeURL, dump: dump, http: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS13}}}}
	var enrolled c.EnrolResponse
	if code := anon.do("POST", "/node/v1/enrol", c.EnrolRequest{Token: bootstrap, Name: "eu-1-a",
		PublicKeyPEM: string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: spki})), AgentVersion: "e2e",
		Capabilities: c.NodeCapabilities{Managers: []string{"systemd"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"},
	}, &enrolled); code != 200 {
		t.Fatalf("enrol: %d", code)
	}
	keyDER, _ := x509.MarshalECPrivateKey(nodeKey)
	pair, err := tls.X509KeyPair([]byte(enrolled.ClientCertPEM), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
	if err != nil {
		t.Fatal(err)
	}
	node := client{t: t, base: enrolled.NodeAPIURL, dump: dump, http: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13}}}}
	heartbeat := c.HeartbeatRequest{Status: "ready", AgentVersion: "e2e", Time: clock.Format(time.Now()), Services: []c.NodeService{},
		Capabilities: c.NodeCapabilities{Managers: []string{"systemd"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"}}
	if code := node.do("POST", "/node/v1/heartbeat", heartbeat, nil); code != 200 {
		t.Fatalf("heartbeat: %d", code)
	}
	if code := anon.do("POST", "/node/v1/heartbeat", heartbeat, nil); code != 401 {
		t.Fatalf("heartbeat without a client certificate: %d", code)
	}

	// The cloud: nodes, expand, create (plan hash over the fleet's expansion), dispatch.
	cloudAPI := client{t: t, base: c8srv.URL, dump: dump, http: &http.Client{Timeout: 10 * time.Second}, auth: "Bearer " + serviceToken}
	if code := (client{t: t, base: c8srv.URL, dump: dump, http: cloudAPI.http}).do("GET", "/fleet/v1/nodes?siteId=site-e2e", nil, nil); code != 401 {
		t.Fatalf("nodes without the service token: %d", code)
	}
	port8080 := int64(8080)
	spec := c.ServiceSpec{Name: "checkout", Kind: "service", Port: &port8080, Runtime: c.RuntimeSpec{Type: "node", Manager: "systemd"},
		Artifacts: []c.VersionArtifact{{Version: "2.4", Artifact: c.Artifact{Type: "tarball", Ref: "http://artifacts:8090/checkout-2.4.tgz",
			SHA256: "a000000000000000000000000000000000000000000000000000000000000000"}}}, Current: []c.NodeCurrentVersion{}}
	var attached service.SandboxResponse
	if code := cloudAPI.do("POST", "/fleet/v1/sites/site-e2e/sandbox", c.SandboxRequest{
		Baseline: []c.BaselineEntry{{Service: "checkout", Version: "2.3", Environment: "staging"}}, Services: []c.ServiceSpec{spec},
	}, &attached); code != 200 || len(attached.Nodes) != 1 || attached.Nodes[0].NodeID != enrolled.NodeID {
		t.Fatalf("attach sandbox: %d %+v", code, attached)
	}
	var nodes service.NodeList
	if code := cloudAPI.do("GET", "/fleet/v1/nodes?siteId=site-e2e", nil, &nodes); code != 200 || len(nodes.Items) != 1 || nodes.Items[0].Status != c.NodeStatusOnline {
		t.Fatalf("nodes: %d %+v", code, nodes)
	}
	actions := []c.Action{{Type: "deploy", Service: "checkout", Version: "2.4", Environment: "staging", Strategy: c.DeployStrategyCanary}}
	placement := c.PlacementChosen{Region: "eu-1", NodeIDs: []string{enrolled.NodeID}, NotBefore: clock.Format(time.Now())}
	var expanded c.ExpandResponse
	if code := cloudAPI.do("POST", "/fleet/v1/expand", c.ExpandRequest{SiteID: "site-e2e", Actions: actions, Placement: placement,
		Services: []c.ServiceSpec{spec}, HealthChecks: []c.ServiceHealthChecks{}}, &expanded); code != 200 {
		t.Fatalf("expand: %d", code)
	}
	actionsJSON, _ := json.Marshal(actions)
	placementJSON, _ := json.Marshal(placement)
	hash, err := c.PlanHash(actionsJSON, expanded.Steps, placementJSON)
	if err != nil {
		t.Fatal(err)
	}
	create := c.CreateRunRequest{RunID: "run_e2e", SiteID: "site-e2e", TaskID: "tsk_e2e", PlanHash: hash, Actions: actions,
		Placement: placement, Services: []c.ServiceSpec{spec}, HealthChecks: []c.ServiceHealthChecks{}, Environment: "staging",
		CallbackURL: cloud.URL + "/internal/v1/run-events"}
	var run c.Run
	if code := cloudAPI.do("POST", "/fleet/v1/runs", create, &run); code != 201 || run.Status != c.RunStatusReady {
		t.Fatalf("create run: %d %s", code, run.Status)
	}
	if code := cloudAPI.do("POST", "/fleet/v1/runs", create, &run); code != 200 {
		t.Fatalf("repeat create: %d", code)
	}
	var disp c.DispatchResponse
	if code := cloudAPI.do("POST", "/fleet/v1/runs/run_e2e/dispatch", c.DispatchRequest{DispatchID: "dsp_e2e_1", StepIDs: []string{"s01"}, Attempt: 1}, &disp); code != 202 {
		t.Fatalf("dispatch: %d", code)
	}
	if code := cloudAPI.do("POST", "/fleet/v1/runs/run_e2e/dispatch", c.DispatchRequest{DispatchID: "dsp_e2e_1", StepIDs: []string{"s02"}, Attempt: 1}, nil); code != 409 {
		t.Fatalf("dispatchId reused for other steps: %d", code)
	}

	// The node long-polls, verifies the signature with the pinned keys, runs and reports.
	var raw []byte
	if code := node.do("GET", "/node/v1/jobs/next?wait=5", nil, &raw); code != 200 {
		t.Fatalf("jobs/next: %d", code)
	}
	keys := map[string]ed25519.PublicKey{}
	for _, k := range enrolled.FleetSigningKeys {
		pub, err := c.PublicKeyFromB64(k.PublicKey)
		if err != nil {
			t.Fatal(err)
		}
		keys[k.KeyID] = pub
	}
	job, err := c.VerifySignedJobJSON(raw, keys)
	if err != nil || job.NodeID != enrolled.NodeID || job.JobID != disp.Dispatches[0].JobID {
		t.Fatalf("job: %v %+v", err, job)
	}
	now := clock.Format(time.Now())
	if code := node.do("POST", "/node/v1/jobs/"+job.JobID+"/events", c.NodeEventBatch{Events: []c.NodeEvent{
		{Seq: 1, Type: "accepted", At: now}, {Seq: 2, Type: "succeeded", At: now, Output: map[string]any{"cached": false}},
	}}, nil); code != 204 {
		t.Fatalf("events: %d", code)
	}
	if code := cloudAPI.do("GET", "/fleet/v1/runs/run_e2e", nil, &run); code != 200 || run.StepStates[0].Status != c.StepStatusSucceeded || run.Status != c.RunStatusActive {
		t.Fatalf("run after the step: %d %s %+v", code, run.Status, run.StepStates[0])
	}
	if code := node.do("GET", "/node/v1/jobs/next?wait=0", nil, nil); code != 204 {
		t.Fatalf("no more jobs: %d", code)
	}

	// Run events reach the cloud signed, in order.
	deadline := time.Now().Add(10 * time.Second)
	for !sink.has(c.RunEventTypeStepResult) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	sink.mu.Lock()
	got := append([]c.RunEvent(nil), sink.events...)
	bad := sink.bad
	sink.mu.Unlock()
	if bad != 0 || len(got) < 4 {
		t.Fatalf("cloud received %d events (%d with bad signatures)", len(got), bad)
	}
	for i, ev := range got {
		if ev.Seq != int64(i+1) {
			t.Fatalf("event %d has seq %d", i, ev.Seq)
		}
	}
	if got[3].Type != c.RunEventTypeStepResult || got[3].Result.Status != c.ToolStatusSucceeded {
		t.Fatalf("events %+v", got)
	}

	// Revocation: an enrolled node of a deleted site is refused.
	var tok c.EnrolmentTokenResponse
	if code := cloudAPI.do("POST", "/fleet/v1/sites/site-gone/enrolment-tokens", c.EnrolmentTokenRequest{TtlSec: 600, Name: "gone-1",
		Region: "eu-1", GridZone: "DE", Environments: []string{"staging"}}, &tok); code != 200 {
		t.Fatalf("token: %d", code)
	}
	gKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	gSPKI, _ := x509.MarshalPKIXPublicKey(&gKey.PublicKey)
	var gone c.EnrolResponse
	if code := anon.do("POST", "/node/v1/enrol", c.EnrolRequest{Token: tok.Token, Name: "gone-1",
		PublicKeyPEM: string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: gSPKI})), AgentVersion: "e2e",
		Capabilities: c.NodeCapabilities{Managers: []string{}, Runtimes: []string{}}}, &gone); code != 200 {
		t.Fatalf("site enrol: %d", code)
	}
	gDER, _ := x509.MarshalECPrivateKey(gKey)
	gPair, _ := tls.X509KeyPair([]byte(gone.ClientCertPEM), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: gDER}))
	goneNode := client{t: t, base: nodeURL, dump: dump, http: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, Certificates: []tls.Certificate{gPair}, MinVersion: tls.VersionTLS13}}}}
	if code := goneNode.do("POST", "/node/v1/heartbeat", heartbeat, nil); code != 200 {
		t.Fatalf("site node heartbeat: %d", code)
	}
	if code := cloudAPI.do("DELETE", "/fleet/v1/sites/site-gone", nil, nil); code != 204 {
		t.Fatalf("delete site: %d", code)
	}
	if code := goneNode.do("POST", "/node/v1/heartbeat", heartbeat, nil); code != 401 {
		t.Fatalf("revoked node heartbeat: %d", code)
	}
	if code := cloudAPI.do("POST", "/fleet/v1/runs/run_e2e/close", c.CloseRunRequest{Outcome: c.RunOutcomeSucceeded, Reason: "done"}, &run); code != 200 || run.Status != c.RunStatusClosed {
		t.Fatalf("close: %d %s", code, run.Status)
	}
}
