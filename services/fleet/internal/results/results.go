// Package results turns what a node reports about a job into the contract ToolResult, exactly
// per the classification table in packages/contracts/README.md. The fleet reports facts only;
// the orchestrator decides what happens next (D16). Nothing is ever reported as succeeded
// unless the node said so.
package results

import (
	"encoding/json"
	"fmt"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/clock"
	"nexus.local/fleet/internal/redact"
)

// Job is what the fleet knows about one dispatched attempt.
type Job struct {
	ExecutionID string
	JobID       string
	RunID       string
	SiteID      string
	TaskID      string
	StepID      string
	DispatchID  string
	NodeID      string
	Attempt     int64
	Kind        c.StepKind
	Idempotent  bool
	StartedAt   *time.Time
	DeliveredAt *time.Time
}

// Class is the status, classification and retryability of one attempt.
type Class struct {
	Status    c.ToolStatus
	Class     c.ToolClassification
	Retryable bool
	Code      c.StepErrorCode // empty on success
	// Known is false when the node sent a code outside the table; Code is then INTERNAL and
	// the classification fails closed.
	Known bool
}

// MaxOutputBytes bounds the output a result carries.
const MaxOutputBytes = 16 << 10

// Classify maps a node's terminal event type and error code to a Class.
func Classify(eventType, code string, idempotent bool) Class {
	ec := c.StepErrorCode(code)
	switch eventType {
	case "succeeded":
		return Class{Status: c.ToolStatusSucceeded, Class: c.ToolClassificationSuccess, Known: true}
	case "canceled":
		return Class{Status: c.ToolStatusCanceled, Class: c.ToolClassificationPermanentFailure, Code: c.StepErrorCodeCanceled, Known: true}
	case "failed":
		switch ec {
		case c.StepErrorCodePullFailed, c.StepErrorCodeStartFailed, c.StepErrorCodeStopFailed,
			c.StepErrorCodeSwitchFailed, c.StepErrorCodeInternal:
			return Class{Status: c.ToolStatusFailed, Class: c.ToolClassificationTransientFailure, Retryable: true, Code: ec, Known: true}
		case c.StepErrorCodeHealthCheckFailed, c.StepErrorCodeSuiteFailed, c.StepErrorCodeDigestMismatch,
			c.StepErrorCodeUnsupportedRuntime:
			return Class{Status: c.ToolStatusFailed, Class: c.ToolClassificationPermanentFailure, Code: ec, Known: true}
		case c.StepErrorCodeTrafficStateUnknown:
			return Class{Status: c.ToolStatusUnknown, Class: c.ToolClassificationUncertain, Code: ec, Known: true}
		case c.StepErrorCodeTimeout:
			// The node stopped the step at its own deadline. Not in the README table: retrying is
			// as safe as the step is idempotent.
			return Class{Status: c.ToolStatusFailed, Class: c.ToolClassificationTransientFailure, Retryable: idempotent, Code: ec, Known: true}
		}
		return Class{Status: c.ToolStatusFailed, Class: c.ToolClassificationPermanentFailure, Code: c.StepErrorCodeInternal}
	case "rejected":
		switch ec {
		case c.StepErrorCodeSignatureInvalid, c.StepErrorCodeWrongNode, c.StepErrorCodeReplayed, c.StepErrorCodeNotAllowed:
			return Class{Status: c.ToolStatusRejected, Class: c.ToolClassificationPolicyViolation, Code: ec, Known: true}
		case c.StepErrorCodeJobExpired:
			return Class{Status: c.ToolStatusRejected, Class: c.ToolClassificationTransientFailure, Retryable: true, Code: ec, Known: true}
		}
		// A node refusing a job for a reason we don't know is still a refusal: fail closed.
		return Class{Status: c.ToolStatusRejected, Class: c.ToolClassificationPolicyViolation, Code: c.StepErrorCodeInternal}
	}
	return Class{Status: c.ToolStatusUnknown, Class: c.ToolClassificationUncertain, Code: c.StepErrorCodeInternal}
}

// IsTerminal reports whether a node event type ends a job.
func IsTerminal(eventType string) bool {
	switch eventType {
	case "succeeded", "failed", "rejected", "canceled":
		return true
	}
	return false
}

// StepStatus is the RunStepState status for a tool status.
func StepStatus(s c.ToolStatus) c.StepStatus {
	switch s {
	case c.ToolStatusSucceeded:
		return c.StepStatusSucceeded
	case c.ToolStatusFailed:
		return c.StepStatusFailed
	case c.ToolStatusTimedOut:
		return c.StepStatusTimedOut
	case c.ToolStatusCanceled:
		return c.StepStatusCanceled
	case c.ToolStatusRejected:
		return c.StepStatusRejected
	}
	return c.StepStatusUnknown
}

func base(j Job, cl Class, finished time.Time) c.ToolResult {
	return c.ToolResult{
		ExecutionID: j.ExecutionID,
		Correlation: c.ToolCorrelation{
			SiteID: j.SiteID, TaskID: j.TaskID, RunID: j.RunID, StepID: j.StepID,
			Attempt: j.Attempt, DispatchID: j.DispatchID,
		},
		Tool: "fleet.step", Action: j.Kind, NodeID: j.NodeID,
		Status: cl.Status, Classification: cl.Class, Retryable: cl.Retryable,
		Output:      map[string]any{},
		SideEffects: c.SideEffects{Applied: "unknown", Reversible: j.Kind != c.StepKindRunSuite, Resources: []c.SideEffectResource{}},
		StartedAt:   clock.FormatPtr(j.StartedAt),
		FinishedAt:  clock.Format(finished),
	}
}

// FromNodeEvent builds the result of a terminal node event.
func FromNodeEvent(j Job, ev c.NodeEvent, now time.Time, r *redact.Redactor) c.ToolResult {
	cl := Classify(ev.Type, ev.ErrorCode, j.Idempotent)
	finished := now
	if t, err := clock.Parse(ev.At); err == nil {
		finished = t.Truncate(time.Millisecond)
	}
	res := base(j, cl, finished)
	res.Output = boundedOutput(ev.Output, r)
	if cl.Status != c.ToolStatusSucceeded {
		msg := r.Line(ev.Message)
		if msg == "" {
			msg = defaultMessage(cl.Code)
		}
		if r := []rune(msg); len(r) > 500 {
			msg = string(r[:500]) + "…"
		}
		te := &c.ToolError{Code: cl.Code, Message: msg}
		if !cl.Known && ev.ErrorCode != "" {
			te.Details = map[string]any{"nodeCode": r.Line(ev.ErrorCode)}
		}
		res.Error = te
	}
	res.SideEffects = sideEffects(ev.SideEffects, cl, j.Kind)
	if ev.CPUMs != nil && *ev.CPUMs > 0 {
		res.Metrics.CPUMs = *ev.CPUMs
	}
	switch {
	case ev.WallMs != nil && *ev.WallMs > 0:
		res.Metrics.WallMs = *ev.WallMs
	case j.StartedAt != nil && finished.After(*j.StartedAt):
		res.Metrics.WallMs = finished.Sub(*j.StartedAt).Milliseconds()
	}
	return res
}

func sideEffects(ns *c.NodeSideEffects, cl Class, kind c.StepKind) c.SideEffects {
	se := c.SideEffects{Applied: "unknown", Reversible: kind != c.StepKindRunSuite, Resources: []c.SideEffectResource{}}
	switch cl.Status {
	case c.ToolStatusSucceeded:
		se.Applied = "yes"
	case c.ToolStatusRejected:
		se.Applied = "no"
	}
	if ns != nil {
		switch ns.Applied {
		case "yes", "no", "unknown":
			if cl.Status != c.ToolStatusRejected {
				se.Applied = ns.Applied
			}
		}
		se.Reversible = ns.Reversible
		for i, res := range ns.Resources {
			if i >= 50 {
				break
			}
			change := res.Change
			switch change {
			case "created", "modified", "deleted", "none":
			default:
				change = "modified"
			}
			se.Resources = append(se.Resources, c.SideEffectResource{Kind: res.Kind, ID: res.ID, Change: change})
		}
	}
	if cl.Class == c.ToolClassificationUncertain {
		se.Applied = "unknown" // README: applied is unknown for every uncertain result
	}
	return se
}

func boundedOutput(out map[string]any, r *redact.Redactor) map[string]any {
	if len(out) == 0 {
		return map[string]any{}
	}
	red, _ := r.Value(map[string]any(out)).(map[string]any)
	b, err := json.Marshal(red)
	if err != nil || len(b) > MaxOutputBytes {
		return map[string]any{"truncated": true}
	}
	return red
}

// TimedOut is the result for a job with no final event by notAfter + 30 s while its node is
// online: uncertain, retryable only when the step is idempotent.
func TimedOut(j Job, now time.Time) c.ToolResult {
	cl := Class{Status: c.ToolStatusTimedOut, Class: c.ToolClassificationUncertain, Retryable: j.Idempotent, Code: c.StepErrorCodeTimeout}
	res := base(j, cl, now)
	res.Error = &c.ToolError{
		Code: c.StepErrorCodeTimeout, Message: "No final report from the node by the job's deadline.",
		Details: map[string]any{"delivered": j.DeliveredAt != nil},
	}
	return res
}

// NodeOffline is the result for a job whose node stopped heartbeating with the job outstanding.
func NodeOffline(j Job, now time.Time) c.ToolResult {
	cl := Class{Status: c.ToolStatusUnknown, Class: c.ToolClassificationUncertain, Code: c.StepErrorCodeNodeOffline}
	res := base(j, cl, now)
	res.Error = &c.ToolError{
		Code: c.StepErrorCodeNodeOffline, Message: "The node stopped sending heartbeats with this job outstanding.",
		Details: map[string]any{"delivered": j.DeliveredAt != nil},
	}
	return res
}

// Withdrawn is the result for a job canceled before any node picked it up: nothing ran.
func Withdrawn(j Job, now time.Time) c.ToolResult {
	cl := Class{Status: c.ToolStatusCanceled, Class: c.ToolClassificationPermanentFailure, Code: c.StepErrorCodeCanceled}
	res := base(j, cl, now)
	res.Error = &c.ToolError{
		Code: c.StepErrorCodeCanceled, Message: "Canceled before the node picked up the job.",
		Details: map[string]any{"delivered": false},
	}
	res.SideEffects.Applied = "no"
	return res
}

func defaultMessage(code c.StepErrorCode) string {
	if code == "" {
		return "The step did not succeed."
	}
	return fmt.Sprintf("The node reported %s.", code)
}
