package agent_test

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/agent"
	"nexus.local/node-agent/internal/fleet"
	"nexus.local/node-agent/internal/redact"
	"nexus.local/node-agent/internal/replay"
	"nexus.local/node-agent/internal/spool"
	"nexus.local/node-agent/internal/steps"
	"nexus.local/node-agent/internal/testkit"
	"nexus.local/node-agent/internal/verify"
)

const nodeID = "nod_01JZ0000000000000000000000"

// fakeFleet stands in for the C9 node API. Its event ingest works like the fleet's: repeats of
// a (jobId, seq) are dropped, and a gap in a job's sequence is an error.
type fakeFleet struct {
	mu        sync.Mutex
	jobs      chan []byte
	events    map[string][]contracts.NodeEvent
	errs      []string
	posts     int
	failPosts int  // fail this many PostEvents calls
	failAll   bool // fail every PostEvents call
	gone      map[string]bool
	postsFor  map[string]int
	polls     int
	beats     []contracts.HeartbeatRequest
	drain     bool
	cancel    []string
	revoked   bool
}

func newFleet() *fakeFleet {
	return &fakeFleet{jobs: make(chan []byte, 16), events: map[string][]contracts.NodeEvent{}}
}

func (f *fakeFleet) NextJob(ctx context.Context, wait time.Duration) ([]byte, bool, error) {
	f.mu.Lock()
	f.polls++
	revoked := f.revoked
	f.mu.Unlock()
	if revoked { // like the real fleet, which refuses a revoked certificate on every call
		return nil, false, &fleet.StatusError{Status: 401, Code: "unauthorized", Message: "certificate revoked"}
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case raw := <-f.jobs:
		return raw, true, nil
	case <-t.C:
		return nil, false, nil
	case <-ctx.Done():
		return nil, false, ctx.Err()
	}
}

func (f *fakeFleet) PostEvents(_ context.Context, jobID string, b contracts.NodeEventBatch) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.posts++
	if f.postsFor == nil {
		f.postsFor = map[string]int{}
	}
	f.postsFor[jobID]++
	if f.gone[jobID] {
		return &fleet.StatusError{Status: 404, Code: "not_found", Message: "job not found"}
	}
	if f.failAll || f.failPosts > 0 {
		if f.failPosts > 0 {
			f.failPosts--
		}
		return errors.New("dial tcp: connection refused")
	}
	for _, ev := range b.Events {
		have := f.events[jobID]
		switch {
		case ev.Seq <= int64(len(have)):
			if have[ev.Seq-1].Type != ev.Type {
				f.errs = append(f.errs, fmt.Sprintf("%s seq %d resent as %s, was %s", jobID, ev.Seq, ev.Type, have[ev.Seq-1].Type))
			}
		case ev.Seq == int64(len(have))+1:
			f.events[jobID] = append(have, ev)
		default:
			f.errs = append(f.errs, fmt.Sprintf("%s: gap before seq %d", jobID, ev.Seq))
		}
	}
	return nil
}

func (f *fakeFleet) Heartbeat(_ context.Context, hb contracts.HeartbeatRequest) (contracts.HeartbeatResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.beats = append(f.beats, hb)
	if f.revoked {
		return contracts.HeartbeatResponse{}, &fleet.StatusError{Status: 401, Code: "unauthorized", Message: "certificate revoked"}
	}
	return contracts.HeartbeatResponse{Drain: f.drain, ServerTime: time.Now().UTC().Format(time.RFC3339Nano), CancelJobIDs: slices.Clone(f.cancel)}, nil
}

func (f *fakeFleet) stream(jobID string) []contracts.NodeEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.events[jobID])
}

func (f *fakeFleet) set(fn func(f *fakeFleet)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	fn(f)
}

func (f *fakeFleet) get(fn func(f *fakeFleet) int) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return fn(f)
}

func types(evs []contracts.NodeEvent) []string {
	out := make([]string, len(evs))
	for i, e := range evs {
		out[i] = e.Type
	}
	return out
}

func final(evs []contracts.NodeEvent) (contracts.NodeEvent, bool) {
	if len(evs) == 0 || !spool.IsTerminal(evs[len(evs)-1].Type) {
		return contracts.NodeEvent{}, false
	}
	return evs[len(evs)-1], true
}

type fakeExec struct {
	mu    sync.Mutex
	calls map[string]int
	run   func(ctx context.Context, job contracts.Job, logf func(...string)) steps.Outcome
}

func (e *fakeExec) Execute(ctx context.Context, job contracts.Job, logf func(...string)) steps.Outcome {
	e.mu.Lock()
	if e.calls == nil {
		e.calls = map[string]int{}
	}
	e.calls[job.JobID]++
	e.mu.Unlock()
	return e.run(ctx, job, logf)
}

func (e *fakeExec) Services(context.Context) []contracts.NodeService { return nil }

func (e *fakeExec) count(jobID string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.calls[jobID]
}

func succeed(context.Context, contracts.Job, func(...string)) steps.Outcome {
	return steps.Outcome{Type: "succeeded", Output: map[string]any{"ok": true}, WallMs: 3}
}

func blockUntilDone(started chan<- string) func(ctx context.Context, job contracts.Job, _ func(...string)) steps.Outcome {
	return func(ctx context.Context, job contracts.Job, _ func(...string)) steps.Outcome {
		if started != nil {
			started <- job.JobID
		}
		<-ctx.Done()
		return steps.Outcome{Type: "failed", ErrorCode: contracts.StepErrorCodeInternal, Message: "interrupted"}
	}
}

// rig is one node: its state survives agent restarts.
type rig struct {
	t      *testing.T
	dir    string
	signer testkit.Signer
	fleet  *fakeFleet
	exec   *fakeExec
	redact *redact.Redactor
	allow  contracts.NodeAllowList
}

func newRig(t *testing.T) *rig {
	return &rig{t: t, dir: t.TempDir(), signer: testkit.NewSigner(t, "k1"), fleet: newFleet(),
		exec: &fakeExec{run: succeed}, redact: redact.New(), allow: testkit.AllowAll()}
}

func (r *rig) job(kind contracts.StepKind) contracts.Job {
	return testkit.Job(nodeID, kind, time.Now())
}

func (r *rig) deliver(j contracts.Job) []byte {
	raw := r.signer.Sign(r.t, j)
	r.fleet.jobs <- raw
	return raw
}

// start runs an agent until the returned stop function is called.
func (r *rig) start(mod func(*agent.Config)) (stop func()) {
	r.t.Helper()
	sp, err := spool.Open(filepath.Join(r.dir, "spool"), time.Now)
	if err != nil {
		r.t.Fatal(err)
	}
	rs, err := replay.Open(filepath.Join(r.dir, "replay.json"), time.Now)
	if err != nil {
		r.t.Fatal(err)
	}
	cfg := agent.Config{
		Fleet: r.fleet, Spool: sp, Exec: r.exec, Redact: r.redact, AgentVersion: "test",
		Verifier:     &verify.Verifier{NodeID: nodeID, Keys: r.signer.Keys(), Replay: rs, Allow: r.allow, Dev: true, Now: time.Now},
		Capabilities: contracts.NodeCapabilities{Managers: []string{"supervised"}, Runtimes: []string{"node"}, Traffic: "embedded", Os: "linux", Arch: "amd64"},
		PollWait:     20 * time.Millisecond, Heartbeat: 30 * time.Millisecond, ShutdownGrace: 300 * time.Millisecond,
		RetryMax: 30 * time.Millisecond, TimeoutGrace: 10 * time.Millisecond,
	}
	if mod != nil {
		mod(&cfg)
	}
	a := agent.New(cfg)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()
	stopped := false
	stop = func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		select {
		case err := <-done:
			if err != nil {
				r.t.Errorf("Run: %v", err)
			}
		case <-time.After(10 * time.Second):
			r.t.Fatal("agent did not stop")
		}
	}
	r.t.Cleanup(stop)
	return stop
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (r *rig) waitFinal(jobID string) contracts.NodeEvent {
	r.t.Helper()
	var ev contracts.NodeEvent
	waitFor(r.t, "the final event of "+jobID, func() bool {
		var ok bool
		ev, ok = final(r.fleet.stream(jobID))
		return ok
	})
	return ev
}

func (r *rig) noFleetErrors() {
	r.t.Helper()
	r.fleet.mu.Lock()
	defer r.fleet.mu.Unlock()
	for _, e := range r.fleet.errs {
		r.t.Error(e)
	}
}

func TestRunsAJobAndResendsEventsAfterFailedPosts(t *testing.T) {
	r := newRig(t)
	r.redact.AddSecret("s3cr3t-db-pass")
	r.fleet.failPosts = 3
	r.exec.run = func(_ context.Context, _ contracts.Job, logf func(...string)) steps.Outcome {
		logf("listening on 127.0.0.1:20123", "connecting with s3cr3t-db-pass")
		return steps.Outcome{Type: "succeeded", Message: "started with s3cr3t-db-pass", Output: map[string]any{"port": 20123}, WallMs: 12,
			SideEffects: contracts.NodeSideEffects{Applied: "yes", Reversible: true, Resources: []contracts.NodeSideEffectResource{}}}
	}
	r.start(nil)
	j := r.job(contracts.StepKindStart)
	r.deliver(j)
	last := r.waitFinal(j.JobID)
	evs := r.fleet.stream(j.JobID)
	if got := strings.Join(types(evs), ","); got != "accepted,started,log,succeeded" {
		t.Fatalf("events %s", got)
	}
	for i, ev := range evs {
		if ev.Seq != int64(i+1) || ev.At == "" {
			t.Errorf("event %d: seq %d at %q", i, ev.Seq, ev.At)
		}
	}
	if !slices.Equal(evs[2].Lines, []string{"listening on 127.0.0.1:20123", "connecting with [REDACTED]"}) {
		t.Errorf("log lines %q", evs[2].Lines)
	}
	if strings.Contains(last.Message, "s3cr3t") || last.SideEffects == nil || last.SideEffects.Applied != "yes" || last.WallMs == nil || *last.WallMs != 12 {
		t.Errorf("final event %+v", last)
	}
	if n := r.fleet.get(func(f *fakeFleet) int { return f.posts }); n <= 3 {
		t.Errorf("only %d posts; failed ones were not resent", n)
	}
	if r.exec.count(j.JobID) != 1 {
		t.Errorf("ran %d times", r.exec.count(j.JobID))
	}
	r.noFleetErrors()
}

func TestEventsSurviveARestart(t *testing.T) {
	r := newRig(t)
	r.fleet.failAll = true
	stop := r.start(nil)
	j := r.job(contracts.StepKindPull)
	r.deliver(j)
	waitFor(t, "the step to run", func() bool { return r.exec.count(j.JobID) == 1 })
	time.Sleep(50 * time.Millisecond)
	stop()
	if len(r.fleet.stream(j.JobID)) != 0 {
		t.Fatal("fleet got events while it was down")
	}

	r.fleet.set(func(f *fakeFleet) { f.failAll = false })
	r.start(nil)
	ev := r.waitFinal(j.JobID)
	if ev.Type != "succeeded" || len(r.fleet.stream(j.JobID)) != 3 {
		t.Fatalf("after restart: %v", types(r.fleet.stream(j.JobID)))
	}
	if r.exec.count(j.JobID) != 1 {
		t.Fatalf("a finished step ran again after restart (%d runs)", r.exec.count(j.JobID))
	}
	r.noFleetErrors()
}

func TestRefusedJobsAreReportedAndNeverRun(t *testing.T) {
	r := newRig(t)
	r.start(nil)
	other := testkit.NewSigner(t, "k1")
	now := time.Now()

	forged := r.job(contracts.StepKindPull)
	r.fleet.jobs <- other.Sign(t, forged)
	elsewhere := testkit.Job("nod_01JZ9999999999999999999999", contracts.StepKindPull, now)
	r.deliver(elsewhere)
	expired := r.job(contracts.StepKindPull)
	expired.NotBefore, expired.NotAfter = now.Add(-20*time.Minute).UTC().Format(time.RFC3339), now.Add(-5*time.Minute).UTC().Format(time.RFC3339)
	r.deliver(expired)
	billing := r.job(contracts.StepKindPull)
	billing.Service = "billing"
	r.deliver(billing)

	for _, c := range []struct {
		id   string
		code contracts.StepErrorCode
	}{
		{forged.JobID, contracts.StepErrorCodeSignatureInvalid},
		{elsewhere.JobID, contracts.StepErrorCodeWrongNode},
		{expired.JobID, contracts.StepErrorCodeJobExpired},
		{billing.JobID, contracts.StepErrorCodeNotAllowed},
	} {
		ev := r.waitFinal(c.id)
		if n := len(r.fleet.stream(c.id)); n != 1 || ev.Type != "rejected" || ev.ErrorCode != string(c.code) ||
			ev.SideEffects == nil || ev.SideEffects.Applied != "no" {
			t.Errorf("%s: %d events, final %+v", c.code, n, ev)
		}
		if r.exec.count(c.id) != 0 {
			t.Errorf("%s: refused job ran", c.code)
		}
	}
	r.noFleetErrors()
}

func TestDuplicateDeliveryRunsOnce(t *testing.T) {
	r := newRig(t)
	r.start(nil)
	j := r.job(contracts.StepKindPull)
	raw := r.deliver(j)
	r.waitFinal(j.JobID)
	r.fleet.jobs <- raw
	waitFor(t, "the repeat to be taken", func() bool { return len(r.fleet.jobs) == 0 })
	time.Sleep(100 * time.Millisecond)
	if got := strings.Join(types(r.fleet.stream(j.JobID)), ","); got != "accepted,started,succeeded" {
		t.Fatalf("events after a repeat delivery: %s", got)
	}
	if r.exec.count(j.JobID) != 1 {
		t.Fatalf("ran %d times", r.exec.count(j.JobID))
	}
	r.noFleetErrors()
}

func TestCancelFromTheHeartbeat(t *testing.T) {
	r := newRig(t)
	started := make(chan string, 4)
	r.exec.run = func(ctx context.Context, job contracts.Job, logf func(...string)) steps.Outcome {
		if job.Kind == contracts.StepKindSwitchTraffic {
			started <- job.JobID
			<-ctx.Done()
			return steps.Outcome{Type: "failed", ErrorCode: contracts.StepErrorCodeTrafficStateUnknown, Message: "admin API did not confirm",
				SideEffects: contracts.NodeSideEffects{Applied: "unknown", Reversible: true, Resources: []contracts.NodeSideEffectResource{}}}
		}
		return blockUntilDone(started)(ctx, job, logf)
	}
	r.start(nil)

	j := r.job(contracts.StepKindStart)
	r.deliver(j)
	if id := <-started; id != j.JobID {
		t.Fatalf("started %s", id)
	}
	waitFor(t, "a busy heartbeat", func() bool {
		return r.fleet.get(func(f *fakeFleet) int {
			for _, b := range f.beats {
				if b.Status == "busy" && b.Running == 1 && b.AgentVersion == "test" && b.Services != nil {
					return 1
				}
			}
			return 0
		}) == 1
	})
	r.fleet.set(func(f *fakeFleet) { f.cancel = []string{j.JobID} })
	ev := r.waitFinal(j.JobID)
	if ev.Type != "canceled" || ev.ErrorCode != string(contracts.StepErrorCodeCanceled) {
		t.Fatalf("final %+v", ev)
	}

	// A switch that can't confirm the proxy's state keeps saying so when canceled.
	sw := r.job(contracts.StepKindSwitchTraffic)
	r.deliver(sw)
	<-started
	r.fleet.set(func(f *fakeFleet) { f.cancel = []string{sw.JobID} })
	ev = r.waitFinal(sw.JobID)
	if ev.ErrorCode != string(contracts.StepErrorCodeTrafficStateUnknown) || ev.SideEffects.Applied != "unknown" {
		t.Fatalf("canceled switch %+v", ev)
	}

	// A job canceled before it arrives never starts.
	early := r.job(contracts.StepKindPull)
	r.fleet.set(func(f *fakeFleet) { f.cancel = []string{early.JobID} })
	n := r.fleet.get(func(f *fakeFleet) int { return len(f.beats) })
	waitFor(t, "the cancel to be heard", func() bool { return r.fleet.get(func(f *fakeFleet) int { return len(f.beats) }) > n+1 })
	r.deliver(early)
	ev = r.waitFinal(early.JobID)
	if ev.Type != "canceled" || r.exec.count(early.JobID) != 0 {
		t.Fatalf("early cancel: %+v, %d runs", ev, r.exec.count(early.JobID))
	}
	r.noFleetErrors()
}

func TestDrainStopsTakingJobs(t *testing.T) {
	r := newRig(t)
	r.fleet.drain = true
	r.start(nil)
	waitFor(t, "a draining heartbeat", func() bool {
		return r.fleet.get(func(f *fakeFleet) int {
			if len(f.beats) > 0 && f.beats[len(f.beats)-1].Status == "draining" {
				return 1
			}
			return 0
		}) == 1
	})
	polls := r.fleet.get(func(f *fakeFleet) int { return f.polls })
	time.Sleep(300 * time.Millisecond)
	if now := r.fleet.get(func(f *fakeFleet) int { return f.polls }); now > polls+1 {
		t.Fatalf("polled %d times while draining", now-polls)
	}
	r.fleet.set(func(f *fakeFleet) { f.drain = false })
	waitFor(t, "polling to resume", func() bool { return r.fleet.get(func(f *fakeFleet) int { return f.polls }) > polls+2 })
}

func TestTimeoutsReportPerKindCodes(t *testing.T) {
	r := newRig(t)
	r.exec.run = blockUntilDone(nil)
	r.start(nil)
	want := map[contracts.StepKind]struct {
		code    contracts.StepErrorCode
		applied string
	}{
		contracts.StepKindPull:          {contracts.StepErrorCodePullFailed, "unknown"},
		contracts.StepKindStart:         {contracts.StepErrorCodeStartFailed, "unknown"},
		contracts.StepKindHealthCheck:   {contracts.StepErrorCodeHealthCheckFailed, "no"},
		contracts.StepKindSwitchTraffic: {contracts.StepErrorCodeTrafficStateUnknown, "unknown"},
	}
	ids := map[contracts.StepKind]string{}
	for kind := range want {
		j := r.job(kind)
		j.TimeoutSec = 1
		ids[kind] = j.JobID
		r.deliver(j)
	}
	for kind, w := range want {
		ev := r.waitFinal(ids[kind])
		if ev.Type != "failed" || ev.ErrorCode != string(w.code) || ev.SideEffects.Applied != w.applied || !strings.Contains(ev.Message, "1s timeout") {
			t.Errorf("%s: %+v", kind, ev)
		}
	}
	r.noFleetErrors()
}

func TestStepStoppedByShutdownIsFinishedAfterRestart(t *testing.T) {
	r := newRig(t)
	started := make(chan string, 4)
	r.exec.run = blockUntilDone(started)
	stop := r.start(func(c *agent.Config) { c.ShutdownGrace = 50 * time.Millisecond })
	start, suite := r.job(contracts.StepKindStart), r.job(contracts.StepKindRunSuite)
	r.deliver(start)
	r.deliver(suite)
	<-started
	<-started
	waitFor(t, "started events to reach the fleet", func() bool {
		return len(r.fleet.stream(start.JobID)) == 2 && len(r.fleet.stream(suite.JobID)) == 2
	})
	stop()
	if _, ok := final(r.fleet.stream(start.JobID)); ok {
		t.Fatal("a step stopped by shutdown was reported as finished")
	}

	r.exec.run = succeed
	r.start(nil)
	ev := r.waitFinal(start.JobID)
	if got := strings.Join(types(r.fleet.stream(start.JobID)), ","); got != "accepted,started,log,succeeded" || ev.Type != "succeeded" {
		t.Fatalf("resumed start: %s", got)
	}
	if r.exec.count(start.JobID) != 2 {
		t.Fatalf("resumed start ran %d times in all", r.exec.count(start.JobID))
	}
	ev = r.waitFinal(suite.JobID)
	if ev.Type != "failed" || ev.ErrorCode != string(contracts.StepErrorCodeInternal) || ev.SideEffects.Applied != "unknown" ||
		!strings.Contains(ev.Message, "never run twice") || r.exec.count(suite.JobID) != 1 {
		t.Fatalf("interrupted suite: %+v, %d runs", ev, r.exec.count(suite.JobID))
	}
	r.noFleetErrors()
}

func TestInterruptedStepThatNoLongerPassesIsNotRunAgain(t *testing.T) {
	r := newRig(t)
	started := make(chan string, 4)
	r.exec.run = blockUntilDone(started)
	stop := r.start(func(c *agent.Config) { c.ShutdownGrace = 50 * time.Millisecond })
	sw := r.job(contracts.StepKindSwitchTraffic)
	r.deliver(sw)
	<-started
	stop()

	r.allow.Kinds = []contracts.StepKind{contracts.StepKindPull} // the operator narrowed the allowlist
	r.exec.run = succeed
	r.start(nil)
	ev := r.waitFinal(sw.JobID)
	if ev.ErrorCode != string(contracts.StepErrorCodeTrafficStateUnknown) || ev.SideEffects.Applied != "unknown" || r.exec.count(sw.JobID) != 1 {
		t.Fatalf("%+v, %d runs", ev, r.exec.count(sw.JobID))
	}
}

func TestEventsOfAJobTheFleetNoLongerKnowsAreDropped(t *testing.T) {
	r := newRig(t)
	release := make(chan struct{})
	r.exec.run = func(ctx context.Context, job contracts.Job, logf func(...string)) steps.Outcome {
		if job.Kind == contracts.StepKindStart {
			<-release
		}
		return succeed(ctx, job, logf)
	}
	r.start(nil)
	gone, kept := r.job(contracts.StepKindStart), r.job(contracts.StepKindPull)
	r.fleet.set(func(f *fakeFleet) { f.gone = map[string]bool{gone.JobID: true} })
	r.deliver(gone)
	waitFor(t, "the first refused post", func() bool { return r.fleet.get(func(f *fakeFleet) int { return f.postsFor[gone.JobID] }) >= 1 })
	close(release) // the step finishes after its site was deleted
	r.deliver(kept)
	r.waitFinal(kept.JobID)
	waitFor(t, "the step to finish", func() bool { return r.exec.count(gone.JobID) == 1 })
	time.Sleep(200 * time.Millisecond)
	if n := r.fleet.get(func(f *fakeFleet) int { return f.postsFor[gone.JobID] }); n != 1 {
		t.Fatalf("events of a job the fleet answered 404 for were posted %d times", n)
	}
	r.noFleetErrors()
}

func TestRevokedNodeTakesNoJobs(t *testing.T) {
	r := newRig(t)
	r.fleet.revoked = true
	var mu sync.Mutex
	var marks []bool
	r.start(func(c *agent.Config) {
		c.OnRevoked = func(v bool) { mu.Lock(); marks = append(marks, v); mu.Unlock() }
	})
	waitFor(t, "the revocation to be noticed", func() bool { mu.Lock(); defer mu.Unlock(); return len(marks) == 1 && marks[0] })
	polls := r.fleet.get(func(f *fakeFleet) int { return f.polls })
	j := r.job(contracts.StepKindPull)
	r.deliver(j)
	time.Sleep(300 * time.Millisecond)
	if n := r.fleet.get(func(f *fakeFleet) int { return f.polls }); n > polls+1 || r.exec.count(j.JobID) != 0 {
		t.Fatalf("a revoked node polled %d more times and ran %d jobs", n-polls, r.exec.count(j.JobID))
	}
	// The fleet accepts the node again (say the revocation was a mistake): jobs flow again.
	r.fleet.set(func(f *fakeFleet) { f.revoked = false })
	if ev := r.waitFinal(j.JobID); ev.Type != "succeeded" {
		t.Fatalf("after the fleet accepted the node again: %+v", ev)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(marks) != 2 || marks[1] {
		t.Fatalf("OnRevoked calls %v", marks)
	}
}

func TestFirstHeartbeatReportsNotRevoked(t *testing.T) {
	r := newRig(t)
	got := make(chan bool, 4)
	r.start(func(c *agent.Config) { c.OnRevoked = func(v bool) { got <- v } })
	select {
	case v := <-got:
		if v {
			t.Fatal("reported revoked")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the first heartbeat's outcome was not reported, so a stale revoked mark would stay")
	}
}
