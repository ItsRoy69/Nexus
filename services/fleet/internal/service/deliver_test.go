package service

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/webhook"
)

type received struct {
	seq      int64
	ts       string
	verified bool
}

type cloud struct {
	mu    sync.Mutex
	fails int // answer 503 to this many requests first
	got   []received
	srv   *httptest.Server
}

func newCloud(t *testing.T, fails int) *cloud {
	cl := &cloud{fails: fails}
	cl.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		ts := r.Header.Get("X-Nexus-Timestamp")
		var ev c.RunEvent
		_ = json.Unmarshal(body, &ev)
		cl.mu.Lock()
		defer cl.mu.Unlock()
		cl.got = append(cl.got, received{seq: ev.Seq, ts: ts,
			verified: r.Header.Get("X-Nexus-Signature") == webhook.Signature([]byte(testSecret), ts, body)})
		if cl.fails > 0 {
			cl.fails--
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(cl.srv.Close)
	return cl
}

func (cl *cloud) seqs() []int64 {
	cl.mu.Lock()
	defer cl.mu.Unlock()
	out := []int64{}
	for _, g := range cl.got {
		out = append(out, g.seq)
	}
	return out
}

func (h *harness) deliver() int {
	h.t.Helper()
	n, err := h.s.DeliverOnce(h.ctx)
	if err != nil {
		h.t.Fatalf("deliver: %v", err)
	}
	return n
}

func TestDeliveryRetriesInOrder(t *testing.T) {
	h := newHarness(t)
	cl := newCloud(t, 2)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_W", nodes: []string{a.NodeID}, callback: cl.srv.URL + "/fleet/v1/events"})
	h.dispatch("run_W", "dsp_1", 1, "s01") // seq 2
	if n := h.deliver(); n != 1 {
		t.Fatalf("attempted %d events; only the head of each run may be in flight", n)
	}
	if n := h.deliver(); n != 0 {
		t.Fatalf("retried before the backoff: %d", n)
	}
	h.clock.Advance(time.Second)
	h.deliver() // second failure; next try after 2 s
	h.clock.Advance(time.Second)
	if n := h.deliver(); n != 0 {
		t.Fatalf("retried after 1 s; the second backoff is 2 s")
	}
	h.clock.Advance(time.Second)
	h.deliver() // seq 1 delivered
	h.deliver() // seq 2 delivered
	if got := cl.seqs(); len(got) != 4 || got[0] != 1 || got[1] != 1 || got[2] != 1 || got[3] != 2 {
		t.Fatalf("delivery order %v", got)
	}
	cl.mu.Lock()
	for _, g := range cl.got {
		if !g.verified {
			t.Error("signature does not verify")
		}
	}
	wantTS := strconv.FormatInt(t0.Add(3*time.Second).Unix(), 10)
	if cl.got[2].ts != wantTS {
		t.Errorf("timestamp %s, want %s (Unix seconds at send time)", cl.got[2].ts, wantTS)
	}
	cl.mu.Unlock()
	var attempts int
	var delivered *time.Time
	if err := h.pool.QueryRow(h.ctx, `SELECT attempts, delivered_at FROM fleet.run_events WHERE run_id = 'run_W' AND seq = 1`).Scan(&attempts, &delivered); err != nil {
		t.Fatal(err)
	}
	if attempts != 3 || delivered == nil {
		t.Errorf("seq 1: attempts %d delivered %v", attempts, delivered)
	}
	if n := h.deliver(); n != 0 {
		t.Errorf("delivered events are sent again: %d", n)
	}
}

func TestDeliveryGivesUpAfterAnHour(t *testing.T) {
	h := newHarness(t)
	cl := newCloud(t, 1<<30)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_G", nodes: []string{a.NodeID}, callback: cl.srv.URL})
	h.dispatch("run_G", "dsp_1", 1, "s01")
	for i := 0; i < 200 && h.clock.Now().Before(t0.Add(time.Hour+2*time.Minute)); i++ {
		h.deliver()
		h.clock.Advance(time.Minute)
	}
	var givenUp *time.Time
	var lastErr *string
	if err := h.pool.QueryRow(h.ctx, `SELECT given_up_at, last_error FROM fleet.run_events WHERE run_id = 'run_G' AND seq = 1`).Scan(&givenUp, &lastErr); err != nil {
		t.Fatal(err)
	}
	if givenUp == nil || lastErr == nil {
		t.Fatalf("seq 1 not given up after an hour: %v", givenUp)
	}
	if givenUp.Sub(t0) < time.Hour {
		t.Errorf("gave up after %v", givenUp.Sub(t0))
	}
	seqs := cl.seqs()
	if seqs[len(seqs)-1] != 2 {
		t.Errorf("after giving up on seq 1 the next event is tried: %v", seqs[len(seqs)-5:])
	}
}
