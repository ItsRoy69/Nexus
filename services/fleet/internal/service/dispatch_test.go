package service

import (
	"crypto/ed25519"
	"reflect"
	"strings"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/clock"
)

func TestDispatchSignsVerifiableJobs(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	r := h.createRun(runSpec{runID: "run_D", nodes: []string{a.NodeID}, current: map[string]string{a.NodeID: "2.3"}})
	resp := h.dispatch("run_D", "dsp_1", 1, "s01")
	if len(resp.Dispatches) != 1 || resp.Dispatches[0].StepID != "s01" || resp.Dispatches[0].NodeID != a.NodeID || resp.Dispatches[0].Attempt != 1 {
		t.Fatalf("dispatch response %+v", resp)
	}
	if got := h.run("run_D"); got.Status != c.RunStatusActive || stepState(got, "s01").Status != c.StepStatusDispatched {
		t.Fatalf("after dispatch: %s %s", got.Status, stepState(got, "s01").Status)
	}
	raw, err := h.s.NextJob(h.ctx, a.NodeID, 0)
	if err != nil || raw == nil {
		t.Fatalf("next job: %v", err)
	}
	job, err := c.VerifySignedJobJSON(raw, h.keys)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	step := r.Steps[0]
	if job.JobID != resp.Dispatches[0].JobID || job.ExecutionID != resp.Dispatches[0].ExecutionID || job.NodeID != a.NodeID ||
		job.StepID != "s01" || job.Kind != step.Kind || job.PlanHash != r.PlanHash || job.KeyID != "fleet-test-1" ||
		job.SiteID != testSite || job.RunID != "run_D" || job.Attempt != 1 || !reflect.DeepEqual(job.Params, step.Params) {
		t.Fatalf("job %+v", job)
	}
	if job.IssuedAt != clock.Format(t0) || job.NotBefore != clock.Format(t0) ||
		job.NotAfter != clock.Format(t0.Add(PickupWindow+300*time.Second)) || job.TimeoutSec != 300 {
		t.Errorf("job timing %s %s %s %d", job.IssuedAt, job.NotBefore, job.NotAfter, job.TimeoutSec)
	}
	// Tampering with any field, or signing with another key, fails verification.
	tampered := strings.Replace(string(raw), `"attempt":1`, `"attempt":2`, 1)
	if _, err := c.VerifySignedJobJSON([]byte(tampered), h.keys); err == nil {
		t.Error("a tampered job verified")
	}
	tampered = strings.Replace(string(raw), a.NodeID, "nod_someone_else", 1)
	if _, err := c.VerifySignedJobJSON([]byte(tampered), h.keys); err == nil {
		t.Error("a job moved to another node verified")
	}
	if _, err := c.VerifySignedJobJSON(raw, map[string]ed25519.PublicKey{}); err == nil {
		t.Error("a job verified without the fleet key")
	}
	if again, _ := h.s.NextJob(h.ctx, a.NodeID, 0); again != nil {
		t.Error("a delivered job must never be delivered again")
	}
	var stored string
	if err := h.pool.QueryRow(h.ctx, `SELECT signed_job FROM fleet.jobs WHERE job_id = $1`, job.JobID).Scan(&stored); err != nil || stored != string(raw) {
		t.Errorf("stored job differs from the delivered one: %v", err)
	}
	if got := eventTypes(h.events("run_D")); !reflect.DeepEqual(got, []string{"run.ready", "step.dispatched"}) {
		t.Errorf("events %v", got)
	}
}

func TestDispatchIdempotencyAndAttempts(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_I", nodes: []string{a.NodeID}})
	first := h.dispatch("run_I", "dsp_1", 1, "s01")
	again := h.dispatch("run_I", "dsp_1", 1, "s01")
	if !reflect.DeepEqual(first, again) {
		t.Fatalf("a repeated dispatchId must return the first answer: %+v vs %+v", first, again)
	}
	var jobs int
	if err := h.pool.QueryRow(h.ctx, `SELECT count(*) FROM fleet.jobs`).Scan(&jobs); err != nil || jobs != 1 {
		t.Fatalf("jobs = %d", jobs)
	}
	_, err := h.s.Dispatch(h.ctx, "run_I", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_1", StepIDs: []string{"s01"}, Attempt: 2}))
	wantReason(t, err, 409, "dispatch_id_reused")
	cases := []struct {
		name   string
		req    c.DispatchRequest
		reason string
	}{
		{"running step", c.DispatchRequest{DispatchID: "dsp_2", StepIDs: []string{"s01"}, Attempt: 2}, "step_in_flight"},
		{"unknown step", c.DispatchRequest{DispatchID: "dsp_3", StepIDs: []string{"s99"}, Attempt: 1}, "unknown_step"},
		{"waits on s01", c.DispatchRequest{DispatchID: "dsp_4", StepIDs: []string{"s02"}, Attempt: 1}, "dependencies_not_done"},
	}
	for _, tc := range cases {
		_, err := h.s.Dispatch(h.ctx, "run_I", mustJSON(t, tc.req))
		wantReason(t, err, 409, tc.reason)
	}
	// Attempt 1 fails (transient), attempt 2 must be next; attempt 1 again or 3 are refused.
	job := h.nextJob(a.NodeID)
	h.report(a.NodeID, job.JobID, c.NodeEvent{Seq: 1, Type: "accepted", At: clock.Format(t0)},
		c.NodeEvent{Seq: 2, Type: "failed", At: clock.Format(t0), ErrorCode: "PULL_FAILED", Message: "connection reset"})
	res := lastEvent(h.events("run_I"), c.RunEventTypeStepResult).Result
	if res.Status != c.ToolStatusFailed || res.Classification != c.ToolClassificationTransientFailure || !res.Retryable || res.Correlation.Attempt != 1 {
		t.Fatalf("result %+v", res)
	}
	for _, attempt := range []int64{1, 3} {
		_, err := h.s.Dispatch(h.ctx, "run_I", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_a" + string(rune('0'+attempt)), StepIDs: []string{"s01"}, Attempt: attempt}))
		wantReason(t, err, 409, "wrong_attempt")
	}
	second := h.dispatch("run_I", "dsp_5", 2, "s01")
	if second.Dispatches[0].Attempt != 2 || second.Dispatches[0].ExecutionID == first.Dispatches[0].ExecutionID {
		t.Fatalf("second attempt %+v", second)
	}
	h.succeed(a.NodeID)
	_, err = h.s.Dispatch(h.ctx, "run_I", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_6", StepIDs: []string{"s01"}, Attempt: 3}))
	wantReason(t, err, 409, "step_succeeded")
	h.dispatch("run_I", "dsp_7", 1, "s02")
	if got := h.run("run_I"); stepState(got, "s01").Attempts != 2 || stepState(got, "s01").Status != c.StepStatusSucceeded {
		t.Fatalf("s01 state %+v", stepState(got, "s01"))
	}
}

func TestDispatchNeedsAdmittedRun(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_1", nodes: []string{a.NodeID}})
	h.createRun(runSpec{runID: "run_2", nodes: []string{a.NodeID}})
	_, err := h.s.Dispatch(h.ctx, "run_2", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_q", StepIDs: []string{"s01"}, Attempt: 1}))
	wantReason(t, err, 409, "run_not_dispatchable")
	_, err = h.s.Dispatch(h.ctx, "run_missing", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_m", StepIDs: []string{"s01"}, Attempt: 1}))
	wantReason(t, err, 404, "")
	if _, err := h.pool.Exec(h.ctx, `UPDATE fleet.nodes SET revoked_at = now()`); err != nil {
		t.Fatal(err)
	}
	_, err = h.s.Dispatch(h.ctx, "run_1", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_r", StepIDs: []string{"s01"}, Attempt: 1}))
	wantReason(t, err, 409, "node_not_available")
}

func TestNodeEventsBecomeResults(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	b := h.sandbox("eu-1-b")
	h.createRun(runSpec{runID: "run_E", nodes: []string{a.NodeID}})
	h.dispatch("run_E", "dsp_1", 1, "s01")
	job := h.nextJob(a.NodeID)
	err := h.s.NodeEvents(h.ctx, b.NodeID, job.JobID, mustJSON(t, c.NodeEventBatch{Events: []c.NodeEvent{{Seq: 1, Type: "accepted", At: clock.Format(t0)}}}))
	wantReason(t, err, 404, "")
	cpu, wall := int64(250), int64(1500)
	h.clock.Advance(2 * time.Second)
	batch := []c.NodeEvent{
		{Seq: 1, Type: "accepted", At: "2026-12-08T10:00:01.000Z"},
		{Seq: 2, Type: "started", At: "2026-12-08T10:00:01.000Z"},
		{Seq: 3, Type: "log", At: "2026-12-08T10:00:01.500Z", Lines: []string{"fetching", "token=abcdefghijklmnop"}},
		{Seq: 4, Type: "succeeded", At: "2026-12-08T10:00:02.000Z", CPUMs: &cpu, WallMs: &wall,
			Output: map[string]any{"cached": false, "bytes": 1024, "digest": "sha256:abc", "note": "password=hunter2hunter2"}},
	}
	h.report(a.NodeID, job.JobID, batch[3], batch[0], batch[2], batch[1]) // out of order: sorted by seq
	h.report(a.NodeID, job.JobID, batch...)                               // a resend is dropped
	evs := h.events("run_E")
	if got := eventTypes(evs); !reflect.DeepEqual(got, []string{"run.ready", "step.dispatched", "step.started", "step.log", "step.result"}) {
		t.Fatalf("events %v", got)
	}
	logEv := lastEvent(evs, c.RunEventTypeStepLog)
	if len(logEv.Lines) != 2 || strings.Contains(logEv.Lines[1], "abcdefghijklmnop") {
		t.Errorf("log lines must be redacted: %v", logEv.Lines)
	}
	res := lastEvent(evs, c.RunEventTypeStepResult).Result
	if res.Status != c.ToolStatusSucceeded || res.Classification != c.ToolClassificationSuccess || res.Error != nil ||
		res.Metrics.CPUMs != 250 || res.Metrics.WallMs != 1500 || res.SideEffects.Applied != "yes" ||
		res.StartedAt == nil || *res.StartedAt != "2026-12-08T10:00:01.000Z" || res.FinishedAt != "2026-12-08T10:00:02.000Z" {
		t.Fatalf("result %+v", res)
	}
	if s, _ := res.Output["note"].(string); strings.Contains(s, "hunter2") {
		t.Errorf("output not redacted: %q", s)
	}
	var stored []byte
	if err := h.pool.QueryRow(h.ctx, `SELECT body FROM fleet.job_events WHERE job_id = $1 AND seq = 4`, job.JobID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stored), "hunter2") {
		t.Error("job_events stores an unredacted secret")
	}
	r := h.run("run_E")
	if st := stepState(r, "s01"); st.Status != c.StepStatusSucceeded || st.Attempts != 1 || st.FinishedAt == nil {
		t.Errorf("step state %+v", st)
	}
	if r.CPUMs != 250 {
		t.Errorf("run cpuMs %d", r.CPUMs)
	}
	// A second terminal report (another seq) is a late report, never a second result.
	h.report(a.NodeID, job.JobID, c.NodeEvent{Seq: 5, Type: "failed", At: clock.Format(t0), ErrorCode: "INTERNAL"})
	evs = h.events("run_E")
	if n := countType(evs, c.RunEventTypeStepResult); n != 1 {
		t.Fatalf("%d step.result events", n)
	}
	if l := lastEvent(evs, c.RunEventTypeStepLog); !strings.Contains(l.Lines[0], "Late report") {
		t.Errorf("late report line %v", l.Lines)
	}
	if err := h.s.NodeEvents(h.ctx, a.NodeID, job.JobID, []byte(`{"events":[{"seq":0,"type":"log","at":"x"}]}`)); err == nil {
		t.Error("seq 0 accepted")
	}
	if err := h.s.NodeEvents(h.ctx, a.NodeID, job.JobID, []byte(`{"events":[{"seq":6,"type":"exploded","at":"x"}]}`)); err == nil {
		t.Error("unknown event type accepted")
	}
	if err := h.s.NodeEvents(h.ctx, a.NodeID, job.JobID, []byte(`{"events":[{"seq":6,"type":"log","at":"x","extra":1}]}`)); err == nil {
		t.Error("unknown field accepted")
	}
}

func TestRejectedJob(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_R", nodes: []string{a.NodeID}})
	h.dispatch("run_R", "dsp_1", 1, "s01")
	job := h.nextJob(a.NodeID)
	h.report(a.NodeID, job.JobID, c.NodeEvent{Seq: 1, Type: "rejected", At: clock.Format(t0), ErrorCode: "NOT_ALLOWED", Message: "kind pull not in allow.yaml"})
	res := lastEvent(h.events("run_R"), c.RunEventTypeStepResult).Result
	if res.Status != c.ToolStatusRejected || res.Classification != c.ToolClassificationPolicyViolation || res.Retryable ||
		res.Error.Code != c.StepErrorCodeNotAllowed || res.SideEffects.Applied != "no" {
		t.Fatalf("result %+v", res)
	}
	if st := stepState(h.run("run_R"), "s01"); st.Status != c.StepStatusRejected {
		t.Errorf("step %s", st.Status)
	}
}

func countType(evs []c.RunEvent, typ c.RunEventType) int {
	n := 0
	for _, e := range evs {
		if e.Type == typ {
			n++
		}
	}
	return n
}
