package dispatch

import (
	"testing"

	c "nexus.local/contracts"
)

func steps() []c.Step {
	return []c.Step{
		{StepID: "s01", Phase: c.StepPhaseForward, Kind: c.StepKindPull, MaxAttempts: 3, DependsOn: []string{}},
		{StepID: "s02", Phase: c.StepPhaseForward, Kind: c.StepKindStart, MaxAttempts: 2, DependsOn: []string{"s01"}},
		{StepID: "c02", Phase: c.StepPhaseCompensate, Compensates: "s02", Kind: c.StepKindStop, MaxAttempts: 2, DependsOn: []string{}},
	}
}

func TestCheck(t *testing.T) {
	type states = map[string]c.RunStepState
	pending := states{"s01": {Status: c.StepStatusPending}, "s02": {Status: c.StepStatusPending}, "c02": {Status: c.StepStatusPending}}
	cases := []struct {
		name   string
		status c.RunStatus
		states states
		req    c.DispatchRequest
		reason string
	}{
		{"first attempt", c.RunStatusReady, pending, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 1}, ""},
		{"queued run", c.RunStatusQueued, pending, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 1}, "run_not_dispatchable"},
		{"closed run", c.RunStatusClosed, pending, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 1}, "run_not_dispatchable"},
		{"attempt zero", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 0}, "invalid_attempt"},
		{"unknown step", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"s09"}, Attempt: 1}, "unknown_step"},
		{"duplicate step", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"s01", "s01"}, Attempt: 1}, "duplicate_step"},
		{"skipped attempt", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 2}, "wrong_attempt"},
		{"repeat attempt", c.RunStatusActive, states{"s01": {Status: c.StepStatusFailed, Attempts: 1}}, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 1}, "wrong_attempt"},
		{"retry", c.RunStatusActive, states{"s01": {Status: c.StepStatusFailed, Attempts: 1}}, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 2}, ""},
		{"past maxAttempts", c.RunStatusActive, states{"s01": {Status: c.StepStatusFailed, Attempts: 3}}, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 4}, "attempts_exhausted"},
		{"in flight", c.RunStatusActive, states{"s01": {Status: c.StepStatusDispatched, Attempts: 1}}, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 2}, "step_in_flight"},
		{"running", c.RunStatusActive, states{"s01": {Status: c.StepStatusRunning, Attempts: 1}}, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 2}, "step_in_flight"},
		{"succeeded", c.RunStatusActive, states{"s01": {Status: c.StepStatusSucceeded, Attempts: 1}}, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 2}, "step_succeeded"},
		{"dependency pending", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"s02"}, Attempt: 1}, "dependencies_not_done"},
		{"dependency done", c.RunStatusActive, states{"s01": {Status: c.StepStatusSucceeded, Attempts: 1}}, c.DispatchRequest{StepIDs: []string{"s02"}, Attempt: 1}, ""},
		{"forward while canceling", c.RunStatusCanceling, pending, c.DispatchRequest{StepIDs: []string{"s01"}, Attempt: 1}, "run_canceling"},
		{"compensation while canceling", c.RunStatusCanceling, pending, c.DispatchRequest{StepIDs: []string{"c02"}, Attempt: 1}, ""},
		{"compensation while active (rollback)", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"c02"}, Attempt: 1}, ""},
		{"all or nothing", c.RunStatusActive, pending, c.DispatchRequest{StepIDs: []string{"s01", "s02"}, Attempt: 1}, "dependencies_not_done"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := Check(tc.status, steps(), tc.states, tc.req)
			switch {
			case tc.reason == "" && p != nil:
				t.Fatalf("refused: %s (%s)", p.Reason, p.Message)
			case tc.reason != "" && (p == nil || p.Reason != tc.reason):
				t.Fatalf("got %+v, want reason %s", p, tc.reason)
			}
		})
	}
}

func TestValidID(t *testing.T) {
	for id, ok := range map[string]bool{"dsp_01KEQ": true, "a-b_c": true, "": false, "a b": false, "x/y": false} {
		if ValidID(id) != ok {
			t.Errorf("ValidID(%q) != %v", id, ok)
		}
	}
}
