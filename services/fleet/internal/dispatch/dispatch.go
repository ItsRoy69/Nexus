// Package dispatch checks a DispatchRequest against a run's facts before any job is signed
// (C8 POST /runs/{runId}/dispatch, D16). The orchestrator decides what to run; these checks
// only refuse what can't be right: unknown steps, steps in flight, out-of-order attempts,
// attempts past the step's maxAttempts, forward steps whose dependencies haven't succeeded,
// and forward steps on a canceling run.
package dispatch

import (
	"fmt"
	"regexp"

	c "nexus.local/contracts"
)

// Problem is why a dispatch is refused (HTTP 409 with details.reason = Reason).
type Problem struct {
	Reason  string
	Message string
	StepID  string
}

func (p *Problem) Error() string { return p.Message }

// MaxAttempt is the largest attempt number a DispatchRequest may carry.
const MaxAttempt = 5

var dispatchIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)

// ValidID reports whether a dispatchId is acceptable as an idempotency key.
func ValidID(id string) bool { return dispatchIDRe.MatchString(id) }

// Check returns nil when every step in req may be dispatched now, all or nothing.
func Check(status c.RunStatus, steps []c.Step, states map[string]c.RunStepState, req c.DispatchRequest) *Problem {
	switch status {
	case c.RunStatusReady, c.RunStatusActive, c.RunStatusCanceling:
	default:
		return &Problem{Reason: "run_not_dispatchable", Message: fmt.Sprintf("the run is %s; steps can be dispatched only when it is ready, active or canceling", status)}
	}
	if req.Attempt < 1 || req.Attempt > MaxAttempt {
		return &Problem{Reason: "invalid_attempt", Message: fmt.Sprintf("attempt must be 1 to %d", MaxAttempt)}
	}
	byID := make(map[string]c.Step, len(steps))
	for _, s := range steps {
		byID[s.StepID] = s
	}
	seen := map[string]bool{}
	for _, id := range req.StepIDs {
		if seen[id] {
			return &Problem{Reason: "duplicate_step", Message: "step " + id + " is listed twice", StepID: id}
		}
		seen[id] = true
		st, ok := byID[id]
		if !ok {
			return &Problem{Reason: "unknown_step", Message: "the run has no step " + id, StepID: id}
		}
		if status == c.RunStatusCanceling && st.Phase != c.StepPhaseCompensate {
			return &Problem{Reason: "run_canceling", Message: "the run is canceling; only compensate steps may be dispatched", StepID: id}
		}
		state := states[id]
		switch state.Status {
		case c.StepStatusDispatched, c.StepStatusRunning:
			return &Problem{Reason: "step_in_flight", Message: "step " + id + " is already running", StepID: id}
		case c.StepStatusSucceeded:
			return &Problem{Reason: "step_succeeded", Message: "step " + id + " already succeeded", StepID: id}
		case c.StepStatusSkipped:
			return &Problem{Reason: "step_skipped", Message: "step " + id + " was skipped when the run closed", StepID: id}
		}
		if req.Attempt != state.Attempts+1 {
			return &Problem{
				Reason:  "wrong_attempt",
				Message: fmt.Sprintf("step %s: the next attempt is %d, not %d", id, state.Attempts+1, req.Attempt),
				StepID:  id,
			}
		}
		if req.Attempt > st.MaxAttempts {
			return &Problem{
				Reason:  "attempts_exhausted",
				Message: fmt.Sprintf("step %s allows %d attempts", id, st.MaxAttempts),
				StepID:  id,
			}
		}
		if st.Phase == c.StepPhaseForward {
			for _, dep := range st.DependsOn {
				if states[dep].Status != c.StepStatusSucceeded {
					return &Problem{Reason: "dependencies_not_done", Message: fmt.Sprintf("step %s waits for %s", id, dep), StepID: id}
				}
			}
		}
	}
	return nil
}
