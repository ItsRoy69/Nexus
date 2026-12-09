package enrol_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/enrol"
	"nexus.local/node-agent/internal/fleet"
	"nexus.local/node-agent/internal/pin"
	"nexus.local/node-agent/internal/state"
	"nexus.local/node-agent/internal/testkit"
)

const token = "bootstrap-token-0123456789"

type fakeFleet struct {
	ca       testkit.CA
	signer   testkit.Signer
	calls    atomic.Int32
	wrongKey bool
	url      string
}

func (f *fakeFleet) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/node/v1/enrol" || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	f.calls.Add(1)
	var req contracts.EnrolRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad body", http.StatusBadRequest)
		return
	}
	if req.Token != token {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"code":"unauthorized","message":"token is not valid","retryable":false}}`))
		return
	}
	block, _ := pem.Decode([]byte(req.PublicKeyPEM))
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		http.Error(w, "bad key", http.StatusBadRequest)
		return
	}
	ek := pub.(*ecdsa.PublicKey)
	if f.wrongKey {
		other := testkit.NewCA(nil)
		ek = &other.Key.PublicKey
	}
	nodeID := "nod_01JZTESTNODE00000000000000"
	_ = json.NewEncoder(w).Encode(contracts.EnrolResponse{
		NodeID: nodeID, Region: "eu-1", GridZone: "DE", Environments: []string{"staging", "production"},
		ClientCertPEM: string(f.ca.ClientCertPEM(nil, ek, nodeID, 30*24*time.Hour)), CaCertPEM: string(f.ca.PEM),
		FleetSigningKeys: []contracts.SigningKey{{KeyID: f.signer.KeyID, PublicKey: f.signer.PublicB64()}}, NodeAPIURL: f.url,
	})
}

func startFleet(t *testing.T, ca testkit.CA, cert tls.Certificate, f *fakeFleet) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(f)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	f.url = srv.URL
	return srv
}

func options(t *testing.T, url, pinValue string) enrol.Options {
	return enrol.Options{FleetURL: url, Token: token, Name: "eu-1-a", Pin: pinValue, AgentVersion: "test",
		Capabilities: contracts.NodeCapabilities{Managers: []string{"supervised"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"},
		Paths:        state.Paths{Root: filepath.Join(t.TempDir(), "state")}}
}

func TestEnrolWithTheRightPin(t *testing.T) {
	ca := testkit.NewCA(t)
	f := &fakeFleet{ca: ca, signer: testkit.NewSigner(t, "k1")}
	srv := startFleet(t, ca, ca.ServerCert(t, true, "127.0.0.1"), f)
	o := options(t, srv.URL, pin.Fingerprint(ca.Cert))
	id, err := enrol.Enrol(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	if id.Record.NodeID != "nod_01JZTESTNODE00000000000000" || id.Record.Region != "eu-1" || id.Record.CAFingerprint != o.Pin {
		t.Fatalf("record %+v", id.Record)
	}
	for path, mode := range map[string]os.FileMode{o.Paths.Key(): 0o600, o.Paths.Enrolment(): 0o600, o.Paths.Cert(): 0o644, o.Paths.CA(): 0o644} {
		fi, err := os.Stat(path)
		if err != nil || fi.Mode().Perm() != mode {
			t.Errorf("%s: %v %v, want mode %o", filepath.Base(path), fi, err, mode)
		}
	}
	rec, _ := os.ReadFile(o.Paths.Enrolment())
	if strings.Contains(string(rec), token) {
		t.Fatal("the enrolment record holds the token")
	}
	keys, err := id.SigningKeys()
	if err != nil || len(keys) != 1 {
		t.Fatalf("signing keys %v %v", keys, err)
	}
	if !enrol.Enrolled(o.Paths) {
		t.Fatal("Enrolled = false")
	}
	if _, err := enrol.Load(o.Paths, time.Now); err != nil {
		t.Fatal(err)
	}
	// The stored identity talks mTLS to a server that requires the fleet CA's client certificates.
	pool := x509.NewCertPool()
	pool.AddCert(ca.Cert)
	var sawCN atomic.Value
	mtls := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawCN.Store(r.TLS.PeerCertificates[0].Subject.CommonName)
		_ = json.NewEncoder(w).Encode(contracts.HeartbeatResponse{ServerTime: time.Now().UTC().Format(time.RFC3339), CancelJobIDs: []string{}})
	}))
	mtls.TLS = &tls.Config{Certificates: []tls.Certificate{ca.ServerCert(t, true, "127.0.0.1")}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool}
	mtls.StartTLS()
	defer mtls.Close()
	id.Record.NodeAPIURL = mtls.URL
	cfg, err := id.TLSConfig()
	if err != nil {
		t.Fatal(err)
	}
	c, err := fleet.New(mtls.URL, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Heartbeat(context.Background(), contracts.HeartbeatRequest{Status: "ready"}); err != nil {
		t.Fatal(err)
	}
	if sawCN.Load() != "nod_01JZTESTNODE00000000000000" {
		t.Fatalf("client certificate CN %v", sawCN.Load())
	}
}

func TestEnrolRefusesTheWrongPin(t *testing.T) {
	ca, rogue := testkit.NewCA(t), testkit.NewCA(t)
	f := &fakeFleet{ca: ca, signer: testkit.NewSigner(t, "k1")}
	srv := startFleet(t, ca, ca.ServerCert(t, true, "127.0.0.1"), f)
	_, err := enrol.Enrol(context.Background(), options(t, srv.URL, pin.Fingerprint(rogue.Cert)))
	if err == nil {
		t.Fatal("enrolled against a CA that does not match the pin")
	}
	if f.calls.Load() != 0 {
		t.Fatal("the token reached a server whose CA does not match the pin")
	}
}

func TestEnrolRefusesALeafNotSignedByThePinnedCA(t *testing.T) {
	// The attacker sends the real CA certificate in its chain, but its own leaf.
	ca, rogue := testkit.NewCA(t), testkit.NewCA(t)
	cert := rogue.ServerCert(t, false, "127.0.0.1")
	cert.Certificate = append(cert.Certificate, ca.Cert.Raw)
	f := &fakeFleet{ca: ca, signer: testkit.NewSigner(t, "k1")}
	srv := startFleet(t, ca, cert, f)
	if _, err := enrol.Enrol(context.Background(), options(t, srv.URL, pin.Fingerprint(ca.Cert))); err == nil {
		t.Fatal("accepted a leaf the pinned CA did not sign")
	}
	if f.calls.Load() != 0 {
		t.Fatal("the token was sent")
	}
}

func TestEnrolWithoutTheCAInTheChain(t *testing.T) {
	ca := testkit.NewCA(t)
	f := &fakeFleet{ca: ca, signer: testkit.NewSigner(t, "k1")}
	srv := startFleet(t, ca, ca.ServerCert(t, false, "127.0.0.1"), f)
	o := options(t, srv.URL, pin.Fingerprint(ca.Cert))
	if _, err := enrol.Enrol(context.Background(), o); err == nil {
		t.Fatal("enrolled with no way to check the CA")
	}
	o.LocalCA = ca.Cert // a trusted local copy, as the fleet writes beside its fingerprint
	if _, err := enrol.Enrol(context.Background(), o); err != nil {
		t.Fatal(err)
	}
}

func TestEnrolErrors(t *testing.T) {
	ca := testkit.NewCA(t)
	f := &fakeFleet{ca: ca, signer: testkit.NewSigner(t, "k1")}
	srv := startFleet(t, ca, ca.ServerCert(t, true, "127.0.0.1"), f)
	o := options(t, srv.URL, pin.Fingerprint(ca.Cert))
	o.Token = "spent-token-0123456789"
	_, err := enrol.Enrol(context.Background(), o)
	var se *fleet.StatusError
	if !errors.As(err, &se) || se.Status != 401 || !fleet.IsPermanent(err) {
		t.Fatalf("bad token: %v", err)
	}
	o.Token = "short"
	if _, err := enrol.Enrol(context.Background(), o); err == nil {
		t.Fatal("a short token was sent")
	}
	o.Token, o.FleetURL = token, strings.Replace(srv.URL, "https://", "http://", 1)
	if _, err := enrol.Enrol(context.Background(), o); err == nil {
		t.Fatal("enrolled over plain HTTP")
	}
	f.wrongKey = true
	o.FleetURL = srv.URL
	if _, err := enrol.Enrol(context.Background(), o); err == nil || !strings.Contains(err.Error(), "not for this node's key") {
		t.Fatalf("certificate for another key: %v", err)
	}
}

func TestKeyFileMustBePrivate(t *testing.T) {
	p := filepath.Join(t.TempDir(), "node.key")
	if _, err := enrol.LoadOrCreateKey(p); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := enrol.LoadOrCreateKey(p); err == nil {
		t.Fatal("a world-readable key was used")
	}
}

func TestEnrolAgainWithANewKey(t *testing.T) {
	ca := testkit.NewCA(t)
	f := &fakeFleet{ca: ca, signer: testkit.NewSigner(t, "k1")}
	srv := startFleet(t, ca, ca.ServerCert(t, true, "127.0.0.1"), f)
	o := options(t, srv.URL, pin.Fingerprint(ca.Cert))
	first, err := enrol.Enrol(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	oldKey, _ := os.ReadFile(o.Paths.Key())
	if err := os.WriteFile(o.Paths.Revoked(), []byte("2026-12-08T12:00:00Z\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// A failed re-enrolment leaves the old key and certificate in place.
	o.NewKey, o.Token = true, "spent-token-0123456789"
	if _, err := enrol.Enrol(context.Background(), o); err == nil {
		t.Fatal("re-enrolled with a bad token")
	}
	if k, _ := os.ReadFile(o.Paths.Key()); !bytes.Equal(k, oldKey) {
		t.Fatal("a failed re-enrolment replaced the key")
	}

	o.Token = token
	second, err := enrol.Enrol(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	newKey, _ := os.ReadFile(o.Paths.Key())
	if bytes.Equal(newKey, oldKey) || second.Leaf.PublicKey.(*ecdsa.PublicKey).Equal(first.Leaf.PublicKey) {
		t.Fatal("re-enrolment kept the old key")
	}
	if fi, _ := os.Stat(o.Paths.Key()); fi.Mode().Perm() != 0o600 {
		t.Fatalf("new key mode %o", fi.Mode().Perm())
	}
	if _, err := os.Stat(o.Paths.Revoked()); !os.IsNotExist(err) {
		t.Fatal("the revoked mark survived a new enrolment")
	}
	if _, err := enrol.Load(o.Paths, time.Now); err != nil {
		t.Fatal(err)
	}
}
