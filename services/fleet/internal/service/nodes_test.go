package service

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
)

func TestBootstrapEnrolment(t *testing.T) {
	h := newHarness(t)
	first, err := h.s.Enrol(h.ctx, enrolRequest(t, testBootstrap, "eu-1-a"))
	if err != nil {
		t.Fatal(err)
	}
	if first.SiteID != nil || first.Region != "eu-1" || first.GridZone != "DE" || first.NodeAPIURL != "https://fleet:8443" ||
		len(first.FleetSigningKeys) != 1 || first.FleetSigningKeys[0].KeyID != "fleet-test-1" || first.CaCertPEM != string(h.ca.CertPEM) {
		t.Fatalf("enrol response %+v", first)
	}
	serial1 := certSerial(t, first.ClientCertPEM)
	if err := h.s.AuthenticateNode(h.ctx, first.NodeID, serial1); err != nil {
		t.Fatalf("authenticate: %v", err)
	}
	// Re-enrolling the same sandbox name keeps the nodeId and replaces the certificate.
	second, err := h.s.Enrol(h.ctx, enrolRequest(t, testBootstrap, "eu-1-a"))
	if err != nil || second.NodeID != first.NodeID {
		t.Fatalf("re-enrol: %v %s vs %s", err, second.NodeID, first.NodeID)
	}
	wantReason(t, h.s.AuthenticateNode(h.ctx, first.NodeID, serial1), 401, "")
	if err := h.s.AuthenticateNode(h.ctx, first.NodeID, certSerial(t, second.ClientCertPEM)); err != nil {
		t.Fatalf("new certificate: %v", err)
	}
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, testBootstrap, "not-in-sandbox"))
	wantReason(t, err, 403, "")
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, "test-bootstrap-token-0123456780", "eu-1-a"))
	wantReason(t, err, 401, "")

	prod := newHarness(t, func(o *Options) { o.BootstrapToken = "" })
	_, err = prod.s.Enrol(prod.ctx, enrolRequest(t, testBootstrap, "eu-1-a"))
	wantReason(t, err, 401, "")
}

func TestEnrolmentTokens(t *testing.T) {
	h := newHarness(t)
	resp, err := h.s.CreateEnrolmentToken(h.ctx, testSite, mustJSON(t, c.EnrolmentTokenRequest{
		TtlSec: 3600, Name: "web-1", Region: "eu-1", GridZone: "DE", Environments: []string{"production"},
	}))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(resp.Token, EnrolmentTokenPrefix) || len(resp.Token) < 40 || resp.FleetURL != "https://fleet:8443" ||
		resp.CaFingerprint != h.ca.Fingerprint() || resp.ExpiresAt != "2026-12-08T11:00:00.000Z" {
		t.Fatalf("token response %+v", resp)
	}
	for _, part := range []string{"NEXUS_FLEET_URL='https://fleet:8443'", "NEXUS_CA_FINGERPRINT='" + h.ca.Fingerprint() + "'",
		"NEXUS_ENROL_TOKEN='" + resp.Token + "'", "NEXUS_NODE_NAME='web-1'"} {
		if !strings.Contains(resp.InstallCommand, part) {
			t.Errorf("install command lacks %s: %s", part, resp.InstallCommand)
		}
	}
	var stored string
	if err := h.pool.QueryRow(h.ctx, `SELECT token_sha256 FROM fleet.enrolment_tokens`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == resp.Token || stored != sha256Hex(resp.Token) {
		t.Fatal("the token must be stored only as its SHA-256")
	}
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, resp.Token, "web-2"))
	wantReason(t, err, 403, "")
	node, err := h.s.Enrol(h.ctx, enrolRequest(t, resp.Token, "web-1"))
	if err != nil {
		t.Fatalf("enrol: %v", err)
	}
	if node.SiteID == nil || *node.SiteID != testSite || node.Region != "eu-1" || len(node.Environments) != 1 {
		t.Fatalf("enrolled %+v", node)
	}
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, resp.Token, "web-1"))
	wantReason(t, err, 401, "") // one time only

	expiring, err := h.s.CreateEnrolmentToken(h.ctx, testSite, mustJSON(t, c.EnrolmentTokenRequest{
		TtlSec: 60, Region: "eu-1", GridZone: "DE", Environments: []string{"staging"},
	}))
	if err != nil {
		t.Fatal(err)
	}
	h.clock.Advance(61 * time.Second)
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, expiring.Token, "web-3"))
	wantReason(t, err, 401, "") // expired
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, "nxe_"+strings.Repeat("A", 43), "web-3"))
	wantReason(t, err, 401, "")

	for name, req := range map[string]c.EnrolmentTokenRequest{
		"ttl too long":     {TtlSec: 86401, Region: "eu-1", GridZone: "DE", Environments: []string{"staging"}},
		"ttl too short":    {TtlSec: 59, Region: "eu-1", GridZone: "DE", Environments: []string{"staging"}},
		"no environment":   {TtlSec: 600, Region: "eu-1", GridZone: "DE"},
		"two environments": {TtlSec: 600, Region: "eu-1", GridZone: "DE", Environments: []string{"staging", "production"}},
		"bad name":         {TtlSec: 600, Name: "web 1", Region: "eu-1", GridZone: "DE", Environments: []string{"staging"}},
	} {
		if _, err := h.s.CreateEnrolmentToken(h.ctx, testSite, mustJSON(t, req)); apierr.As(err) == nil || apierr.As(err).Status != 400 {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestListNodesAndSandbox(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	tok, err := h.s.CreateEnrolmentToken(h.ctx, "site-2", mustJSON(t, c.EnrolmentTokenRequest{TtlSec: 600, Region: "in-1", GridZone: "IN-SO", Environments: []string{"production"}}))
	if err != nil {
		t.Fatal(err)
	}
	other, err := h.s.Enrol(h.ctx, enrolRequest(t, tok.Token, "site2-node"))
	if err != nil {
		t.Fatal(err)
	}
	site1, site2 := testSite, "site-2"
	if _, err := h.s.Heartbeat(h.ctx, a.NodeID, mustJSON(t, c.HeartbeatRequest{Status: "busy", Load1: 1.5, Running: 1, AgentVersion: "1.0.0",
		Time: "2026-12-08T10:00:00.000Z", Services: []c.NodeService{
			{SiteID: &site1, Service: "checkout", Version: "2.3", Active: true},
			{SiteID: &site2, Service: "payments", Version: "1.8", Active: true},
		}, Capabilities: c.NodeCapabilities{Managers: []string{"systemd"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"}})); err != nil {
		t.Fatal(err)
	}
	list, err := h.s.ListNodes(h.ctx, testSite)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 1 {
		t.Fatalf("site-1 sees %d nodes", len(list.Items))
	}
	n := list.Items[0]
	if n.NodeID != a.NodeID || n.Kind != "sandbox" || n.Status != c.NodeStatusOnline || n.Load1 != 1.5 || n.Running != 1 ||
		n.Power.MaxW != 120 || n.CostPerHour.Currency != "USD" || len(n.Services) != 1 || n.Services[0].Service != "checkout" ||
		n.LastHeartbeatAt == nil || n.AgentVersion != "1.0.0" {
		t.Fatalf("node %+v", n)
	}
	list2, err := h.s.ListNodes(h.ctx, "site-2")
	if err != nil {
		t.Fatal(err)
	}
	if len(list2.Items) != 2 {
		t.Fatalf("site-2 sees %d nodes", len(list2.Items))
	}
	for _, n := range list2.Items {
		if n.NodeID == other.NodeID && n.Status != c.NodeStatusOffline {
			t.Errorf("a node that never sent a heartbeat is offline, got %s", n.Status)
		}
	}
	if _, err := h.pool.Exec(h.ctx, `UPDATE fleet.nodes SET drain = true WHERE node_id = $1`, a.NodeID); err != nil {
		t.Fatal(err)
	}
	if hb := h.heartbeat(a.NodeID); !hb.Drain {
		t.Error("drain flag not returned")
	}
	if l, _ := h.s.ListNodes(h.ctx, testSite); l.Items[0].Status != c.NodeStatusDraining {
		t.Errorf("status %s", l.Items[0].Status)
	}

	body := mustJSON(t, c.SandboxRequest{Baseline: []c.BaselineEntry{{Service: "checkout", Version: "2.3", Environment: "production"}}, Services: []c.ServiceSpec{checkoutSpec(nil)}})
	sb, err := h.s.AttachSandbox(h.ctx, testSite, body)
	if err != nil || len(sb.Nodes) != 1 || sb.Nodes[0].NodeID != a.NodeID {
		t.Fatalf("attach: %v %+v", err, sb)
	}
	if _, err := h.s.AttachSandbox(h.ctx, testSite, body); err != nil {
		t.Fatalf("attach is safe to repeat: %v", err)
	}
	var baseline []byte
	if err := h.pool.QueryRow(h.ctx, `SELECT baseline FROM fleet.sites WHERE site_id = $1`, testSite).Scan(&baseline); err != nil {
		t.Fatal(err)
	}
	var entries []c.BaselineEntry
	if err := json.Unmarshal(baseline, &entries); err != nil || len(entries) != 1 {
		t.Fatalf("baseline %s", baseline)
	}
	if _, err := h.pool.Exec(h.ctx, `UPDATE fleet.sites SET deleting_since = now() WHERE site_id = $1`, testSite); err != nil {
		t.Fatal(err)
	}
	_, err = h.s.AttachSandbox(h.ctx, testSite, body)
	wantReason(t, err, 409, "site_deleting")
	if !apierr.As(err).Retryable {
		t.Error("site_deleting must be retryable")
	}
	_, err = h.s.CreateRun(h.ctx, h.runRequest(runSpec{runID: "run_X", nodes: []string{a.NodeID}}))
	wantReason(t, err, 409, "site_deleting")
}

func TestDeleteSite(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	tok, err := h.s.CreateEnrolmentToken(h.ctx, testSite, mustJSON(t, c.EnrolmentTokenRequest{TtlSec: 600, Region: "eu-1", GridZone: "DE", Environments: []string{"production"}}))
	if err != nil {
		t.Fatal(err)
	}
	own, err := h.s.Enrol(h.ctx, enrolRequest(t, tok.Token, "web-1"))
	if err != nil {
		t.Fatal(err)
	}
	h.heartbeat(own.NodeID)
	unused, err := h.s.CreateEnrolmentToken(h.ctx, testSite, mustJSON(t, c.EnrolmentTokenRequest{TtlSec: 600, Region: "eu-1", GridZone: "DE", Environments: []string{"production"}}))
	if err != nil {
		t.Fatal(err)
	}
	h.createRun(runSpec{runID: "run_1", nodes: []string{a.NodeID, own.NodeID}})
	h.dispatch("run_1", "dsp_1", 1, "s01")
	h.createRun(runSpec{runID: "run_other", site: "site-2", nodes: []string{a.NodeID}})
	queued := h.createRun(runSpec{runID: "run_2", nodes: []string{a.NodeID}})
	if queued.Status != c.RunStatusQueued {
		t.Fatalf("run_2 %s", queued.Status)
	}
	if err := h.s.DeleteSite(h.ctx, testSite); err != nil {
		t.Fatal(err)
	}
	if err := h.s.DeleteSite(h.ctx, testSite); err != nil {
		t.Fatalf("delete is idempotent: %v", err)
	}
	wantReason(t, h.s.AuthenticateNode(h.ctx, own.NodeID, certSerial(t, own.ClientCertPEM)), 401, "")
	if _, err := h.s.GetRun(h.ctx, "run_1"); apierr.As(err) == nil || apierr.As(err).Status != 404 {
		t.Errorf("runs must be deleted: %v", err)
	}
	if raw, _ := h.s.NextJob(h.ctx, a.NodeID, 0); raw != nil {
		t.Error("a deleted site's job was delivered")
	}
	_, err = h.s.Enrol(h.ctx, enrolRequest(t, unused.Token, "web-9"))
	wantReason(t, err, 401, "")
	if err := h.s.AuthenticateNode(h.ctx, a.NodeID, certSerial(t, a.ClientCertPEM)); err != nil {
		t.Errorf("sandbox nodes are shared and stay: %v", err)
	}
	if h.run("run_other").Status != c.RunStatusReady {
		t.Error("another site's run must be untouched")
	}
	list, _ := h.s.ListNodes(h.ctx, testSite)
	if len(list.Items) != 1 {
		t.Errorf("after delete the site sees %d nodes", len(list.Items))
	}
	if _, err := h.s.AttachSandbox(h.ctx, testSite, mustJSON(t, c.SandboxRequest{})); err != nil {
		t.Errorf("attach after delete: %v", err)
	}
}
