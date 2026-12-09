package results

import (
	"strings"
	"testing"
	"time"

	c "nexus.local/contracts"
	"nexus.local/fleet/internal/redact"
)

var t0 = time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)

func job(kind c.StepKind, idempotent bool) Job {
	started := t0.Add(-5 * time.Second)
	return Job{
		ExecutionID: "exe_1", JobID: "job_1", RunID: "run_1", SiteID: "site-1", TaskID: "tsk_1", StepID: "s01",
		DispatchID: "dsp_1", NodeID: "nod_1", Attempt: 1, Kind: kind, Idempotent: idempotent,
		StartedAt: &started, DeliveredAt: &started,
	}
}

// TestClassifyTable is every row of the README ToolResult table.
func TestClassifyTable(t *testing.T) {
	type want struct {
		status    c.ToolStatus
		class     c.ToolClassification
		retryable bool
		code      c.StepErrorCode
	}
	cases := []struct {
		event, code string
		idempotent  bool
		want        want
	}{
		{"succeeded", "", true, want{c.ToolStatusSucceeded, c.ToolClassificationSuccess, false, ""}},
		{"failed", "PULL_FAILED", true, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, true, "PULL_FAILED"}},
		{"failed", "START_FAILED", true, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, true, "START_FAILED"}},
		{"failed", "STOP_FAILED", true, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, true, "STOP_FAILED"}},
		{"failed", "SWITCH_FAILED", true, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, true, "SWITCH_FAILED"}},
		{"failed", "INTERNAL", true, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, true, "INTERNAL"}},
		{"failed", "HEALTH_CHECK_FAILED", true, want{c.ToolStatusFailed, c.ToolClassificationPermanentFailure, false, "HEALTH_CHECK_FAILED"}},
		{"failed", "SUITE_FAILED", false, want{c.ToolStatusFailed, c.ToolClassificationPermanentFailure, false, "SUITE_FAILED"}},
		{"failed", "DIGEST_MISMATCH", true, want{c.ToolStatusFailed, c.ToolClassificationPermanentFailure, false, "DIGEST_MISMATCH"}},
		{"failed", "UNSUPPORTED_RUNTIME", true, want{c.ToolStatusFailed, c.ToolClassificationPermanentFailure, false, "UNSUPPORTED_RUNTIME"}},
		{"failed", "TRAFFIC_STATE_UNKNOWN", true, want{c.ToolStatusUnknown, c.ToolClassificationUncertain, false, "TRAFFIC_STATE_UNKNOWN"}},
		{"rejected", "SIGNATURE_INVALID", true, want{c.ToolStatusRejected, c.ToolClassificationPolicyViolation, false, "SIGNATURE_INVALID"}},
		{"rejected", "WRONG_NODE", true, want{c.ToolStatusRejected, c.ToolClassificationPolicyViolation, false, "WRONG_NODE"}},
		{"rejected", "REPLAYED", true, want{c.ToolStatusRejected, c.ToolClassificationPolicyViolation, false, "REPLAYED"}},
		{"rejected", "NOT_ALLOWED", true, want{c.ToolStatusRejected, c.ToolClassificationPolicyViolation, false, "NOT_ALLOWED"}},
		{"rejected", "JOB_EXPIRED", true, want{c.ToolStatusRejected, c.ToolClassificationTransientFailure, true, "JOB_EXPIRED"}},
		{"canceled", "", true, want{c.ToolStatusCanceled, c.ToolClassificationPermanentFailure, false, "CANCELED"}},
		// Outside the table (documented choices): fail closed.
		{"failed", "SOMETHING_NEW", true, want{c.ToolStatusFailed, c.ToolClassificationPermanentFailure, false, "INTERNAL"}},
		{"rejected", "SOMETHING_NEW", true, want{c.ToolStatusRejected, c.ToolClassificationPolicyViolation, false, "INTERNAL"}},
		{"failed", "TIMEOUT", true, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, true, "TIMEOUT"}},
		{"failed", "TIMEOUT", false, want{c.ToolStatusFailed, c.ToolClassificationTransientFailure, false, "TIMEOUT"}},
	}
	r := redact.New()
	for _, tc := range cases {
		t.Run(tc.event+"/"+tc.code, func(t *testing.T) {
			cl := Classify(tc.event, tc.code, tc.idempotent)
			if cl.Status != tc.want.status || cl.Class != tc.want.class || cl.Retryable != tc.want.retryable || cl.Code != tc.want.code {
				t.Fatalf("Classify = %+v, want %+v", cl, tc.want)
			}
			res := FromNodeEvent(job(c.StepKindStart, tc.idempotent), c.NodeEvent{Seq: 3, Type: tc.event, At: "2026-12-08T10:00:00.250Z", ErrorCode: tc.code}, t0, r)
			if res.Status != tc.want.status || res.Classification != tc.want.class || res.Retryable != tc.want.retryable {
				t.Fatalf("result %s/%s/%v", res.Status, res.Classification, res.Retryable)
			}
			switch {
			case tc.want.status == c.ToolStatusSucceeded:
				if res.Error != nil || res.SideEffects.Applied != "yes" {
					t.Errorf("success must have no error and applied=yes: %+v %+v", res.Error, res.SideEffects)
				}
			case res.Error == nil || res.Error.Code != tc.want.code || res.Error.Message == "":
				t.Errorf("error = %+v, want code %s", res.Error, tc.want.code)
			}
			if tc.want.class == c.ToolClassificationUncertain && res.SideEffects.Applied != "unknown" {
				t.Errorf("uncertain result must have applied=unknown, got %s", res.SideEffects.Applied)
			}
			if tc.want.status == c.ToolStatusRejected && res.SideEffects.Applied != "no" {
				t.Errorf("a rejected job never ran: applied=%s", res.SideEffects.Applied)
			}
			if res.FinishedAt != "2026-12-08T10:00:00.250Z" || res.StartedAt == nil {
				t.Errorf("times: started %v finished %s", res.StartedAt, res.FinishedAt)
			}
			if res.Correlation.Attempt != 1 || res.Correlation.DispatchID != "dsp_1" || res.ExecutionID != "exe_1" {
				t.Errorf("correlation lost: %+v", res.Correlation)
			}
		})
	}
	if cl := Classify("failed", "SOMETHING_NEW", true); cl.Known {
		t.Error("an unknown node code must not count as known")
	}
}

func TestSynthesisedResults(t *testing.T) {
	cases := []struct {
		name      string
		res       c.ToolResult
		status    c.ToolStatus
		class     c.ToolClassification
		retryable bool
		code      c.StepErrorCode
		applied   string
	}{
		{"timeout idempotent", TimedOut(job(c.StepKindPull, true), t0), c.ToolStatusTimedOut, c.ToolClassificationUncertain, true, c.StepErrorCodeTimeout, "unknown"},
		{"timeout not idempotent", TimedOut(job(c.StepKindRunSuite, false), t0), c.ToolStatusTimedOut, c.ToolClassificationUncertain, false, c.StepErrorCodeTimeout, "unknown"},
		{"node offline", NodeOffline(job(c.StepKindStart, true), t0), c.ToolStatusUnknown, c.ToolClassificationUncertain, false, c.StepErrorCodeNodeOffline, "unknown"},
		{"withdrawn", Withdrawn(job(c.StepKindStart, true), t0), c.ToolStatusCanceled, c.ToolClassificationPermanentFailure, false, c.StepErrorCodeCanceled, "no"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := tc.res
			if r.Status != tc.status || r.Classification != tc.class || r.Retryable != tc.retryable || r.Error == nil || r.Error.Code != tc.code {
				t.Fatalf("got %s/%s/%v/%+v", r.Status, r.Classification, r.Retryable, r.Error)
			}
			if r.SideEffects.Applied != tc.applied {
				t.Errorf("applied = %s, want %s", r.SideEffects.Applied, tc.applied)
			}
			if r.FinishedAt != "2026-12-08T10:00:00.000Z" {
				t.Errorf("finishedAt %s", r.FinishedAt)
			}
		})
	}
}

func TestNodeSideEffectsAndOutput(t *testing.T) {
	r := redact.New()
	cpu, wall := int64(120), int64(4000)
	ev := c.NodeEvent{
		Seq: 9, Type: "succeeded", At: "2026-12-08T10:00:01.000Z", CPUMs: &cpu, WallMs: &wall,
		Output: map[string]any{"instance": "checkout@2.4", "note": "password=hunter2hunter2"},
		SideEffects: &c.NodeSideEffects{Applied: "yes", Reversible: true, Resources: []c.NodeSideEffectResource{
			{Kind: "process", ID: "checkout@2.4", Change: "created"}, {Kind: "file", ID: "x", Change: "exploded"},
		}},
	}
	res := FromNodeEvent(job(c.StepKindStart, true), ev, t0, r)
	if res.Metrics.CPUMs != 120 || res.Metrics.WallMs != 4000 {
		t.Errorf("metrics %+v", res.Metrics)
	}
	if s, _ := res.Output["note"].(string); strings.Contains(s, "hunter2") {
		t.Errorf("output not redacted: %q", s)
	}
	if len(res.SideEffects.Resources) != 2 || res.SideEffects.Resources[1].Change != "modified" {
		t.Errorf("resources %+v", res.SideEffects.Resources)
	}
	// A node may not claim a refused job changed anything, nor make an uncertain result certain.
	rej := FromNodeEvent(job(c.StepKindStart, true), c.NodeEvent{Seq: 1, Type: "rejected", ErrorCode: "NOT_ALLOWED",
		SideEffects: &c.NodeSideEffects{Applied: "yes"}}, t0, r)
	if rej.SideEffects.Applied != "no" {
		t.Errorf("rejected applied=%s", rej.SideEffects.Applied)
	}
	unc := FromNodeEvent(job(c.StepKindSwitchTraffic, true), c.NodeEvent{Seq: 1, Type: "failed", ErrorCode: "TRAFFIC_STATE_UNKNOWN",
		SideEffects: &c.NodeSideEffects{Applied: "no"}}, t0, r)
	if unc.SideEffects.Applied != "unknown" {
		t.Errorf("uncertain applied=%s", unc.SideEffects.Applied)
	}
	// Each string is capped at redact.MaxLineRunes; past MaxOutputBytes in all, the output is dropped.
	one := FromNodeEvent(job(c.StepKindRunSuite, false), c.NodeEvent{Seq: 1, Type: "failed", ErrorCode: "SUITE_FAILED",
		Output: map[string]any{"tail": strings.Repeat("x", 5000)}}, t0, r).Output
	if s, _ := one["tail"].(string); len([]rune(s)) > redact.MaxLineRunes {
		t.Errorf("a long output string kept %d runes", len([]rune(s)))
	}
	big := map[string]any{}
	for i := 0; i < 40; i++ {
		big[strings.Repeat("k", i+1)] = strings.Repeat("x", 900)
	}
	if out := FromNodeEvent(job(c.StepKindRunSuite, false), c.NodeEvent{Seq: 1, Type: "failed", ErrorCode: "SUITE_FAILED", Output: big}, t0, r).Output; out["truncated"] != true || len(out) != 1 {
		t.Errorf("large output not truncated: %d keys", len(out))
	}
	long := strings.Repeat("é", 800)
	msg := FromNodeEvent(job(c.StepKindPull, true), c.NodeEvent{Seq: 1, Type: "failed", ErrorCode: "PULL_FAILED", Message: long}, t0, r).Error.Message
	if n := len([]rune(msg)); n != 501 || !strings.HasSuffix(msg, "…") {
		t.Errorf("message cut to %d runes", n)
	}
	unknown := FromNodeEvent(job(c.StepKindPull, true), c.NodeEvent{Seq: 1, Type: "failed", ErrorCode: "NEW_CODE"}, t0, r)
	if unknown.Error.Details["nodeCode"] != "NEW_CODE" {
		t.Errorf("unknown node code not kept in details: %+v", unknown.Error.Details)
	}
}

func TestStepStatus(t *testing.T) {
	cases := map[c.ToolStatus]c.StepStatus{
		c.ToolStatusSucceeded: c.StepStatusSucceeded, c.ToolStatusFailed: c.StepStatusFailed,
		c.ToolStatusTimedOut: c.StepStatusTimedOut, c.ToolStatusCanceled: c.StepStatusCanceled,
		c.ToolStatusRejected: c.StepStatusRejected, c.ToolStatusUnknown: c.StepStatusUnknown,
	}
	for in, want := range cases {
		if got := StepStatus(in); got != want {
			t.Errorf("StepStatus(%s) = %s, want %s", in, got, want)
		}
	}
	for _, ev := range []string{"succeeded", "failed", "rejected", "canceled"} {
		if !IsTerminal(ev) {
			t.Errorf("%s should be terminal", ev)
		}
	}
	for _, ev := range []string{"accepted", "started", "log", ""} {
		if IsTerminal(ev) {
			t.Errorf("%s should not be terminal", ev)
		}
	}
}
