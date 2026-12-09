// Receipt drafts for the ledger tests: DEMO-1's deploy as the orchestrator would hand it over.
import type { Action } from "@nexus/contracts";
import type { ReceiptDraft } from "../../../src/ports.js";

/** A 32-byte Ed25519 seed for tests only (base64url). */
export const TEST_SEED = Buffer.alloc(32, 7).toString("base64url");
export const KEY_ID = "test-key-1";

let n = 0;
export const taskId = () => `tsk_01KEQ00000000000000000${String(++n).padStart(4, "0")}`;

export function draft(over: Partial<ReceiptDraft> = {}, action?: Action): ReceiptDraft {
  const a: Action = action ?? {
    type: "deploy",
    service: "checkout",
    version: "2.3",
    environment: "staging",
    strategy: "canary",
  };
  return {
    siteId: "site-1",
    taskId: taskId(),
    issueKey: "DEMO-1",
    issueId: "10001",
    projectKey: "DEMO",
    outcome: "succeeded",
    outcomeCertain: true,
    reason: "Deployed checkout 2.3 to staging. Health checks passed on both nodes.",
    requester: { accountId: "acct-demo-requester", accountType: "atlassian" },
    invocation: "assign",
    plan: {
      planId: "pln_01KEQ0000000000000000000P1",
      planHash: "a".repeat(64),
      actions: [a],
      summary: "Deploy checkout 2.3 to staging (canary)",
    },
    policy: {
      verdict: "needs_approval",
      rule: "policy:staging-self",
      risk: "low",
      reasons: [
        {
          text: "Staging changes can be approved by the requester.",
          code: "approver",
          source: {
            kind: "settings",
            title: "NEXUS settings",
            url: "https://example.atlassian.net/jira/apps/nexus",
          },
        },
      ],
    },
    approvals: [
      {
        by: "acct-demo-requester",
        decision: "approved",
        via: "card",
        at: "2026-12-08T14:01:00Z",
        note: null,
      },
    ],
    placement: {
      mode: "now_greenest",
      region: "eu-1",
      nodeIds: ["nod_01KEQ0000000000000000000N1", "nod_01KEQ0000000000000000000N2"],
      notBefore: "2026-12-08T14:01:00Z",
      reasons: [{ text: "eu-1 now: 380 g/kWh, versus 690 on in-1." }],
      carbon: {
        source: "electricitymaps",
        fetchedAt: "2026-12-08T13:55:00Z",
        replay: true,
        stale: false,
        available: true,
        horizonEnd: "2026-12-09T14:00:00Z",
      },
    },
    run: {
      runId: "run_01KEQ0000000000000000000R1",
      steps: [
        {
          stepId: "s01",
          kind: "pull",
          phase: "forward",
          nodeId: "nod_01KEQ0000000000000000000N1",
          label: "Pull checkout 2.3",
          status: "succeeded",
          attempts: 1,
          errorCode: null,
        },
        {
          stepId: "s02",
          kind: "health_check",
          phase: "forward",
          nodeId: "nod_01KEQ0000000000000000000N1",
          label: "Check /healthz",
          status: "succeeded",
          attempts: 1,
          errorCode: null,
        },
      ],
      startedAt: "2026-12-08T14:01:05Z",
      finishedAt: "2026-12-08T14:02:41Z",
    },
    estimates: {
      energy_kWh: 0.0012,
      est_gCO2e: 0.456,
      cost: { amount: 0.0021, currency: "USD" },
      wallSec: 96,
    },
    actuals: { cpuSec: 24, wallSec: 96, energy_kWh: 0.001, gCO2e: 0.38 },
    sources: [
      {
        kind: "issue",
        title: "DEMO-1",
        url: "https://example.atlassian.net/browse/DEMO-1",
        id: "10001",
      },
      {
        kind: "runbook",
        title: "Checkout runbook",
        url: "https://example.atlassian.net/wiki/spaces/NXDEMO/pages/2001",
        id: "2001",
      },
    ],
    engines: { planner: "rule-planner", context: "fixture", carbon: "replay:electricitymaps" },
    sample: false,
    ...over,
  };
}
