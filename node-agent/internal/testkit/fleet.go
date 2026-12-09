package testkit

import (
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"nexus.local/contracts"
)

// FakeFleet is a C9 node API built from the contract, for tests: POST /node/v1/enrol with a
// one-time token over TLS, then mTLS (a client certificate whose common name is the nodeId) for
// jobs, events and heartbeats. GET /node/v1/healthz answers without a client certificate.
type FakeFleet struct {
	CA     CA
	Signer Signer
	Token  string
	NodeID string
	URL    string // the node API URL enrolment returns

	mu      sync.Mutex
	enrols  int
	names   []string
	jobs    [][]byte
	events  map[string][]contracts.NodeEvent
	beats   []contracts.HeartbeatRequest
	noCerts int
}

// NewFakeFleet makes a fleet with a fresh CA and signing key. t may be nil outside tests.
func NewFakeFleet(t testing.TB, nodeID, token string) *FakeFleet {
	return &FakeFleet{CA: NewCA(t), Signer: NewSigner(t, "fleet-test"), Token: token, NodeID: nodeID, events: map[string][]contracts.NodeEvent{}}
}

// ServerTLS is the server side: TLS 1.3 only (like the fleet), a certificate for names signed by
// the CA (which is sent in the chain), and client certificates checked when given.
func (f *FakeFleet) ServerTLS(t testing.TB, names ...string) *tls.Config {
	pool := x509.NewCertPool()
	pool.AddCert(f.CA.Cert)
	return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{f.CA.ServerCert(t, true, names...)},
		ClientAuth: tls.VerifyClientCertIfGiven, ClientCAs: pool}
}

func fail(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": msg, "retryable": false}})
}

func (f *FakeFleet) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/node/v1/healthz" && r.Method == http.MethodGet:
		_, _ = w.Write([]byte("ok\n"))
		return
	case r.URL.Path == "/node/v1/enrol" && r.Method == http.MethodPost:
		f.enrol(w, r)
		return
	}
	if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 || r.TLS.PeerCertificates[0].Subject.CommonName != f.NodeID {
		f.mu.Lock()
		f.noCerts++
		f.mu.Unlock()
		fail(w, http.StatusUnauthorized, "unauthorized", "client certificate required")
		return
	}
	switch {
	case r.URL.Path == "/node/v1/jobs/next" && r.Method == http.MethodGet:
		deadline := time.Now().Add(300 * time.Millisecond)
		for time.Now().Before(deadline) {
			f.mu.Lock()
			if len(f.jobs) > 0 {
				raw := f.jobs[0]
				f.jobs = f.jobs[1:]
				f.mu.Unlock()
				_, _ = w.Write(raw)
				return
			}
			f.mu.Unlock()
			time.Sleep(10 * time.Millisecond)
		}
		w.WriteHeader(http.StatusNoContent)
	case strings.HasPrefix(r.URL.Path, "/node/v1/jobs/") && strings.HasSuffix(r.URL.Path, "/events") && r.Method == http.MethodPost:
		id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/node/v1/jobs/"), "/events")
		var b contracts.NodeEventBatch
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			fail(w, http.StatusBadRequest, "invalid", "bad batch")
			return
		}
		f.mu.Lock()
		for _, ev := range b.Events {
			if ev.Seq == int64(len(f.events[id]))+1 {
				f.events[id] = append(f.events[id], ev)
			}
		}
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/node/v1/heartbeat" && r.Method == http.MethodPost:
		var hb contracts.HeartbeatRequest
		if err := json.NewDecoder(r.Body).Decode(&hb); err != nil {
			fail(w, http.StatusBadRequest, "invalid", "bad heartbeat")
			return
		}
		f.mu.Lock()
		f.beats = append(f.beats, hb)
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(contracts.HeartbeatResponse{ServerTime: time.Now().UTC().Format(time.RFC3339Nano), CancelJobIDs: []string{}})
	default:
		http.NotFound(w, r)
	}
}

func (f *FakeFleet) enrol(w http.ResponseWriter, r *http.Request) {
	var req contracts.EnrolRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Token != f.Token {
		fail(w, http.StatusUnauthorized, "unauthorized", "enrolment token is not valid")
		return
	}
	block, _ := pem.Decode([]byte(req.PublicKeyPEM))
	if block == nil {
		fail(w, http.StatusBadRequest, "invalid", "bad public key")
		return
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	ek, ok := pub.(*ecdsa.PublicKey)
	if err != nil || !ok {
		fail(w, http.StatusBadRequest, "invalid", "bad public key")
		return
	}
	f.mu.Lock()
	f.enrols++
	f.names = append(f.names, req.Name)
	f.mu.Unlock()
	_ = json.NewEncoder(w).Encode(contracts.EnrolResponse{
		NodeID: f.NodeID, Region: "eu-1", GridZone: "DE", Environments: []string{"staging", "production"},
		ClientCertPEM: string(f.CA.ClientCertPEM(nil, ek, f.NodeID, 30*24*time.Hour)), CaCertPEM: string(f.CA.PEM),
		FleetSigningKeys: []contracts.SigningKey{{KeyID: f.Signer.KeyID, PublicKey: f.Signer.PublicB64()}}, NodeAPIURL: f.URL,
	})
}

// Send queues a signed job for the node.
func (f *FakeFleet) Send(t testing.TB, j contracts.Job) {
	raw := f.Signer.Sign(t, j)
	f.mu.Lock()
	f.jobs = append(f.jobs, raw)
	f.mu.Unlock()
}

// Events is the job's stream so far, in order.
func (f *FakeFleet) Events(jobID string) []contracts.NodeEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.events[jobID])
}

// Enrolments returns how many enrolments succeeded and the names they gave.
func (f *FakeFleet) Enrolments() (int, []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.enrols, slices.Clone(f.names)
}

// Beats is every heartbeat received.
func (f *FakeFleet) Beats() []contracts.HeartbeatRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.beats)
}

// Unauthenticated counts calls that came without the node's client certificate.
func (f *FakeFleet) Unauthenticated() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.noCerts
}
