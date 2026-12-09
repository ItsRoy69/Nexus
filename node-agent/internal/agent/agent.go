// Package agent is the node's run loop (C9). It long-polls the fleet for signed jobs, checks each
// one before anything runs (signature, nodeId, window, replay store, allowlist), runs the step and
// reports numbered events through the on-disk spool, which resends them until the fleet answers.
// It heartbeats every 10 s and honours drain and cancel requests. On start it finishes, or reports
// as uncertain, any step an earlier run of the agent left without a final event. A heartbeat the
// fleet answers with 401 means the node is revoked: it takes no new jobs until the fleet accepts
// it again, and says that it needs to be enrolled again.
package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"sync"
	"time"

	"nexus.local/contracts"
	"nexus.local/node-agent/internal/fleet"
	"nexus.local/node-agent/internal/redact"
	"nexus.local/node-agent/internal/spool"
	"nexus.local/node-agent/internal/steps"
	"nexus.local/node-agent/internal/verify"
)

// Fleet is the part of the C9 client the loop uses.
type Fleet interface {
	NextJob(ctx context.Context, wait time.Duration) ([]byte, bool, error)
	PostEvents(ctx context.Context, jobID string, batch contracts.NodeEventBatch) error
	Heartbeat(ctx context.Context, hb contracts.HeartbeatRequest) (contracts.HeartbeatResponse, error)
}

// Executor runs verified steps.
type Executor interface {
	Execute(ctx context.Context, job contracts.Job, logf func(lines ...string)) steps.Outcome
	Services(ctx context.Context) []contracts.NodeService
}

// Config wires the loop.
type Config struct {
	Fleet         Fleet
	Spool         *spool.Spool
	Verifier      *verify.Verifier
	Exec          Executor
	Redact        *redact.Redactor
	Log           *slog.Logger
	AgentVersion  string
	Capabilities  contracts.NodeCapabilities
	MaxJobs       int           // jobs run at once; default 4
	PollWait      time.Duration // long-poll wait; default 25 s
	Heartbeat     time.Duration // default 10 s
	ShutdownGrace time.Duration // how long running steps may finish on shutdown; default 20 s
	RetryMax      time.Duration // longest wait between failed fleet calls; default 30 s
	TimeoutGrace  time.Duration // slack past a job's timeoutSec before the agent stops the step; default 5 s
	Now           func() time.Time
	Load1         func() float64
	// OnRevoked hears the outcome of the first heartbeat and every change after it: true when
	// the fleet refuses the node's certificate (401), false when it accepts it.
	OnRevoked func(revoked bool)
}

var (
	errCanceled = errors.New("canceled by the fleet")
	errShutdown = errors.New("agent is shutting down")
	errTimeout  = errors.New("step ran past its timeout")
)

// Agent is one node's loop.
type Agent struct {
	cfg Config
	sem chan struct{}
	wg  sync.WaitGroup

	mu           sync.Mutex
	running      map[string]context.CancelCauseFunc
	canceled     map[string]time.Time
	draining     bool
	revoked      bool
	revokedKnown bool
	revokedLog   time.Time
	lastSkew     time.Time
}

// New fills in defaults.
func New(cfg Config) *Agent {
	if cfg.MaxJobs <= 0 {
		cfg.MaxJobs = 4
	}
	if cfg.PollWait <= 0 {
		cfg.PollWait = 25 * time.Second
	}
	if cfg.Heartbeat <= 0 {
		cfg.Heartbeat = 10 * time.Second
	}
	if cfg.ShutdownGrace <= 0 {
		cfg.ShutdownGrace = 20 * time.Second
	}
	if cfg.RetryMax <= 0 {
		cfg.RetryMax = 30 * time.Second
	}
	if cfg.TimeoutGrace <= 0 {
		// lets a step's own timeout (run_suite) fire before the agent's
		cfg.TimeoutGrace = 5 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Load1 == nil {
		cfg.Load1 = func() float64 { return 0 }
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	if cfg.Redact == nil {
		cfg.Redact = redact.New()
	}
	return &Agent{cfg: cfg, sem: make(chan struct{}, cfg.MaxJobs), running: map[string]context.CancelCauseFunc{}, canceled: map[string]time.Time{}}
}

// Run polls until ctx ends, then lets running steps finish for the grace period, stops what is
// left (those steps are finished after the next start), flushes events once more and returns.
func (a *Agent) Run(ctx context.Context) error {
	jobsCtx, stopJobs := context.WithCancelCause(context.WithoutCancel(ctx))
	defer stopJobs(errShutdown)
	sendCtx, stopSend := context.WithCancel(context.WithoutCancel(ctx))
	defer stopSend()

	var loops sync.WaitGroup
	loops.Add(3)
	go func() { defer loops.Done(); a.sendLoop(sendCtx) }()
	go func() { defer loops.Done(); a.heartbeatLoop(ctx) }()
	go func() { defer loops.Done(); a.pruneLoop(ctx) }()

	a.resume(jobsCtx)
	a.pollLoop(ctx, jobsCtx)

	done := make(chan struct{})
	go func() { a.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(a.cfg.ShutdownGrace):
		a.cfg.Log.Warn("stopping steps that did not finish in the shutdown grace period")
		stopJobs(errShutdown)
		<-done
	}
	flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	a.flush(flushCtx)
	cancel()
	stopSend()
	loops.Wait()
	return nil
}

func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// backoff doubles d up to max, with up to 20% jitter.
func backoff(d, max time.Duration) time.Duration {
	if d <= 0 {
		d = time.Second
	} else {
		d *= 2
	}
	if d > max {
		d = max
	}
	return d - time.Duration(rand.Int64N(int64(d)/5+1))
}

func (a *Agent) errText(err error) string { return a.cfg.Redact.String(err.Error()) }

func (a *Agent) pollLoop(ctx, jobsCtx context.Context) {
	var wait time.Duration
	for ctx.Err() == nil {
		if a.paused() {
			sleep(ctx, 2*time.Second)
			continue
		}
		select {
		case a.sem <- struct{}{}:
		case <-ctx.Done():
			return
		}
		raw, ok, err := a.cfg.Fleet.NextJob(ctx, a.cfg.PollWait)
		if err != nil || !ok {
			<-a.sem
			if err != nil && ctx.Err() == nil {
				wait = backoff(wait, a.cfg.RetryMax)
				a.cfg.Log.Warn("polling the fleet failed; retrying", "error", a.errText(err), "retryInMs", wait.Milliseconds())
				sleep(ctx, wait)
			}
			continue
		}
		wait = 0
		a.wg.Add(1)
		go func() {
			defer a.wg.Done()
			defer func() { <-a.sem }()
			a.handle(jobsCtx, raw)
		}()
	}
}

// handle checks a delivered job and runs it; nothing runs unless every check passes.
func (a *Agent) handle(jobsCtx context.Context, raw []byte) {
	job, ref := a.cfg.Verifier.Check(raw)
	if ref != nil {
		a.refuse(raw, job, ref)
		return
	}
	log := a.cfg.Log.With("jobId", job.JobID, "kind", job.Kind, "service", job.Service, "version", job.Version)
	if a.cfg.Spool.Has(job.JobID) {
		log.Warn("job already has an event stream; it is not run again")
		a.cfg.Spool.Nudge()
		return
	}
	if err := a.cfg.Spool.Begin(job.JobID, raw); err != nil {
		log.Error("can't keep the job's events on disk, so it is not run", "error", a.errText(err))
		return
	}
	if !a.emit(job.JobID, contracts.NodeEvent{Type: "accepted"}) {
		return
	}
	log.Info("job accepted")
	a.execute(jobsCtx, job, false)
}

func noEffects(applied string) *contracts.NodeSideEffects {
	return &contracts.NodeSideEffects{Applied: applied, Reversible: true, Resources: []contracts.NodeSideEffectResource{}}
}

// refuse reports a job that failed a check. A refusal never touches an existing stream: a repeat
// delivery of a job this node took only has its pending events resent.
func (a *Agent) refuse(raw []byte, job contracts.Job, ref *verify.Refusal) {
	id := job.JobID
	if id == "" || job.NodeID == "" {
		id = verify.PeekJobID(raw)
	}
	log := a.cfg.Log.With("jobId", id, "code", string(ref.Code))
	log.Warn("job refused", "reason", ref.Message)
	if id == "" {
		return
	}
	if a.cfg.Spool.Has(id) {
		a.cfg.Spool.Nudge()
		return
	}
	if err := a.cfg.Spool.Begin(id, nil); err != nil {
		log.Error("can't record the refusal", "error", a.errText(err))
		return
	}
	typ := "rejected"
	if ref.Code == contracts.StepErrorCodeInternal {
		typ = "failed"
	}
	a.emit(id, contracts.NodeEvent{Type: typ, ErrorCode: string(ref.Code), Message: ref.Message, SideEffects: noEffects("no")})
}

func (a *Agent) emit(jobID string, ev contracts.NodeEvent) bool {
	ev.Message = a.cfg.Redact.String(ev.Message)
	if len(ev.Lines) > 0 {
		ev.Lines = a.cfg.Redact.Lines(ev.Lines)
	}
	if _, err := a.cfg.Spool.Append(jobID, ev); err != nil {
		a.cfg.Log.Error("can't record an event", "jobId", jobID, "type", ev.Type, "error", a.errText(err))
		return false
	}
	return true
}

func (a *Agent) track(jobID string, cancel context.CancelCauseFunc) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, ok := a.canceled[jobID]; ok {
		return false
	}
	a.running[jobID] = cancel
	return true
}

func (a *Agent) untrack(jobID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.running, jobID)
}

// Cancel stops a job the fleet canceled; a job not started yet will not start.
func (a *Agent) Cancel(jobID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.cfg.Now()
	for id, at := range a.canceled {
		if now.Sub(at) > time.Hour {
			delete(a.canceled, id)
		}
	}
	a.canceled[jobID] = now
	if c, ok := a.running[jobID]; ok {
		c(errCanceled)
	}
}

func (a *Agent) isCanceled(jobID string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	_, ok := a.canceled[jobID]
	return ok
}

// Running is the number of steps running now.
func (a *Agent) Running() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.running)
}

func (a *Agent) isDraining() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.draining
}

// paused reports whether the node takes no new jobs: the fleet asked it to drain, or it refused
// the node's certificate.
func (a *Agent) paused() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.draining || a.revoked
}

// Revoked reports whether the last heartbeat was refused with 401.
func (a *Agent) Revoked() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.revoked
}

func (a *Agent) setRevoked(v bool) {
	a.mu.Lock()
	first := !a.revokedKnown
	changed := a.revoked != v
	a.revokedKnown, a.revoked = true, v
	remind := v && (first || changed || a.cfg.Now().Sub(a.revokedLog) >= 5*time.Minute)
	if remind {
		a.revokedLog = a.cfg.Now()
	}
	a.mu.Unlock()
	if remind {
		a.cfg.Log.Error("the fleet refused this node's client certificate (401): the node is revoked or unknown to the fleet, " +
			"so it takes no new jobs; enrol it again with a new enrolment token: nexus-agent enrol --force")
	}
	if !v && changed {
		a.cfg.Log.Info("the fleet accepts this node's certificate again; taking jobs")
	}
	if (first || changed) && a.cfg.OnRevoked != nil {
		a.cfg.OnRevoked(v)
	}
}

func (a *Agent) setDraining(d bool) {
	a.mu.Lock()
	changed := a.draining != d
	a.draining = d
	a.mu.Unlock()
	if changed {
		a.cfg.Log.Info("drain changed", "draining", d)
	}
}

// execute runs one verified job and reports its final event.
func (a *Agent) execute(jobsCtx context.Context, job contracts.Job, resumed bool) {
	log := a.cfg.Log.With("jobId", job.JobID, "kind", job.Kind, "service", job.Service, "version", job.Version)
	jobCtx, cancel := context.WithCancelCause(jobsCtx)
	defer cancel(nil)
	if !a.track(job.JobID, cancel) {
		a.finish(job.JobID, steps.Outcome{Type: "canceled", ErrorCode: contracts.StepErrorCodeCanceled,
			Message: "canceled by the fleet before the step started", SideEffects: *noEffects("no")})
		return
	}
	timer := time.AfterFunc(time.Duration(job.TimeoutSec)*time.Second+a.cfg.TimeoutGrace, func() { cancel(errTimeout) })
	if resumed {
		a.emit(job.JobID, contracts.NodeEvent{Type: "log", Lines: []string{"the agent restarted during this step; running it again to finish it"}})
	} else {
		a.emit(job.JobID, contracts.NodeEvent{Type: "started"})
	}
	logs := newLogBatcher(2*time.Second, 5000, func(lines []string) {
		a.emit(job.JobID, contracts.NodeEvent{Type: "log", Lines: lines})
	})
	out := a.cfg.Exec.Execute(jobCtx, job, logs.Add)
	timer.Stop()
	a.untrack(job.JobID)
	logs.Close()

	if jobCtx.Err() != nil {
		cause := context.Cause(jobCtx)
		switch {
		case errors.Is(cause, errCanceled):
			if out.ErrorCode != contracts.StepErrorCodeTrafficStateUnknown {
				msg := "canceled by the fleet"
				if out.Type == "succeeded" {
					msg += "; the step had already finished"
				}
				out.Type, out.ErrorCode, out.Message = "canceled", contracts.StepErrorCodeCanceled, msg
			}
		case errors.Is(cause, errShutdown):
			if out.Type != "succeeded" {
				log.Warn("step stopped by shutdown; it will be finished after the agent restarts")
				return
			}
		case errors.Is(cause, errTimeout):
			if out.Type != "succeeded" {
				out = timedOut(job, out)
			}
		}
	}
	a.finish(job.JobID, out)
	log.Info("step finished", "result", out.Type, "code", string(out.ErrorCode), "wallMs", out.WallMs)
}

func (a *Agent) finish(jobID string, out steps.Outcome) {
	ev := contracts.NodeEvent{Type: out.Type, Message: out.Message, Output: out.Output}
	if out.Type != "succeeded" {
		ev.ErrorCode = string(out.ErrorCode)
	}
	se := out.SideEffects
	if se.Applied == "" {
		se.Applied = "no"
	}
	if se.Resources == nil {
		se.Resources = []contracts.NodeSideEffectResource{}
	}
	ev.SideEffects = &se
	if out.CPUMs > 0 {
		v := out.CPUMs
		ev.CPUMs = &v
	}
	if out.WallMs > 0 {
		v := out.WallMs
		ev.WallMs = &v
	}
	a.emit(jobID, ev)
}

// hasEffects names the kinds that change the node.
func hasEffects(k contracts.StepKind) bool {
	switch k {
	case contracts.StepKindPull, contracts.StepKindStart, contracts.StepKindSwitchTraffic, contracts.StepKindStop:
		return true
	}
	return false
}

func timedOut(job contracts.Job, out steps.Outcome) steps.Outcome {
	code := map[contracts.StepKind]contracts.StepErrorCode{
		contracts.StepKindPull:          contracts.StepErrorCodePullFailed,
		contracts.StepKindStart:         contracts.StepErrorCodeStartFailed,
		contracts.StepKindHealthCheck:   contracts.StepErrorCodeHealthCheckFailed,
		contracts.StepKindBake:          contracts.StepErrorCodeHealthCheckFailed,
		contracts.StepKindSwitchTraffic: contracts.StepErrorCodeTrafficStateUnknown,
		contracts.StepKindStop:          contracts.StepErrorCodeStopFailed,
		contracts.StepKindRunSuite:      contracts.StepErrorCodeSuiteFailed,
	}[job.Kind]
	if code == "" {
		code = contracts.StepErrorCodeInternal
	}
	out.Type, out.ErrorCode = "failed", code
	out.Message = fmt.Sprintf("step ran past its %ds timeout", job.TimeoutSec)
	if hasEffects(job.Kind) {
		out.SideEffects = *noEffects("unknown")
	}
	return out
}

// afterRestart is the report for a step the agent can't finish after a restart: its effect on
// the node is unknown.
func afterRestart(kind contracts.StepKind, reason string) steps.Outcome {
	code := contracts.StepErrorCodeInternal
	if kind == contracts.StepKindSwitchTraffic {
		code = contracts.StepErrorCodeTrafficStateUnknown
	}
	return steps.Outcome{Type: "failed", ErrorCode: code, Message: reason, SideEffects: *noEffects("unknown")}
}

// resume handles steps an earlier run left without a final event: an idempotent step still
// inside its window is run again to finish it; anything else is reported with an unknown effect.
func (a *Agent) resume(jobsCtx context.Context) {
	list, err := a.cfg.Spool.Interrupted()
	if err != nil {
		a.cfg.Log.Error("can't read interrupted jobs", "error", a.errText(err))
		return
	}
	for _, it := range list {
		job, inWindow, ref := a.cfg.Verifier.Recheck(it.RawJob)
		log := a.cfg.Log.With("jobId", it.JobID, "kind", job.Kind)
		switch {
		case a.cfg.Spool.Dropped(it.JobID):
			// The fleet no longer knows the job; record the end locally and don't run it again.
			a.finish(it.JobID, afterRestart(job.Kind, "the agent restarted during this step and the fleet no longer knows the job; it was not run again"))
		case ref != nil:
			log.Warn("interrupted job no longer passes its checks", "code", string(ref.Code), "reason", ref.Message)
			a.finish(it.JobID, afterRestart(job.Kind, fmt.Sprintf("the agent restarted during this step and the job no longer passes its checks (%s); it was not run again", ref.Code)))
		case a.isCanceled(it.JobID):
			o := afterRestart(job.Kind, "canceled by the fleet while the agent was restarting")
			o.Type, o.ErrorCode = "canceled", contracts.StepErrorCodeCanceled
			a.finish(it.JobID, o)
		case !inWindow:
			log.Warn("interrupted job's window closed while the agent was down")
			a.finish(it.JobID, afterRestart(job.Kind, "the agent restarted during this step after the job's window closed; the step's effect is unknown"))
		case job.Kind == contracts.StepKindRunSuite:
			a.finish(it.JobID, afterRestart(job.Kind, "the agent restarted during the suite; a suite is never run twice"))
		default:
			log.Info("finishing a step interrupted by a restart")
			a.sem <- struct{}{}
			a.wg.Add(1)
			go func() {
				defer a.wg.Done()
				defer func() { <-a.sem }()
				a.execute(jobsCtx, job, true)
			}()
		}
	}
}

func (a *Agent) heartbeatLoop(ctx context.Context) {
	t := time.NewTicker(a.cfg.Heartbeat)
	defer t.Stop()
	for {
		a.beat(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (a *Agent) beat(ctx context.Context) {
	hctx, cancel := context.WithTimeout(ctx, a.cfg.Heartbeat)
	defer cancel()
	n := a.Running()
	status := "ready"
	if a.isDraining() {
		status = "draining"
	} else if n > 0 {
		status = "busy"
	}
	load := a.cfg.Load1()
	if load < 0 || load != load {
		load = 0
	}
	hb := contracts.HeartbeatRequest{
		Status: status, Load1: load, Running: int64(n), AgentVersion: a.cfg.AgentVersion,
		Time: a.cfg.Now().UTC().Format(time.RFC3339Nano), Services: a.cfg.Exec.Services(hctx), Capabilities: a.cfg.Capabilities,
	}
	if hb.Services == nil {
		hb.Services = []contracts.NodeService{}
	}
	resp, err := a.cfg.Fleet.Heartbeat(hctx, hb)
	var se *fleet.StatusError
	switch {
	case errors.As(err, &se) && se.Status == http.StatusUnauthorized:
		a.setRevoked(true)
		return
	case err != nil:
		if ctx.Err() == nil {
			a.cfg.Log.Warn("heartbeat failed", "error", a.errText(err))
		}
		return
	}
	a.setRevoked(false)
	a.setDraining(resp.Drain)
	for _, id := range resp.CancelJobIDs {
		a.cfg.Log.Info("fleet canceled a job", "jobId", id)
		a.Cancel(id)
	}
	if st, err := time.Parse(time.RFC3339Nano, resp.ServerTime); err == nil {
		skew := st.Sub(a.cfg.Now())
		if (skew > 10*time.Second || skew < -10*time.Second) && a.cfg.Now().Sub(a.lastSkew) > 5*time.Minute {
			a.lastSkew = a.cfg.Now()
			a.cfg.Log.Warn("this node's clock differs from the fleet's; jobs may be refused as expired (E7.8)", "skewMs", skew.Milliseconds())
		}
	}
}

// jobGone reports that the fleet no longer knows the job (404 or 410, for example after its site
// was deleted): every event of the job, sent or not, is dropped.
func jobGone(err error) bool {
	var se *fleet.StatusError
	return errors.As(err, &se) && (se.Status == http.StatusNotFound || se.Status == http.StatusGone)
}

// dropped reports fleet answers that will never accept the batch; those events are logged and
// dropped so they don't block the job's later events. 401, 403 and 5xx are retried.
func dropped(err error) bool {
	var se *fleet.StatusError
	if !errors.As(err, &se) {
		return false
	}
	switch se.Status {
	case http.StatusBadRequest, http.StatusConflict, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return true
	}
	return false
}

func (a *Agent) sendLoop(ctx context.Context) {
	var wait time.Duration
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		if a.flush(ctx) {
			wait = 0
			select {
			case <-ctx.Done():
				return
			case <-a.cfg.Spool.Wake():
			case <-tick.C:
			}
			continue
		}
		wait = backoff(wait, a.cfg.RetryMax)
		if !sleep(ctx, wait) {
			return
		}
	}
}

// flush sends every pending event, oldest job first; it reports false when the fleet could not
// be reached, so the caller backs off.
func (a *Agent) flush(ctx context.Context) bool {
	for round := 0; round < 50; round++ {
		pending := a.cfg.Spool.Pending(200)
		if len(pending) == 0 {
			return true
		}
		for _, p := range pending {
			if ctx.Err() != nil {
				return false
			}
			last := p.Events[len(p.Events)-1].Seq
			err := a.cfg.Fleet.PostEvents(ctx, p.JobID, contracts.NodeEventBatch{Events: p.Events})
			switch {
			case err == nil:
			case jobGone(err):
				if derr := a.cfg.Spool.Drop(p.JobID); derr != nil {
					a.cfg.Log.Error("can't drop the events of a job the fleet no longer knows", "jobId", p.JobID, "error", a.errText(derr))
					return false
				}
				a.cfg.Log.Warn("the fleet no longer knows this job (its site may have been deleted); its events are dropped and not resent",
					"jobId", p.JobID, "error", a.errText(err))
				continue
			case dropped(err):
				a.cfg.Log.Error("fleet refused a job's events; they are dropped", "jobId", p.JobID, "throughSeq", last, "error", a.errText(err))
			default:
				if ctx.Err() == nil {
					a.cfg.Log.Warn("sending events failed; they stay on disk and are resent", "jobId", p.JobID, "error", a.errText(err))
				}
				return false
			}
			if err := a.cfg.Spool.Ack(p.JobID, last); err != nil {
				a.cfg.Log.Error("can't record sent events", "jobId", p.JobID, "error", a.errText(err))
				return false
			}
		}
	}
	return true
}

func (a *Agent) pruneLoop(ctx context.Context) {
	for sleep(ctx, 10*time.Minute) {
		if n, err := a.cfg.Spool.Prune(24 * time.Hour); err != nil {
			a.cfg.Log.Warn("pruning the event spool failed", "error", a.errText(err))
		} else if n > 0 {
			a.cfg.Log.Info("pruned finished jobs from the event spool", "jobs", n)
		}
	}
}
