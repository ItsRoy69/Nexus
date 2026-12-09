import type { IssueState } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { buildIssuePanelView, clampPollMs } from "../../src/viewmodels/issue-panel";
import { issueState, NOW_MS, PLAN_HASH, RUN_ID, receiptSummary } from "../fixtures";

const opts = { nowMs: NOW_MS, timeZone: "UTC", locale: "en-GB" };

function withPlan(patch: Partial<NonNullable<IssueState["plan"]>>, state = issueState()) {
  const plan = state.plan;
  if (!plan) throw new Error("fixture has a plan");
  return { ...state, plan: { ...plan, ...patch } };
}

describe("buildIssuePanelView", () => {
  it("shows an empty panel, with no actions, when NEXUS never saw the work item", () => {
    const view = buildIssuePanelView("DEMO-9", null, opts);
    expect(view.issueKey).toBe("DEMO-9");
    expect(view.task).toBeNull();
    expect(view.plan).toBeNull();
    expect(view.can).toEqual({ approve: false, reject: false, runNow: false, cancel: false });
    expect(view.pollAfterMs).toBe(30_000);
  });

  it("summarises a plan awaiting the viewer's approval", () => {
    const view = buildIssuePanelView("DEMO-1", issueState(), opts);
    expect(view.task?.state.text).toBe("Awaiting approval");
    expect(view.task?.terminal).toBe(false);
    const plan = view.plan;
    expect(plan?.hashShort).toBe(PLAN_HASH.slice(0, 8));
    expect(plan?.planHash).toBe(PLAN_HASH);
    expect(plan?.actions).toEqual(["Deploy checkout 2.3 to production (canary)"]);
    expect(plan?.verdict.text).toBe("Needs approval");
    expect(plan?.risk.text).toBe("Medium risk");
    expect(plan?.rules.map((r) => r.outcome.text)).toEqual(["Passed", "Applied"]);
    expect(plan?.approverText).toBe("The named approver must approve.");
    expect(plan?.blastRadius).toEqual({
      nodes: 1,
      services: ["checkout"],
      text: "1 node · 1 service",
    });
    expect(plan?.steps.map((s) => s.stepId)).toEqual(["s01", "s02", "s03", "s04"]);
    expect(plan?.rollbackSteps.map((s) => s.stepId)).toEqual(["c01"]);
    expect(plan?.rollbackRan).toBe(false);
    expect(plan?.progress).toBeNull();
    expect(plan?.placement?.mode).toBe("Now, greenest");
    expect(plan?.placement?.estimates.map((e) => e.value)).toEqual([
      "3 min",
      "4.0 Wh",
      "1.20 g CO2e",
      "$0.0021",
    ]);
    expect(plan?.placement?.carbon).toContain("replayed");
    expect(view.dataLabels.map((l) => l.text)).toEqual(["Replayed carbon data"]);
    expect(view.notices.map((n) => n.title)).toContain("Your decision is needed");
    expect(view.can.approve).toBe(true);
    expect(view.pollAfterMs).toBe(5000);
  });

  it("doesn't ask a non-approver for a decision", () => {
    const state = issueState({
      can: { approve: false, reject: false, runNow: false, cancel: false },
    });
    const view = buildIssuePanelView("DEMO-1", state, opts);
    expect(view.notices.map((n) => n.title)).not.toContain("Your decision is needed");
    expect(view.can.approve).toBe(false);
  });

  it("tracks progress over forward steps and shows rollback once it ran", () => {
    const base = issueState();
    const steps = (base.plan?.steps ?? []).map((s) => {
      if (s.stepId === "s01" || s.stepId === "s02")
        return { ...s, status: "succeeded" as const, attempts: 1 };
      if (s.stepId === "s03") return { ...s, status: "failed" as const, attempts: 3 };
      if (s.stepId === "c01") return { ...s, status: "running" as const, attempts: 1 };
      return s;
    });
    const view = buildIssuePanelView("DEMO-1", withPlan({ steps }, base), opts);
    expect(view.plan?.progress).toEqual({
      done: 2,
      total: 4,
      value: 0.5,
      text: "2 of 4 steps done",
    });
    expect(view.plan?.steps[2]?.attempts).toBe("3 attempts");
    expect(view.plan?.steps[2]?.status.text).toBe("Failed");
    expect(view.plan?.rollbackRan).toBe(true);
  });

  it("labels local and degraded data honestly", () => {
    const base = issueState();
    const placement = base.plan?.placement;
    if (!placement) throw new Error("fixture has a placement");
    const state = withPlan(
      {
        placement: {
          ...placement,
          carbon: { ...placement.carbon, available: false, replay: false, stale: true },
        },
      },
      { ...base, context: base.context ? { ...base.context, origin: "fixture" } : null },
    );
    const view = buildIssuePanelView("DEMO-1", state, opts);
    expect(view.dataLabels.map((l) => l.text)).toEqual([
      "Fixture context (local)",
      "Stale carbon data",
      "No carbon data",
    ]);
    expect(view.plan?.placement?.carbon).toBe(
      "No carbon data was available, so NEXUS placed for speed.",
    );
  });

  it("explains a scheduled run and allows run now only when the cloud says so", () => {
    const state = issueState({
      task: { ...(issueState().task as NonNullable<IssueState["task"]>), state: "scheduled" },
      run: {
        runId: RUN_ID,
        status: "scheduled",
        queuePosition: null,
        notBefore: "2026-12-08T20:30:00Z",
      },
      can: { approve: false, reject: false, runNow: true, cancel: true },
    });
    const view = buildIssuePanelView("DEMO-1", state, opts);
    const scheduled = view.notices.find((n) => n.title === "Scheduled");
    expect(scheduled?.message).toBe(
      "Scheduled for 8 Dec 2026, 20:30 UTC on eu-1. Run now skips the wait.",
    );
    expect(view.run?.status.text).toBe("Scheduled");
    expect(view.run?.notBeforeRelative).toBe("in 10 h");
    expect(view.can.runNow).toBe(true);
  });

  it("explains a queued run with its position", () => {
    const state = issueState({
      run: { runId: RUN_ID, status: "queued", queuePosition: 2, notBefore: null },
    });
    const view = buildIssuePanelView("DEMO-1", state, opts);
    expect(view.run?.queue).toBe("#2");
    expect(view.notices.find((n) => n.title === "Queued")?.message).toContain("number 2");
  });

  it("warns about an expired plan and an edited work item", () => {
    const state = withPlan({ expiresAt: "2026-12-08T09:00:00Z", editedAfterPlanning: true });
    const view = buildIssuePanelView("DEMO-1", state, opts);
    expect(view.plan?.expired).toBe(true);
    expect(view.notices.map((n) => n.title)).toEqual(
      expect.arrayContaining(["This plan expired", "The work item changed"]),
    );
  });

  it("says when context was hidden or shortened", () => {
    const base = issueState();
    const context = base.context;
    if (!context) throw new Error("fixture has context");
    const state = {
      ...base,
      context: {
        ...context,
        inaccessible: [{ ref: { kind: "page" as const, title: "Runbook" }, status: 403 }],
        truncated: true,
      },
    };
    const view = buildIssuePanelView("DEMO-1", state, opts);
    expect(view.context?.inaccessible).toEqual(["Runbook"]);
    expect(view.notices.map((n) => n.title)).toEqual(
      expect.arrayContaining(["Some context was hidden", "Context was shortened"]),
    );
  });

  it("keeps the last eight status lines and lists receipts", () => {
    const lines = Array.from({ length: 12 }, (_, i) => ({
      at: "2026-12-08T10:00:00Z",
      text: `line ${i}`,
      level: i === 11 ? ("error" as const) : ("info" as const),
    }));
    const state = issueState({ statusLines: lines, receipts: [receiptSummary({ sample: true })] });
    const view = buildIssuePanelView("DEMO-1", state, opts);
    expect(view.statusLines.map((l) => l.text)).toEqual(lines.slice(4).map((l) => l.text));
    expect(view.statusLines.at(-1)?.appearance).toBe("removed");
    expect(view.receipts[0]).toMatchObject({
      auditId: "NX-7F3K-2Q",
      summary: "deploy · checkout · 2.3 · production · eu-1",
      sample: true,
    });
  });

  it("passes ticket-derived text through untouched, as plain strings", () => {
    const raw = "<img src=x onerror=alert(1)> **bold** [link](javascript:alert(1))";
    const view = buildIssuePanelView("DEMO-1", withPlan({ summary: raw }), opts);
    expect(view.plan?.summary).toBe(raw);
  });

  it("clamps the poll interval to 2-60 s", () => {
    expect(clampPollMs(1)).toBe(2000);
    expect(clampPollMs(5)).toBe(5000);
    expect(clampPollMs(600)).toBe(60_000);
    expect(clampPollMs(Number.NaN)).toBe(5000);
  });
});
