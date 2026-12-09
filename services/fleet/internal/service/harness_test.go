package service

// Postgres integration tests. They need FLEET_TEST_DATABASE_URL (scripts/test-db.sh
// nexus_test_fleet) and are skipped only when it is unset. Every test truncates the fleet
// tables, so tests in this package never run in parallel.

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/admission"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/pki"
	"nexus.local/fleet/internal/testdb"
	"nexus.local/fleet/internal/webhook"
)

const (
	testSite      = "site-1"
	testBootstrap = "test-bootstrap-token-0123456789"
	testSecret    = "test-run-events-secret-0123456789"
	testSeed      = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
	testCallback  = "http://cloud.invalid/fleet-events"
)

var t0 = time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)

var sandboxNodes = []SandboxNode{
	{Name: "eu-1-a", Region: "eu-1", GridZone: "DE", Environments: []string{"staging", "production"}, Power: c.NodePower{IdleW: 35, MaxW: 120}, CostPerHour: c.Money{Amount: 0.05, Currency: "USD"}},
	{Name: "eu-1-b", Region: "eu-1", GridZone: "DE", Environments: []string{"staging", "production"}, Power: c.NodePower{IdleW: 35, MaxW: 120}, CostPerHour: c.Money{Amount: 0.05, Currency: "USD"}},
	{Name: "in-1-a", Region: "in-1", GridZone: "IN-SO", Environments: []string{"staging", "production"}, Power: c.NodePower{IdleW: 35, MaxW: 120}, CostPerHour: c.Money{Amount: 0.05, Currency: "USD"}},
}

type harness struct {
	t     *testing.T
	ctx   context.Context
	pool  *pgxpool.Pool
	clock *clock.Fake
	s     *Service
	ca    *pki.CA
	keys  map[string]ed25519.PublicKey
}

func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return testdb.Open(t)
}

type harnessOpt func(*Options)

func newHarness(t *testing.T, opts ...harnessOpt) *harness {
	t.Helper()
	pool := testPool(t)
	ca, _, err := pki.Generate(t0)
	if err != nil {
		t.Fatal(err)
	}
	key, err := c.PrivateKeyFromSeed(testSeed)
	if err != nil {
		t.Fatal(err)
	}
	fake := clock.NewFake(t0)
	o := Options{
		Pool: pool, Clock: fake, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		SigningKey: key, KeyID: "fleet-test-1", CA: ca, Caps: admission.Caps{PerSite: 2, Fleet: 3},
		NodeAPIURL: "https://fleet:8443", BootstrapToken: testBootstrap, Sandbox: sandboxNodes,
		Sender:       webhook.NewSender(testSecret, 2*time.Second),
		NodeDefaults: NodeDefaults{Power: c.NodePower{IdleW: 35, MaxW: 120}, CostPerHour: c.Money{Amount: 0.05, Currency: "USD"}},
	}
	for _, opt := range opts {
		opt(&o)
	}
	return &harness{
		t: t, ctx: context.Background(), pool: pool, clock: fake, s: New(o), ca: ca,
		keys: map[string]ed25519.PublicKey{"fleet-test-1": key.Public().(ed25519.PublicKey)},
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func publicKeyPEM(t *testing.T) string {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&k.PublicKey)
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func enrolRequest(t *testing.T, token, name string) []byte {
	return mustJSON(t, c.EnrolRequest{
		Token: token, Name: name, PublicKeyPEM: publicKeyPEM(t), AgentVersion: "test",
		Capabilities: c.NodeCapabilities{Managers: []string{"systemd"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"},
	})
}

func certSerial(t *testing.T, certPEM string) string {
	t.Helper()
	b, _ := pem.Decode([]byte(certPEM))
	if b == nil {
		t.Fatal("no certificate")
	}
	cert, err := x509.ParseCertificate(b.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return pki.SerialHex(cert.SerialNumber)
}

// sandbox enrols a sandbox node by name and reports a heartbeat, so it is online.
func (h *harness) sandbox(name string) c.EnrolResponse {
	h.t.Helper()
	resp, err := h.s.Enrol(h.ctx, enrolRequest(h.t, testBootstrap, name))
	if err != nil {
		h.t.Fatalf("enrol %s: %v", name, err)
	}
	h.heartbeat(resp.NodeID)
	return resp
}

func (h *harness) heartbeat(nodeID string) c.HeartbeatResponse {
	h.t.Helper()
	resp, err := h.s.Heartbeat(h.ctx, nodeID, mustJSON(h.t, c.HeartbeatRequest{
		Status: "ready", Load1: 0.1, AgentVersion: "test", Time: clock.Format(h.clock.Now()), Services: []c.NodeService{},
		Capabilities: c.NodeCapabilities{Managers: []string{"systemd"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"},
	}))
	if err != nil {
		h.t.Fatalf("heartbeat: %v", err)
	}
	return resp
}

func strp(s string) *string { return &s }

func checkoutSpec(current map[string]string) c.ServiceSpec {
	port := int64(8080)
	spec := c.ServiceSpec{
		Name: "checkout", Kind: "service", Port: &port, Runtime: c.RuntimeSpec{Type: "node", Manager: "systemd"},
		Current: []c.NodeCurrentVersion{},
	}
	for i, v := range []string{"2.2", "2.3", "2.4"} {
		spec.Artifacts = append(spec.Artifacts, c.VersionArtifact{Version: v, Artifact: c.Artifact{
			Type: "tarball", Ref: "http://artifacts:8090/checkout-" + v + ".tgz", SHA256: string(rune('a'+i)) + "0000000000000000000000000000000000000000000000000000000000000000"[:63],
		}})
	}
	for node, v := range current {
		spec.Current = append(spec.Current, c.NodeCurrentVersion{NodeID: node, Version: strp(v)})
	}
	return spec
}

type runSpec struct {
	runID, site, service, version, env, callback string
	nodes                                        []string
	notBefore                                    *string
	current                                      map[string]string
}

// runRequest builds a CreateRunRequest whose planHash is computed over the fleet's own
// expansion, as the cloud does.
func (h *harness) runRequest(rs runSpec) []byte {
	h.t.Helper()
	if rs.site == "" {
		rs.site = testSite
	}
	if rs.service == "" {
		rs.service = "checkout"
	}
	if rs.version == "" {
		rs.version = "2.4"
	}
	if rs.env == "" {
		rs.env = "production"
	}
	if rs.callback == "" {
		rs.callback = testCallback
	}
	spec := checkoutSpec(rs.current)
	spec.Name = rs.service
	actions := []c.Action{{Type: "deploy", Service: rs.service, Version: rs.version, Environment: rs.env, Strategy: c.DeployStrategyCanary}}
	placement := c.PlacementChosen{Region: "eu-1", NodeIDs: rs.nodes, NotBefore: clock.Format(t0)}
	exp, err := h.s.Expand(h.ctx, mustJSON(h.t, c.ExpandRequest{SiteID: rs.site, Actions: actions, Placement: placement,
		Services: []c.ServiceSpec{spec}, HealthChecks: []c.ServiceHealthChecks{}}))
	if err != nil {
		h.t.Fatalf("expand: %v", err)
	}
	hash, err := c.PlanHash(mustJSON(h.t, actions), exp.Steps, mustJSON(h.t, placement))
	if err != nil {
		h.t.Fatal(err)
	}
	return mustJSON(h.t, c.CreateRunRequest{
		RunID: rs.runID, SiteID: rs.site, TaskID: "tsk_" + rs.runID, PlanHash: hash, Actions: actions, Placement: placement,
		Services: []c.ServiceSpec{spec}, HealthChecks: []c.ServiceHealthChecks{}, Environment: rs.env,
		NotBefore: rs.notBefore, CallbackURL: rs.callback,
	})
}

func (h *harness) createRun(rs runSpec) c.Run {
	h.t.Helper()
	res, err := h.s.CreateRun(h.ctx, h.runRequest(rs))
	if err != nil {
		h.t.Fatalf("create run %s: %v", rs.runID, err)
	}
	return res.Run
}

func (h *harness) run(id string) c.Run {
	h.t.Helper()
	r, err := h.s.GetRun(h.ctx, id)
	if err != nil {
		h.t.Fatalf("get run %s: %v", id, err)
	}
	return r
}

func (h *harness) events(runID string) []c.RunEvent {
	h.t.Helper()
	rows, err := h.pool.Query(h.ctx, `SELECT body FROM fleet.run_events WHERE run_id = $1 ORDER BY seq`, runID)
	if err != nil {
		h.t.Fatal(err)
	}
	defer rows.Close()
	var out []c.RunEvent
	for rows.Next() {
		var body string
		if err := rows.Scan(&body); err != nil {
			h.t.Fatal(err)
		}
		var ev c.RunEvent
		if err := json.Unmarshal([]byte(body), &ev); err != nil {
			h.t.Fatal(err)
		}
		out = append(out, ev)
	}
	return out
}

func eventTypes(evs []c.RunEvent) []string {
	out := make([]string, 0, len(evs))
	for _, e := range evs {
		out = append(out, string(e.Type))
	}
	return out
}

func lastEvent(evs []c.RunEvent, typ c.RunEventType) *c.RunEvent {
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Type == typ {
			return &evs[i]
		}
	}
	return nil
}

func (h *harness) dispatch(runID, dispatchID string, attempt int64, steps ...string) c.DispatchResponse {
	h.t.Helper()
	resp, err := h.s.Dispatch(h.ctx, runID, mustJSON(h.t, c.DispatchRequest{DispatchID: dispatchID, StepIDs: steps, Attempt: attempt}))
	if err != nil {
		h.t.Fatalf("dispatch %v: %v", steps, err)
	}
	return resp
}

func (h *harness) nextJob(nodeID string) c.Job {
	h.t.Helper()
	raw, err := h.s.NextJob(h.ctx, nodeID, 0)
	if err != nil || raw == nil {
		h.t.Fatalf("next job for %s: %v (nil=%v)", nodeID, err, raw == nil)
	}
	job, err := c.VerifySignedJobJSON(raw, h.keys)
	if err != nil {
		h.t.Fatalf("signed job does not verify: %v", err)
	}
	return job
}

func (h *harness) report(nodeID, jobID string, evs ...c.NodeEvent) {
	h.t.Helper()
	if err := h.s.NodeEvents(h.ctx, nodeID, jobID, mustJSON(h.t, c.NodeEventBatch{Events: evs})); err != nil {
		h.t.Fatalf("node events: %v", err)
	}
}

// succeed runs a job to success on its node.
func (h *harness) succeed(nodeID string) c.Job {
	h.t.Helper()
	job := h.nextJob(nodeID)
	at := clock.Format(h.clock.Now())
	h.report(nodeID, job.JobID, c.NodeEvent{Seq: 1, Type: "accepted", At: at}, c.NodeEvent{Seq: 2, Type: "succeeded", At: at})
	return job
}

func wantReason(t *testing.T, err error, status int, reason string) {
	t.Helper()
	e := apierr.As(err)
	if e == nil || e.Status != status {
		t.Fatalf("err = %v, want HTTP %d (%s)", err, status, reason)
	}
	if reason != "" && (e.Details == nil || e.Details["reason"] != reason) {
		t.Fatalf("err details %v, want reason %s", e.Details, reason)
	}
}

func stepState(r c.Run, id string) c.RunStepState {
	for _, s := range r.StepStates {
		if s.StepID == id {
			return s
		}
	}
	return c.RunStepState{}
}
