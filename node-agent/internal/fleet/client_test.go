package fleet_test

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/fleet"
)

type fake struct {
	mu    sync.Mutex
	paths []string
	next  func(w http.ResponseWriter)
	event func(w http.ResponseWriter)
}

func (f *fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.paths = append(f.paths, r.Method+" "+r.URL.RequestURI())
	f.mu.Unlock()
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/node/v1/jobs/next":
		f.next(w)
	case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/node/v1/jobs/") && strings.HasSuffix(r.URL.Path, "/events"):
		var b contracts.NodeEventBatch
		if json.NewDecoder(r.Body).Decode(&b) != nil || len(b.Events) == 0 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f.event(w)
	case r.Method == http.MethodPost && r.URL.Path == "/node/v1/heartbeat":
		_ = json.NewEncoder(w).Encode(contracts.HeartbeatResponse{Drain: true, ServerTime: "2026-12-08T12:00:00Z", CancelJobIDs: []string{"job_1"}})
	default:
		http.NotFound(w, r)
	}
}

func client(t *testing.T, f *fake, suffix string) *fleet.Client {
	t.Helper()
	srv := httptest.NewTLSServer(f)
	t.Cleanup(srv.Close)
	c, err := fleet.New(srv.URL+suffix, srv.Client().Transport.(*http.Transport).TLSClientConfig.Clone())
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestClient(t *testing.T) {
	f := &fake{
		next:  func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) },
		event: func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) },
	}
	c := client(t, f, "/node/v1/")
	ctx := context.Background()
	if _, ok, err := c.NextJob(ctx, 2*time.Second); err != nil || ok {
		t.Fatalf("204: ok=%v err=%v", ok, err)
	}
	f.next = func(w http.ResponseWriter) { _, _ = io.WriteString(w, `{"job":{},"sig":"x"}`) }
	raw, ok, err := c.NextJob(ctx, 2*time.Second)
	if err != nil || !ok || string(raw) != `{"job":{},"sig":"x"}` {
		t.Fatalf("200: %s %v %v", raw, ok, err)
	}
	f.next = func(w http.ResponseWriter) { _, _ = w.Write(make([]byte, fleet.MaxJobBytes+10)) }
	if _, _, err := c.NextJob(ctx, 2*time.Second); err == nil {
		t.Fatal("accepted a job over 1 MiB")
	}
	if err := c.PostEvents(ctx, "job_01", contracts.NodeEventBatch{Events: []contracts.NodeEvent{{Seq: 1, Type: "accepted", At: "2026-12-08T12:00:00Z"}}}); err != nil {
		t.Fatal(err)
	}
	f.event = func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"error":{"code":"conflict","message":"seq gap","retryable":false}}`)
	}
	err = c.PostEvents(ctx, "job_01", contracts.NodeEventBatch{Events: []contracts.NodeEvent{{Seq: 3, Type: "log", At: "2026-12-08T12:00:00Z"}}})
	var se *fleet.StatusError
	if !errors.As(err, &se) || se.Status != 409 || se.Code != "conflict" || !fleet.IsPermanent(err) {
		t.Fatalf("409: %v", err)
	}
	hb, err := c.Heartbeat(ctx, contracts.HeartbeatRequest{Status: "ready", Services: []contracts.NodeService{}})
	if err != nil || !hb.Drain || len(hb.CancelJobIDs) != 1 {
		t.Fatalf("heartbeat %+v %v", hb, err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	want := []string{"GET /node/v1/jobs/next?wait=2", "GET /node/v1/jobs/next?wait=2", "GET /node/v1/jobs/next?wait=2",
		"POST /node/v1/jobs/job_01/events", "POST /node/v1/jobs/job_01/events", "POST /node/v1/heartbeat"}
	if strings.Join(f.paths, "|") != strings.Join(want, "|") {
		t.Fatalf("paths %v", f.paths)
	}
}

func TestStatusErrors(t *testing.T) {
	for status, permanent := range map[int]bool{400: true, 401: true, 404: true, 408: false, 429: false, 500: false, 503: false} {
		if (&fleet.StatusError{Status: status}).Permanent() != permanent {
			t.Errorf("%d", status)
		}
	}
	for _, u := range []string{"http://fleet:8443", "fleet:8443", "https://"} {
		if _, err := fleet.New(u, &tls.Config{}); err == nil {
			t.Errorf("%s accepted", u)
		}
	}
}
