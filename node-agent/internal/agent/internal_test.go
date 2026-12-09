package agent

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/fleet"
	"nexus.local/node-agent/internal/steps"
)

func TestLogBatcher(t *testing.T) {
	var mu sync.Mutex
	var events [][]string
	b := newLogBatcher(time.Hour, 120, func(l []string) { mu.Lock(); events = append(events, l); mu.Unlock() })
	for i := 0; i < 130; i++ {
		b.Add("line")
	}
	mu.Lock()
	if len(events) != 2 || len(events[0]) != 50 || len(events[1]) != 50 {
		t.Fatalf("full batches go at once: %d events", len(events))
	}
	mu.Unlock()
	b.Close()
	b.Add("after close")
	if len(events) != 3 || len(events[2]) != 21 || !strings.Contains(events[2][20], "cut after 120 lines") {
		t.Fatalf("tail %d events, last %q", len(events), events[len(events)-1])
	}

	events = nil
	b = newLogBatcher(10*time.Millisecond, 100, func(l []string) { mu.Lock(); events = append(events, l); mu.Unlock() })
	b.Add("a", "b")
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(events) != 1 || len(events[0]) != 2 {
		t.Fatalf("partial batch after the wait: %v", events)
	}
}

func TestTimedOut(t *testing.T) {
	cases := []struct {
		kind    contracts.StepKind
		code    contracts.StepErrorCode
		applied string
	}{
		{contracts.StepKindPull, contracts.StepErrorCodePullFailed, "unknown"},
		{contracts.StepKindStart, contracts.StepErrorCodeStartFailed, "unknown"},
		{contracts.StepKindHealthCheck, contracts.StepErrorCodeHealthCheckFailed, "no"},
		{contracts.StepKindBake, contracts.StepErrorCodeHealthCheckFailed, "no"},
		{contracts.StepKindSwitchTraffic, contracts.StepErrorCodeTrafficStateUnknown, "unknown"},
		{contracts.StepKindStop, contracts.StepErrorCodeStopFailed, "unknown"},
		{contracts.StepKindRunSuite, contracts.StepErrorCodeSuiteFailed, "no"},
	}
	for _, c := range cases {
		out := timedOut(contracts.Job{Kind: c.kind, TimeoutSec: 30}, steps.Outcome{SideEffects: contracts.NodeSideEffects{Applied: "no"}})
		if out.Type != "failed" || out.ErrorCode != c.code || out.SideEffects.Applied != c.applied || out.Message != "step ran past its 30s timeout" {
			t.Errorf("%s: %+v", c.kind, out)
		}
	}
}

func TestDroppedAndGone(t *testing.T) {
	for status, want := range map[int]bool{400: true, 409: true, 413: true, 422: true,
		404: false, 410: false, 401: false, 403: false, 408: false, 429: false, 500: false, 503: false} {
		if got := dropped(&fleet.StatusError{Status: status}); got != want {
			t.Errorf("%d: dropped=%v", status, got)
		}
		if got := jobGone(&fleet.StatusError{Status: status}); got != (status == 404 || status == 410) {
			t.Errorf("%d: jobGone=%v", status, got)
		}
	}
	if dropped(errors.New("connection reset")) || jobGone(errors.New("connection reset")) {
		t.Error("a transport error dropped events")
	}
}

func TestBackoff(t *testing.T) {
	d := time.Duration(0)
	for i := 0; i < 10; i++ {
		d = backoff(d, 30*time.Second)
		if d <= 0 || d > 30*time.Second {
			t.Fatalf("step %d: %s", i, d)
		}
	}
	if d < 24*time.Second {
		t.Fatalf("backoff did not reach its cap: %s", d)
	}
}
