// Approvals: plan-hash binding, any one approver, self-approval only where policy allows, never by
// an app account, idempotent repeats, expiry (E1.5, E1.7, E1.8, E2.3, E5.2, E5.3).
import type { Approval, PolicyResult } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  checkDecision,
  type DecisionCheckInput,
  mayDecide,
  parseDecisionText,
} from "../../../src/orchestrator/approvals.js";

const HASH = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const NOW = new Date("2026-12-08T10:00:00Z");

function policy(over: Partial<PolicyResult> = {}): PolicyResult {
  return {
    verdict: "needs_approval",
    rule: "production-needs-approver",
    approvers: ["acc-approver", "acc-lead"],
    selfApprovable: false,
    minApprovals: 1,
    risk: "high",
    riskFactors: [],
    blastRadius: { nodes: 2, services: ["checkout"], dependents: [], configurationItems: [] },
    reasons: [],
    rules: [],
    policyVersion: "test",
    ...over,
  };
}

function input(over: Partial<DecisionCheckInput> = {}): DecisionCheckInput {
  return {
    actor: { accountId: "acc-approver", accountType: "atlassian" },
    requester: { accountId: "acc-requester", accountType: "atlassian" },
    policy: policy(),
    plan: {
      planId: "pln_1",
      planHash: HASH,
      status: "proposed",
      expiresAt: "2026-12-08T11:00:00Z",
    },
    taskState: "awaiting_card",
    existing: [],
    request: { planId: "pln_1", planHash: HASH, decision: "approved" },
    now: NOW,
    ...over,
  };
}

const approval = (over: Partial<Approval> = {}): Approval => ({
  approvalId: "apr_1",
  siteId: "site-1",
  taskId: "tsk_1",
  planId: "pln_1",
  planHash: HASH,
  decision: "approved",
  by: "acc-approver",
  via: "card",
  note: null,
  at: NOW.toISOString(),
  ...over,
});

describe("checkDecision", () => {
  it("lets any one listed approver decide", () => {
    expect(checkDecision(input())).toEqual({ ok: true, repeat: null });
    expect(
      checkDecision(input({ actor: { accountId: "acc-lead", accountType: "atlassian" } })),
    ).toEqual({
      ok: true,
      repeat: null,
    });
  });

  it("binds the decision to the exact plan hash", () => {
    expect(
      checkDecision(input({ request: { planId: "pln_1", planHash: OTHER, decision: "approved" } })),
    ).toMatchObject({
      ok: false,
      code: "CONFLICT",
      reason: "plan_changed",
    });
  });

  it("refuses self-approval where policy says so (production)", () => {
    const self = { accountId: "acc-requester", accountType: "atlassian" as const };
    expect(checkDecision(input({ actor: self }))).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
      reason: "self_approval",
    });
    // Even when the requester is also listed as an approver.
    expect(
      checkDecision(input({ actor: self, policy: policy({ approvers: ["acc-requester"] }) })),
    ).toMatchObject({ ok: false, reason: "self_approval" });
  });

  it("allows self-approval where policy allows it, but never for an app account", () => {
    const self = { accountId: "acc-requester", accountType: "atlassian" as const };
    expect(checkDecision(input({ actor: self, policy: policy({ selfApprovable: true }) }))).toEqual(
      {
        ok: true,
        repeat: null,
      },
    );
    const app = { accountId: "acc-bot", accountType: "app" as const };
    expect(
      checkDecision(
        input({ actor: app, requester: app, policy: policy({ selfApprovable: true }) }),
      ),
    ).toMatchObject({ ok: false, reason: "self_approval" });
    expect(
      checkDecision(input({ actor: app, policy: policy({ approvers: ["acc-bot"] }) })),
    ).toMatchObject({ ok: false, code: "FORBIDDEN", reason: "not_approver" });
  });

  it("refuses accounts that are not approvers", () => {
    expect(
      checkDecision(input({ actor: { accountId: "acc-stranger", accountType: "atlassian" } })),
    ).toMatchObject({ ok: false, code: "FORBIDDEN", reason: "not_approver" });
  });

  it("returns the first decision on a repeat (idempotent, E1.7)", () => {
    const first = approval();
    expect(
      checkDecision(input({ existing: [first], plan: { ...input().plan, status: "approved" } })),
    ).toEqual({
      ok: true,
      repeat: first,
    });
  });

  it("refuses the opposite decision after one was recorded", () => {
    expect(
      checkDecision(
        input({
          existing: [approval()],
          request: { planId: "pln_1", planHash: HASH, decision: "rejected" },
        }),
      ),
    ).toMatchObject({ ok: false, code: "CONFLICT", reason: "already_decided" });
    expect(
      checkDecision(
        input({
          actor: { accountId: "acc-lead", accountType: "atlassian" },
          plan: { ...input().plan, status: "approved" },
        }),
      ),
    ).toMatchObject({ ok: false, reason: "already_decided" });
  });

  it("refuses decisions on expired plans (E1.5)", () => {
    expect(checkDecision(input({ now: new Date("2026-12-08T11:00:00Z") }))).toMatchObject({
      ok: false,
      reason: "plan_expired",
    });
    expect(checkDecision(input({ plan: { ...input().plan, status: "expired" } }))).toMatchObject({
      reason: "plan_expired",
    });
  });

  it("refuses superseded plans and tasks no longer waiting", () => {
    expect(checkDecision(input({ plan: { ...input().plan, status: "superseded" } }))).toMatchObject(
      {
        reason: "plan_changed",
      },
    );
    expect(checkDecision(input({ taskState: "running" }))).toMatchObject({ reason: "not_waiting" });
  });

  it("accepts decisions while handed off (E2.3)", () => {
    expect(checkDecision(input({ taskState: "handed_off" }))).toEqual({ ok: true, repeat: null });
    expect(checkDecision(input({ taskState: "awaiting_panel" }))).toEqual({
      ok: true,
      repeat: null,
    });
  });
});

describe("mayDecide", () => {
  it("is false for the requester when policy is not self-approvable", () => {
    expect(
      mayDecide({
        actor: { accountId: "a", accountType: "atlassian" },
        requester: { accountId: "a", accountType: "atlassian" },
        policy: policy(),
      }),
    ).toEqual({ ok: false, reason: "self_approval" });
  });
});

describe("parseDecisionText", () => {
  it.each([
    ["approve", { decision: "approved", hashPrefix: null, note: null }],
    ["Approve 1a2b3c4d", { decision: "approved", hashPrefix: "1a2b3c4d", note: null }],
    ["**approve** `1A2B3C4D`", { decision: "approved", hashPrefix: "1a2b3c4d", note: null }],
    ["approved plan 1a2b3c4d.", { decision: "approved", hashPrefix: "1a2b3c4d", note: null }],
    ["reject", { decision: "rejected", hashPrefix: null, note: null }],
    [
      "reject: not during the freeze",
      { decision: "rejected", hashPrefix: null, note: "not during the freeze" },
    ],
  ])("reads %j", (text, expected) => {
    expect(parseDecisionText(text)).toEqual(expected);
  });

  it.each(["approve this and also delete prod", "please approve", "ok", "approve 123"])(
    "does not read %j as a decision",
    (text) => {
      expect(parseDecisionText(text)).toBeNull();
    },
  );
});
