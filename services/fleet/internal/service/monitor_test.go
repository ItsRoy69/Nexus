package service

import (
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/clock"
)

// TestTimeout: no final event by notAfter + 30 s while the node heartbeats gives timed_out
// (uncertain, retryable = idempotent), and the node is told to stop the job.
func TestTimeout(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_T", nodes: []string{a.NodeID}})
	h.dispatch("run_T", "dsp_1", 1, "s01") // pull: timeoutSec 300, notAfter = +360 s
	job := h.nextJob(a.NodeID)
	h.report(a.NodeID, job.JobID, c.NodeEvent{Seq: 1, Type: "accepted", At: clock.Format(t0)})
	deadline := t0.Add(PickupWindow + 300*time.Second + TimeoutGrace)
	for h.clock.Now().Before(deadline) {
		h.clock.Advance(20 * time.Second)
		h.heartbeat(a.NodeID)
		if err := h.s.Tick(h.ctx); err != nil {
			t.Fatal(err)
		}
		if h.clock.Now().Before(deadline) && countType(h.events("run_T"), c.RunEventTypeStepResult) != 0 {
			t.Fatalf("timed out early at %s", clock.Format(h.clock.Now()))
		}
	}
	h.clock.Advance(time.Second)
	h.heartbeat(a.NodeID)
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	evs := h.events("run_T")
	res := lastEvent(evs, c.RunEventTypeStepResult)
	if res == nil || res.Result.Status != c.ToolStatusTimedOut || res.Result.Classification != c.ToolClassificationUncertain ||
		!res.Result.Retryable || res.Result.SideEffects.Applied != "unknown" || res.Result.Error.Code != c.StepErrorCodeTimeout {
		t.Fatalf("timeout result %+v", res)
	}
	if st := stepState(h.run("run_T"), "s01"); st.Status != c.StepStatusTimedOut {
		t.Errorf("step %s", st.Status)
	}
	if hb := h.heartbeat(a.NodeID); len(hb.CancelJobIDs) != 1 || hb.CancelJobIDs[0] != job.JobID {
		t.Errorf("cancelJobIds %v", hb.CancelJobIDs)
	}
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	if n := countType(h.events("run_T"), c.RunEventTypeStepResult); n != 1 {
		t.Errorf("%d results after another tick", n)
	}
	// The node's late final report is kept as a log line, not a second result; it then stops
	// being asked to cancel.
	h.report(a.NodeID, job.JobID, c.NodeEvent{Seq: 2, Type: "succeeded", At: clock.Format(h.clock.Now())})
	if n := countType(h.events("run_T"), c.RunEventTypeStepResult); n != 1 {
		t.Errorf("%d results after a late report", n)
	}
	if hb := h.heartbeat(a.NodeID); len(hb.CancelJobIDs) != 0 {
		t.Errorf("cancelJobIds after the node's final report: %v", hb.CancelJobIDs)
	}
	// A run_suite step is not idempotent: its timeout is not retryable.
	h.createRun(runSpec{runID: "run_T2", nodes: []string{a.NodeID}, env: "staging"})
	if _, err := h.pool.Exec(h.ctx, `UPDATE fleet.runs SET steps = jsonb_set(steps, '{0,idempotent}', 'false') WHERE run_id = 'run_T2'`); err != nil {
		t.Fatal(err)
	}
	h.dispatch("run_T2", "dsp_2", 1, "s01")
	h.clock.Advance(PickupWindow + 300*time.Second + TimeoutGrace + time.Second)
	h.heartbeat(a.NodeID)
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	res = lastEvent(h.events("run_T2"), c.RunEventTypeStepResult)
	if res == nil || res.Result.Status != c.ToolStatusTimedOut || res.Result.Retryable {
		t.Fatalf("non-idempotent timeout %+v", res)
	}
	if raw, _ := h.s.NextJob(h.ctx, a.NodeID, 0); raw != nil {
		t.Error("a timed-out job that was never picked up must be withdrawn")
	}
}

// TestNodeOffline: 30 s without a heartbeat with work outstanding gives node.offline, then an
// unknown (uncertain) result for every outstanding job of that node.
func TestNodeOffline(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	b := h.sandbox("eu-1-b")
	h.createRun(runSpec{runID: "run_O", nodes: []string{a.NodeID, b.NodeID}})
	h.dispatch("run_O", "dsp_1", 1, "s01", "s02")
	jobA := h.nextJob(a.NodeID)
	h.report(a.NodeID, jobA.JobID, c.NodeEvent{Seq: 1, Type: "started", At: clock.Format(t0)})
	h.clock.Advance(OfflineAfter)
	h.heartbeat(b.NodeID)
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	if n := countType(h.events("run_O"), c.RunEventTypeNodeOffline); n != 0 {
		t.Fatal("offline after exactly 30 s; the README says after 30 s")
	}
	h.clock.Advance(time.Second)
	h.heartbeat(b.NodeID)
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	evs := h.events("run_O")
	off := lastEvent(evs, c.RunEventTypeNodeOffline)
	if off == nil || off.NodeID != a.NodeID || countType(evs, c.RunEventTypeNodeOffline) != 1 {
		t.Fatalf("node.offline %+v", off)
	}
	res := lastEvent(evs, c.RunEventTypeStepResult)
	if res == nil || res.StepID != jobA.StepID || res.Result.Status != c.ToolStatusUnknown || res.Result.Classification != c.ToolClassificationUncertain ||
		res.Result.Retryable || res.Result.SideEffects.Applied != "unknown" || res.Result.Error.Code != c.StepErrorCodeNodeOffline {
		t.Fatalf("offline result %+v", res)
	}
	if indexOfType(evs, c.RunEventTypeNodeOffline) > indexOfType(evs, c.RunEventTypeStepResult) {
		t.Error("node.offline must come before the result")
	}
	list, err := h.s.ListNodes(h.ctx, testSite)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range list.Items {
		want := c.NodeStatusOnline
		if n.NodeID == a.NodeID {
			want = c.NodeStatusOffline
		}
		if n.Status != want {
			t.Errorf("%s status %s, want %s", n.Name, n.Status, want)
		}
	}
	otherStep := "s01"
	if jobA.StepID == "s01" {
		otherStep = "s02"
	}
	if st := stepState(h.run("run_O"), otherStep); st.Status != c.StepStatusDispatched {
		t.Errorf("the online node's job is untouched: %s", st.Status)
	}
	// Back online, the node is told to stop the job it was running.
	if hb := h.heartbeat(a.NodeID); len(hb.CancelJobIDs) != 1 || hb.CancelJobIDs[0] != jobA.JobID {
		t.Errorf("cancelJobIds %v", hb.CancelJobIDs)
	}
}

// TestOfflineWithdrawsUndeliveredJobs: a job nobody picked up is withdrawn when its node goes
// offline, so a returning node never runs it.
func TestOfflineWithdrawsUndeliveredJobs(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_W", nodes: []string{a.NodeID}})
	h.dispatch("run_W", "dsp_1", 1, "s01")
	h.clock.Advance(OfflineAfter + time.Second)
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	res := lastEvent(h.events("run_W"), c.RunEventTypeStepResult)
	if res == nil || res.Result.Status != c.ToolStatusUnknown || res.Result.Error.Details["delivered"] != false {
		t.Fatalf("result %+v", res)
	}
	h.heartbeat(a.NodeID)
	if raw, _ := h.s.NextJob(h.ctx, a.NodeID, 0); raw != nil {
		t.Error("a job withdrawn while its node was offline was delivered")
	}
}

func indexOfType(evs []c.RunEvent, typ c.RunEventType) int {
	for i, e := range evs {
		if e.Type == typ {
			return i
		}
	}
	return -1
}
