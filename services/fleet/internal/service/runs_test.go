package service

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/store"
)

func TestMigrationsAreIdempotent(t *testing.T) {
	h := newHarness(t)
	for i := 0; i < 2; i++ {
		applied, err := store.Migrate(h.ctx, h.pool)
		if err != nil || len(applied) != 0 {
			t.Fatalf("re-running migrations applied %v: %v", applied, err)
		}
	}
	var n int
	if err := h.pool.QueryRow(h.ctx, `SELECT count(*) FROM fleet.schema_migrations`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("schema_migrations rows = %d, %v", n, err)
	}
}

func TestCreateRunReadyThenRepeat(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	req := h.runRequest(runSpec{runID: "run_A", nodes: []string{a.NodeID}, current: map[string]string{a.NodeID: "2.3"}})
	res, err := h.s.CreateRun(h.ctx, req)
	if err != nil || !res.Created {
		t.Fatalf("create: %v created=%v", err, res.Created)
	}
	r := res.Run
	if r.Status != c.RunStatusReady || r.LockKey != "site-1/checkout/production" || r.QueuePosition != nil || len(r.Steps) == 0 ||
		len(r.StepStates) != len(r.Steps) || r.StepStates[0].Status != c.StepStatusPending {
		t.Fatalf("run %+v", r)
	}
	if got := eventTypes(h.events("run_A")); !reflect.DeepEqual(got, []string{"run.ready"}) {
		t.Fatalf("events %v", got)
	}
	again, err := h.s.CreateRun(h.ctx, req)
	if err != nil || again.Created || again.Run.RunID != "run_A" {
		t.Fatalf("repeat: %v created=%v", err, again.Created)
	}
	if n := len(h.events("run_A")); n != 1 {
		t.Errorf("a repeat must not emit events, got %d", n)
	}
	other := h.runRequest(runSpec{runID: "run_A", nodes: []string{a.NodeID}, version: "2.3"})
	_, err = h.s.CreateRun(h.ctx, other)
	wantReason(t, err, 409, "run_id_reused")
}

func TestCreateRunPlanHashMismatch(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	var req c.CreateRunRequest
	if err := json.Unmarshal(h.runRequest(runSpec{runID: "run_A", nodes: []string{a.NodeID}}), &req); err != nil {
		t.Fatal(err)
	}
	req.PlanHash = "0000000000000000000000000000000000000000000000000000000000000000"
	_, err := h.s.CreateRun(h.ctx, mustJSON(t, req))
	wantReason(t, err, 409, "plan_hash_mismatch")
	// The approved hash must cover what runs: a changed artifact changes the expansion.
	if err := json.Unmarshal(h.runRequest(runSpec{runID: "run_B", nodes: []string{a.NodeID}}), &req); err != nil {
		t.Fatal(err)
	}
	req.Services[0].Artifacts[2].Artifact.Ref = "http://elsewhere:8090/checkout-2.4.tgz"
	_, err = h.s.CreateRun(h.ctx, mustJSON(t, req))
	wantReason(t, err, 409, "plan_hash_mismatch")
	var n int
	if err := h.pool.QueryRow(h.ctx, `SELECT count(*) FROM fleet.runs`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("a refused run must not be stored: %d %v", n, err)
	}
}

func TestCreateRunRefusesUnusableNodes(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	req := h.runRequest(runSpec{runID: "run_A", nodes: []string{a.NodeID}})
	if _, err := h.pool.Exec(h.ctx, `UPDATE fleet.nodes SET environments = '{staging}'`); err != nil {
		t.Fatal(err)
	}
	_, err := h.s.CreateRun(h.ctx, req)
	wantReason(t, err, 409, "node_not_available")
}

func TestLockQueueAndRelease(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	r1 := h.createRun(runSpec{runID: "run_1", nodes: []string{a.NodeID}})
	r2 := h.createRun(runSpec{runID: "run_2", nodes: []string{a.NodeID}})
	r3 := h.createRun(runSpec{runID: "run_3", nodes: []string{a.NodeID}})
	if r1.Status != c.RunStatusReady || r2.Status != c.RunStatusQueued || r3.Status != c.RunStatusQueued ||
		*r2.QueuePosition != 1 || *r3.QueuePosition != 2 {
		t.Fatalf("statuses %s %s %s", r1.Status, r2.Status, r3.Status)
	}
	if ev := lastEvent(h.events("run_3"), c.RunEventTypeRunQueued); ev == nil || *ev.Position != 2 || ev.Message != "Queued, 1 ahead" {
		t.Fatalf("run.queued %+v", ev)
	}
	if _, err := h.s.CloseRun(h.ctx, "run_1", mustJSON(t, c.CloseRunRequest{Outcome: c.RunOutcomeSucceeded, Reason: "done"})); err != nil {
		t.Fatal(err)
	}
	if r := h.run("run_2"); r.Status != c.RunStatusReady || r.QueuePosition != nil {
		t.Fatalf("run_2 after release: %s", r.Status)
	}
	if r := h.run("run_3"); r.Status != c.RunStatusQueued || *r.QueuePosition != 1 {
		t.Fatalf("run_3 after release: %s %v", r.Status, r.QueuePosition)
	}
	if got := eventTypes(h.events("run_3")); !reflect.DeepEqual(got, []string{"run.queued", "run.queued"}) {
		t.Errorf("run_3 events %v", got)
	}
	if got := eventTypes(h.events("run_2")); !reflect.DeepEqual(got, []string{"run.queued", "run.ready"}) {
		t.Errorf("run_2 events %v", got)
	}
	// A different environment has its own lock.
	if r := h.createRun(runSpec{runID: "run_4", nodes: []string{a.NodeID}, env: "staging"}); r.Status != c.RunStatusReady {
		t.Errorf("staging run %s", r.Status)
	}
}

func TestCaps(t *testing.T) {
	h := newHarness(t) // caps: 2 per site, 3 in the fleet
	a := h.sandbox("eu-1-a")
	for i, svc := range []string{"svc-a", "svc-b", "svc-c"} {
		r := h.createRun(runSpec{runID: "run_s1_" + svc, nodes: []string{a.NodeID}, service: svc})
		want := c.RunStatusReady
		if i == 2 {
			want = c.RunStatusQueued
		}
		if r.Status != want {
			t.Fatalf("%s: %s, want %s", svc, r.Status, want)
		}
	}
	if r := h.createRun(runSpec{runID: "run_s2_a", site: "site-2", nodes: []string{a.NodeID}, service: "svc-a"}); r.Status != c.RunStatusReady {
		t.Fatalf("site-2 first run: %s", r.Status)
	}
	if r := h.createRun(runSpec{runID: "run_s2_b", site: "site-2", nodes: []string{a.NodeID}, service: "svc-b"}); r.Status != c.RunStatusQueued || *r.QueuePosition != 2 {
		t.Fatalf("fleet cap: %s %v", r.Status, r.QueuePosition)
	}
	if _, err := h.s.CancelRun(h.ctx, "run_s1_svc-a", mustJSON(t, c.CancelRunRequest{Reason: "stop"})); err != nil {
		t.Fatal(err)
	}
	if r := h.run("run_s1_svc-c"); r.Status != c.RunStatusQueued {
		t.Fatalf("a canceling run still holds its slot: %s", r.Status)
	}
	if _, err := h.s.CloseRun(h.ctx, "run_s1_svc-a", mustJSON(t, c.CloseRunRequest{Outcome: c.RunOutcomeCanceled, Reason: "stop"})); err != nil {
		t.Fatal(err)
	}
	if r := h.run("run_s1_svc-c"); r.Status != c.RunStatusReady {
		t.Fatalf("closing frees the slot for the head of the queue: %s", r.Status)
	}
	if r := h.run("run_s2_b"); r.Status != c.RunStatusQueued || *r.QueuePosition != 1 {
		t.Fatalf("site-2 run %s %v", r.Status, r.QueuePosition)
	}
}

func TestScheduledAndStartNow(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	later := clock.Format(t0.Add(2 * time.Hour))
	r := h.createRun(runSpec{runID: "run_S", nodes: []string{a.NodeID}, notBefore: &later})
	if r.Status != c.RunStatusScheduled || r.NotBefore == nil || *r.NotBefore != later {
		t.Fatalf("scheduled: %s %v", r.Status, r.NotBefore)
	}
	if ev := lastEvent(h.events("run_S"), c.RunEventTypeRunScheduled); ev == nil || ev.Message != "Scheduled for "+later {
		t.Fatalf("run.scheduled %+v", ev)
	}
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	if h.run("run_S").Status != c.RunStatusScheduled {
		t.Fatal("ran before notBefore")
	}
	now, err := h.s.StartNow(h.ctx, "run_S")
	if err != nil || now.Status != c.RunStatusReady || *now.NotBefore != clock.Format(t0) {
		t.Fatalf("start-now: %v %s", err, now.Status)
	}
	_, err = h.s.StartNow(h.ctx, "run_S")
	wantReason(t, err, 409, "not_scheduled")

	r2 := h.createRun(runSpec{runID: "run_T", nodes: []string{a.NodeID}, env: "staging", notBefore: &later})
	if r2.Status != c.RunStatusScheduled {
		t.Fatal(r2.Status)
	}
	h.clock.Advance(2 * time.Hour)
	h.heartbeat(a.NodeID)
	if err := h.s.Tick(h.ctx); err != nil {
		t.Fatal(err)
	}
	if got := h.run("run_T"); got.Status != c.RunStatusReady {
		t.Fatalf("at notBefore the monitor admits the run: %s", got.Status)
	}
}

func TestCancelAndClose(t *testing.T) {
	h := newHarness(t)
	a := h.sandbox("eu-1-a")
	h.createRun(runSpec{runID: "run_C", nodes: []string{a.NodeID}})
	h.dispatch("run_C", "dsp_1", 1, "s01")
	_, err := h.s.CloseRun(h.ctx, "run_C", mustJSON(t, c.CloseRunRequest{Outcome: c.RunOutcomeFailed, Reason: "x"}))
	wantReason(t, err, 409, "steps_in_flight")

	r, err := h.s.CancelRun(h.ctx, "run_C", mustJSON(t, c.CancelRunRequest{Reason: "Operator asked to stop; password=hunter2hunter2"}))
	if err != nil || r.Status != c.RunStatusCanceling {
		t.Fatalf("cancel: %v %s", err, r.Status)
	}
	evs := h.events("run_C")
	if ev := lastEvent(evs, c.RunEventTypeRunCanceling); ev == nil || ev.Message == "" || strings.Contains(ev.Message, "hunter2") {
		t.Fatalf("run.canceling %+v", ev)
	}
	res := lastEvent(evs, c.RunEventTypeStepResult)
	if res == nil || res.Result.Status != c.ToolStatusCanceled || res.Result.SideEffects.Applied != "no" || res.StepID != "s01" {
		t.Fatalf("queued job must be withdrawn with a canceled result: %+v", res)
	}
	if raw, _ := h.s.NextJob(h.ctx, a.NodeID, 0); raw != nil {
		t.Fatal("a withdrawn job was delivered")
	}
	_, err = h.s.Dispatch(h.ctx, "run_C", mustJSON(t, c.DispatchRequest{DispatchID: "dsp_2", StepIDs: []string{"s01"}, Attempt: 2}))
	wantReason(t, err, 409, "run_canceling")
	if again, err := h.s.CancelRun(h.ctx, "run_C", mustJSON(t, c.CancelRunRequest{Reason: "again"})); err != nil || again.Status != c.RunStatusCanceling {
		t.Fatalf("repeat cancel: %v", err)
	}
	closed, err := h.s.CloseRun(h.ctx, "run_C", mustJSON(t, c.CloseRunRequest{Outcome: c.RunOutcomeCanceled, Reason: "canceled"}))
	if err != nil || closed.Status != c.RunStatusClosed || *closed.Outcome != c.RunOutcomeCanceled || closed.ClosedAt == nil {
		t.Fatalf("close: %v %+v", err, closed)
	}
	if st := stepState(closed, "s02"); st.Status != c.StepStatusSkipped {
		t.Errorf("pending steps are skipped on close: %s", st.Status)
	}
	if _, err := h.s.CloseRun(h.ctx, "run_C", mustJSON(t, c.CloseRunRequest{Outcome: c.RunOutcomeCanceled})); err != nil {
		t.Fatalf("close is idempotent: %v", err)
	}
	_, err = h.s.CloseRun(h.ctx, "run_C", mustJSON(t, c.CloseRunRequest{Outcome: c.RunOutcomeSucceeded}))
	wantReason(t, err, 409, "already_closed")
	_, err = h.s.CancelRun(h.ctx, "run_C", mustJSON(t, c.CancelRunRequest{}))
	wantReason(t, err, 409, "run_closed")
	evs = h.events("run_C")
	if got := eventTypes(evs)[len(evs)-1]; got != "run.closed" {
		t.Errorf("last event %s", got)
	}
	for i, ev := range evs {
		if ev.Seq != int64(i+1) || ev.RunID != "run_C" || ev.SiteID != testSite || ev.TaskID != "tsk_run_C" {
			t.Fatalf("event %d: seq %d run %s", i, ev.Seq, ev.RunID)
		}
	}
	_, err = h.s.GetRun(h.ctx, "run_missing")
	wantReason(t, err, 404, "")
}
