package nodeapi

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/apierr"
	"nexus.local/fleet/internal/pki"
)

type fake struct {
	mu       sync.Mutex
	job      []byte
	wait     time.Duration
	authErr  error
	nodeSeen string
	events   int
}

func (f *fake) Enrol(context.Context, []byte) (c.EnrolResponse, error) {
	return c.EnrolResponse{NodeID: "nod_new"}, nil
}
func (f *fake) AuthenticateNode(_ context.Context, nodeID, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nodeSeen = nodeID
	return f.authErr
}
func (f *fake) NextJob(_ context.Context, _ string, wait time.Duration) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.wait = wait
	return f.job, nil
}
func (f *fake) NodeEvents(context.Context, string, string, []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events++
	return nil
}
func (f *fake) Heartbeat(context.Context, string, []byte) (c.HeartbeatResponse, error) {
	return c.HeartbeatResponse{ServerTime: "2026-12-08T10:00:00.000Z", CancelJobIDs: []string{}}, nil
}

type env struct {
	base   string
	ca     *pki.CA
	fake   *fake
	client func(certs ...tls.Certificate) *http.Client
}

func start(t *testing.T, limits Limits) *env {
	t.Helper()
	ca, _, err := pki.Generate(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	certs, err := ca.NewServerCerts([]string{"localhost"}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", ca.ServerTLSConfig(certs))
	if err != nil {
		t.Fatal(err)
	}
	f := &fake{}
	srv := &http.Server{Handler: New(f, slog.New(slog.NewTextHandler(io.Discard, nil)), limits), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	roots := x509.NewCertPool()
	roots.AddCert(ca.Cert)
	return &env{
		base: "https://localhost:" + port, ca: ca, fake: f,
		client: func(certs ...tls.Certificate) *http.Client {
			return &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, Certificates: certs, MinVersion: tls.VersionTLS13}}}
		},
	}
}

func nodeCert(t *testing.T, ca *pki.CA, nodeID string) tls.Certificate {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	iss, err := ca.IssueClientCert(&key.PublicKey, nodeID, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalECPrivateKey(key)
	pair, err := tls.X509KeyPair(iss.CertPEM, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}))
	if err != nil {
		t.Fatal(err)
	}
	return pair
}

func call(t *testing.T, cl *http.Client, method, url, body string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(method, url, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := cl.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestEnrolNeedsOnlyServerTLS(t *testing.T) {
	e := start(t, Limits{})
	if code, body := call(t, e.client(), "POST", e.base+"/node/v1/enrol", "{}"); code != 200 || !strings.Contains(body, "nod_new") {
		t.Fatalf("enrol: %d %s", code, body)
	}
}

func TestEnrolRateLimit(t *testing.T) {
	e := start(t, Limits{EnrolPerMinute: 3})
	for i := 0; i < 3; i++ {
		if code, _ := call(t, e.client(), "POST", e.base+"/node/v1/enrol", "{}"); code != 200 {
			t.Fatalf("attempt %d: %d", i+1, code)
		}
	}
	if code, body := call(t, e.client(), "POST", e.base+"/node/v1/enrol", "{}"); code != 429 || !strings.Contains(body, "RATE_LIMITED") {
		t.Fatalf("4th attempt: %d %s", code, body)
	}
}

func TestEnrolRefusesPlainHTTP(t *testing.T) {
	h := New(&fake{}, slog.New(slog.NewTextHandler(io.Discard, nil)), Limits{})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/node/v1/enrol", strings.NewReader("{}")))
	if w.Code != 403 {
		t.Fatalf("plain HTTP enrolment: %d", w.Code)
	}
}

func TestMutualTLSRoutes(t *testing.T) {
	e := start(t, Limits{})
	routes := []struct{ method, path, body string }{
		{"GET", "/node/v1/jobs/next?wait=0", ""},
		{"POST", "/node/v1/jobs/job_1/events", `{"events":[]}`},
		{"POST", "/node/v1/heartbeat", "{}"},
	}
	for _, r := range routes {
		if code, body := call(t, e.client(), r.method, e.base+r.path, r.body); code != 401 || !strings.Contains(body, "UNAUTHENTICATED") {
			t.Errorf("%s %s without a certificate: %d %s", r.method, r.path, code, body)
		}
	}
	good := e.client(nodeCert(t, e.ca, "nod_a"))
	if code, _ := call(t, good, "GET", e.base+"/node/v1/jobs/next?wait=0", ""); code != 204 || e.fake.nodeSeen != "nod_a" || e.fake.wait != 0 {
		t.Errorf("no job: %d node %q wait %v", code, e.fake.nodeSeen, e.fake.wait)
	}
	e.fake.job = []byte(`{"job":{},"sig":"x"}`)
	if code, body := call(t, good, "GET", e.base+"/node/v1/jobs/next", ""); code != 200 || body != `{"job":{},"sig":"x"}` || e.fake.wait != 25*time.Second {
		t.Errorf("job: %d %s wait %v", code, body, e.fake.wait)
	}
	for _, bad := range []string{"26", "-1", "abc"} {
		if code, _ := call(t, good, "GET", e.base+"/node/v1/jobs/next?wait="+bad, ""); code != 400 {
			t.Errorf("wait=%s: %d", bad, code)
		}
	}
	if code, _ := call(t, good, "POST", e.base+"/node/v1/jobs/job_1/events", `{"events":[]}`); code != 204 || e.fake.events != 1 {
		t.Errorf("events: %d", code)
	}
	if code, body := call(t, good, "POST", e.base+"/node/v1/heartbeat", "{}"); code != 200 || !strings.Contains(body, "serverTime") {
		t.Errorf("heartbeat: %d %s", code, body)
	}
	e.fake.authErr = apierr.Unauthenticated("the node certificate is revoked, replaced or expired")
	if code, _ := call(t, good, "POST", e.base+"/node/v1/heartbeat", "{}"); code != 401 {
		t.Errorf("revoked node: %d", code)
	}

	stranger, _, _ := pki.Generate(time.Now())
	req, _ := http.NewRequest("GET", e.base+"/node/v1/jobs/next?wait=0", nil)
	if resp, err := e.client(nodeCert(t, stranger, "nod_a")).Do(req); err == nil {
		resp.Body.Close()
		t.Error("a certificate from another CA must fail the handshake")
	}
}

func TestLimiter(t *testing.T) {
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	l := newLimiter(2, 2)
	if !l.allow("a", now) || !l.allow("a", now) || l.allow("a", now) {
		t.Error("per-minute limit")
	}
	if !l.allow("a", now.Add(time.Minute)) {
		t.Error("a new minute starts a new window")
	}
	if !l.allow("b", now.Add(time.Minute)) || l.allow("c", now.Add(time.Minute)) {
		t.Error("a full table refuses new addresses (fail closed)")
	}
	if !l.allow("c", now.Add(3*time.Minute)) {
		t.Error("expired windows are evicted")
	}
}
