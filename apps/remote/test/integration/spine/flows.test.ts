// Full flows on Postgres with the stub fleet and fake modules: start → plan → approval → run →
// receipt, for success, rejection, rollback, cancel and expiry, plus the failure paths that must
// fail closed (self-approval in production, revalidation, unreadable production freezes).
import { check, isTerminal, NexusError, Receipt } from "@nexus/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { StartInput, TaskRow } from "../../../src/orchestrator/types.js";
import { openTestDb, type TestDb } from "../../helpers/db.js";
import { APPROVER, createHarness, type Harness, REQUESTER, SITE, testSettings } from "./harness.js";

let db: TestDb;
let h: Harness;

beforeAll(async () => {
  db = await openTestDb({ files: ["0001_core.sql"] });
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.truncateAll();
});
afterEach(async () => {
  await h?.close();
});

async function setup(opts: Parameters<typeof createHarness>[1] = {}) {
  h = createHarness(db, opts);
  await h.service.putSettings(SITE, testSettings(), "admin");
  return h;
}

let n = 0;
const startInput = (
  text: string,
  issueKey: string,
  over: Partial<StartInput> = {},
): StartInput => ({
  siteId: SITE,
  actor: REQUESTER,
  messageId: `m-${++n}`,
  contextId: null,
  invocation: "assign",
  issueKey,
  issueId: "10001",
  text,
  a2ui: false,
  ...over,
});

async function startTask(text: string, issueKey: string): Promise<TaskRow> {
  const r = await h.service.start(startInput(text, issueKey));
  if (r.kind !== "started") throw new Error(`not started: ${r.kind}`);
  return r.snapshot.task;
}

const terminal = (t: TaskRow) => isTerminal(t.state);

async function planOf(taskId: string) {
  const s = await h.service.snapshot(SITE, taskId);
  const p = s?.plan?.plan;
  if (!p) throw new Error("no plan");
  return p;
}

async function receiptOf(taskId: string) {
  const [r] = await h.ledger.receiptsForTask(SITE, taskId);
  if (!r) throw new Error("no receipt");
  expect(check(Receipt, r)).toBe(true);
  return r;
}

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof NexusError ? `${e.code}:${String(e.details?.reason ?? "")}` : "not-nexus";
  }
}

describe("flows", () => {
  it("staging: plans, takes the requester's card approval, runs and ends with a receipt", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to staging", "OPS-1");
    expect(t.state).toBe("received");
    const waiting = await h.until(t.taskId, (x) => x.state === "awaiting_card");
    expect(waiting.statusLine).toMatch(/Reply approve to run plan [a-f0-9]{8}/);
    const plan = await planOf(t.taskId);
    expect(plan.status).toBe("proposed");
    expect(plan.steps.length).toBeGreaterThan(4);

    const approval = await h.service.decide(
      SITE,
      REQUESTER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "card",
    );
    expect(approval).toMatchObject({
      by: REQUESTER.accountId,
      via: "card",
      decision: "approved",
      planHash: plan.planHash,
    });

    const done = await h.until(t.taskId, terminal);
    expect(done.state).toBe("done");
    expect(done.outcome).toBe("succeeded");
    expect(done.statusLine).toMatch(/Audit ID NX-[0-9A-Z]{4}-[0-9A-Z]{2}\.$/);

    const r = await receiptOf(t.taskId);
    expect(r).toMatchObject({
      outcome: "succeeded",
      outcomeCertain: true,
      issueKey: "OPS-1",
      invocation: "assign",
    });
    expect(r.approvals).toEqual([
      expect.objectContaining({ by: REQUESTER.accountId, via: "card" }),
    ]);
    expect(
      r.run?.steps.filter((s) => s.phase === "forward").every((s) => s.status === "succeeded"),
    ).toBe(true);
    expect(
      r.run?.steps.filter((s) => s.phase === "compensate").every((s) => s.status === "skipped"),
    ).toBe(true);
    expect(r.engines).toEqual({
      planner: "rule-planner",
      context: "fixture",
      carbon: "replay:fake (ecoroute stub)",
    });
    expect(done.receiptId).toBe(r.receiptId);

    const comments = await h.jira.localComments(SITE, "OPS-1");
    expect(comments.map((c) => c.dedupeKey)).toEqual([`receipt:${r.receiptId}`]);
    // A repeated approval returns the first one (E1.7).
    expect(
      await h.service.decide(
        SITE,
        REQUESTER,
        { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
        "panel",
      ),
    ).toEqual(approval);
  });

  it("production: refuses self-approval, posts the approval request, runs on a named approver", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to production", "OPS-2");
    await h.until(t.taskId, (x) => x.state === "awaiting_panel");
    const plan = await planOf(t.taskId);
    expect(plan.policy).toMatchObject({ approvers: [APPROVER.accountId], selfApprovable: false });
    await h.comment("OPS-2", "approval_request");
    expect((await h.jira.localComments(SITE, "OPS-2")).map((c) => c.kind)).toEqual([
      "approval_request",
    ]);

    const req = { planId: plan.planId, planHash: plan.planHash, decision: "approved" as const };
    expect(await codeOf(h.service.decide(SITE, REQUESTER, req, "panel"))).toBe(
      "FORBIDDEN:self_approval",
    );
    expect(
      await codeOf(h.service.decide(SITE, APPROVER, { ...req, planHash: "0".repeat(64) }, "panel")),
    ).toBe("CONFLICT:plan_changed");
    await h.service.decide(SITE, APPROVER, req, "panel");
    const done = await h.until(t.taskId, terminal);
    expect(done.state).toBe("done");
    const r = await receiptOf(t.taskId);
    expect(r.approvals.map((a) => a.by)).toEqual([APPROVER.accountId]);
    expect(
      await codeOf(h.service.decide(SITE, APPROVER, { ...req, decision: "rejected" }, "panel")),
    ).toBe("CONFLICT:already_decided");
  });

  it("an approver's rejection ends the task rejected, with the reason on the receipt", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to production", "OPS-3");
    await h.until(t.taskId, (x) => x.state === "awaiting_panel");
    const plan = await planOf(t.taskId);
    await h.service.decide(
      SITE,
      APPROVER,
      {
        planId: plan.planId,
        planHash: plan.planHash,
        decision: "rejected",
        note: "Not during the sale.",
      },
      "panel",
    );
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("rejected");
    const r = await receiptOf(t.taskId);
    expect(r).toMatchObject({
      outcome: "rejected",
      reason: "Rejected by an approver: Not during the sale.",
      run: null,
    });
    expect((await planOf(t.taskId)).status).toBe("rejected");
    expect(h.fleet).toBeDefined();
  });

  it("rolls back when the canary's health check fails (DEMO-6) and ends failed", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.4 to staging", "OPS-4");
    await h.until(t.taskId, (x) => x.state === "awaiting_card");
    const plan = await planOf(t.taskId);
    await h.service.decide(
      SITE,
      REQUESTER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "card",
    );
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("failed");
    expect(end.outcome).toBe("rolled_back");
    const r = await receiptOf(t.taskId);
    expect(r.outcome).toBe("rolled_back");
    expect(r.reason).toMatch(/HEALTH_CHECK_FAILED.*Rolled back\./);
    const steps = new Map(r.run?.steps.map((s) => [s.stepId, s]));
    const health = r.run?.steps.find((s) => s.kind === "health_check" && s.status === "failed");
    expect(health?.errorCode).toBe("HEALTH_CHECK_FAILED");
    const undo =
      r.run?.steps.filter((s) => s.phase === "compensate" && s.status === "succeeded") ?? [];
    expect(undo.length).toBeGreaterThan(0);
    expect(steps.size).toBeGreaterThan(0);
    const lines = (await h.service.snapshot(SITE, t.taskId))?.statusLines.map((l) => l.text) ?? [];
    expect(lines.some((l) => l.includes("Rolling back"))).toBe(true);
  });

  it("cancels a running task: undoes what applied and ends canceled", async () => {
    await setup({ stepDelayMs: 40 });
    const t = await startTask("Deploy checkout 2.3 to staging", "OPS-5");
    await h.until(t.taskId, (x) => x.state === "awaiting_card");
    const plan = await planOf(t.taskId);
    await h.service.decide(
      SITE,
      REQUESTER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "card",
    );
    await h.until(
      t.taskId,
      (x) => x.state === "running" && /^Done: Start/.test(x.statusLine),
      15_000,
    );
    const s = await h.service.cancel(SITE, t.taskId, REQUESTER, "Changed my mind.");
    expect(s.task.cancelRequested).toBe(true);
    // Repeating the cancel is harmless.
    await h.service.cancel(SITE, t.taskId, REQUESTER, "Changed my mind.");
    const end = await h.until(t.taskId, terminal, 15_000);
    expect(end.state).toBe("canceled");
    const r = await receiptOf(t.taskId);
    expect(r.outcome).toBe("canceled");
    expect(r.run?.steps.some((x) => x.phase === "compensate" && x.status === "succeeded")).toBe(
      true,
    );
    expect(await codeOf(h.service.cancel(SITE, t.taskId, REQUESTER, null))).toBe(
      "CONFLICT:finished",
    );
  });

  it("cancels before anything runs, refusing strangers", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to production", "OPS-6");
    await h.until(t.taskId, (x) => x.state === "awaiting_panel");
    expect(
      await codeOf(
        h.service.cancel(
          SITE,
          t.taskId,
          { accountId: "acc-stranger", accountType: "atlassian" },
          null,
        ),
      ),
    ).toBe("FORBIDDEN:");
    await h.service.cancel(SITE, t.taskId, APPROVER, null);
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("canceled");
    expect((await receiptOf(t.taskId)).run).toBeNull();
  });

  it("expires an undecided plan (E1.5) and refuses a late approval", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to staging", "OPS-7");
    await h.until(t.taskId, (x) => x.state === "awaiting_card");
    const plan = await planOf(t.taskId);
    h.advance(3601);
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("expired");
    expect((await receiptOf(t.taskId)).outcome).toBe("expired");
    expect(
      await codeOf(
        h.service.decide(
          SITE,
          REQUESTER,
          { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
          "card",
        ),
      ),
    ).toBe("CONFLICT:plan_expired");
  });

  it("hands off after handoffAfterSec and still accepts the decision (E2.3)", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to staging", "OPS-8");
    await h.until(t.taskId, (x) => x.state === "awaiting_card");
    h.advance(2701);
    await h.until(t.taskId, (x) => x.state === "handed_off");
    const plan = await planOf(t.taskId);
    await h.service.decide(
      SITE,
      REQUESTER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "panel",
    );
    expect((await h.until(t.taskId, terminal)).state).toBe("done");
  });

  it("fails closed when policy refuses the plan at revalidation, before anything runs", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to production", "OPS-9");
    await h.until(t.taskId, (x) => x.state === "awaiting_panel");
    const plan = await planOf(t.taskId);
    h.knobs.denyOnRecheck = true;
    await h.service.decide(
      SITE,
      APPROVER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "panel",
    );
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("rejected");
    const r = await receiptOf(t.taskId);
    expect(r).toMatchObject({ outcome: "rejected", run: null });
    expect(r.reason).toContain("change freeze");
  });

  it("fails closed when production freezes can't be re-read", async () => {
    await setup();
    const t = await startTask("Deploy checkout 2.3 to production", "OPS-10");
    await h.until(t.taskId, (x) => x.state === "awaiting_panel");
    const plan = await planOf(t.taskId);
    h.knobs.freezesReadable = false;
    await h.service.decide(
      SITE,
      APPROVER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "panel",
    );
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("rejected");
    expect((await receiptOf(t.taskId)).reason).toMatch(/couldn't re-check the change freezes/);
  });

  it("schedules for a greener window and starts early on request", async () => {
    await setup({ knobs: { startInSec: 3 * 3600 } });
    const t = await startTask("Deploy checkout 2.3 to staging", "OPS-11");
    await h.until(t.taskId, (x) => x.state === "awaiting_card");
    const plan = await planOf(t.taskId);
    await h.service.decide(
      SITE,
      REQUESTER,
      { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
      "card",
    );
    const scheduled = await h.until(t.taskId, (x) => x.state === "scheduled");
    expect(scheduled.statusLine).toMatch(/^Scheduled for/);
    expect(
      await codeOf(
        h.service.startNow(
          SITE,
          scheduled.runId as string,
          { accountId: "acc-stranger", accountType: "atlassian" },
          false,
        ),
      ),
    ).toBe("FORBIDDEN:");
    await h.service.startNow(SITE, scheduled.runId as string, REQUESTER, false);
    expect((await h.until(t.taskId, terminal)).state).toBe("done");
  });

  it("ends policy denials and unsupported requests rejected with a receipt, never running", async () => {
    await setup();
    const t = await startTask("Please drop the database", "OPS-12");
    const end = await h.until(t.taskId, terminal);
    expect(end.state).toBe("rejected");
    expect((await receiptOf(t.taskId)).outcome).toBe("rejected");

    h.knobs.policy = "deny";
    const d = await startTask("Deploy checkout 2.3 to staging", "OPS-13");
    expect((await h.until(d.taskId, terminal)).state).toBe("rejected");
  });

  it("asks a clarifying question and continues with the requester's answer", async () => {
    await setup();
    const t = await startTask("Ship the thing", "OPS-14");
    const q = await h.until(t.taskId, (x) => x.state === "clarifying");
    expect(q.statusLine).toContain("Which service and version");
    const other = await h.service.reply({
      siteId: SITE,
      actor: APPROVER,
      contextId: q.contextId,
      taskId: q.taskId,
      messageId: "m-other",
      text: "deploy checkout 2.3 to staging",
      invocation: "chat",
      issueKey: null,
      issueId: null,
      decision: null,
      a2ui: false,
    });
    expect(other).toMatchObject({
      kind: "message",
      text: expect.stringContaining("Only the person who asked"),
    });
    await h.service.reply({
      siteId: SITE,
      actor: REQUESTER,
      contextId: q.contextId,
      taskId: q.taskId,
      messageId: "m-answer",
      text: "Deploy checkout 2.3 to staging",
      invocation: "chat",
      issueKey: null,
      issueId: null,
      decision: null,
      a2ui: false,
    });
    await h.until(t.taskId, (x) => x.state === "awaiting_card");
  });
});
