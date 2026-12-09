// C2 contract: every README route exists, and responses (success and error) match the contract
// schemas. Uses an in-memory orchestrator double and the labelled stub fleet; no database.
import { fileURLToPath } from "node:url";
import {
  type Approval,
  ApprovalRequest,
  check,
  EnrolmentTokenResponse,
  ErrorBody,
  IssueState,
  NexusError,
  NodeInfo,
  newId,
  type Plan,
  type PolicyResult,
  Receipt,
  SiteSettings,
  TaskSummary,
} from "@nexus/contracts";
import { mintTestToken, planHash } from "@nexus/contracts/crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthenticator } from "../../../src/auth/authenticate.js";
import { FakeFleet } from "../../../src/fleet-client/fake.js";
import { createServer } from "../../../src/http/server.js";
import { TokenLeases } from "../../../src/orchestrator/leases.js";
import { buildReceiptDraft } from "../../../src/orchestrator/receipts.js";
import { defaultSettings } from "../../../src/orchestrator/settings.js";
import {
  type Orchestrator,
  type PlanRow,
  silentLogger,
  type TaskSnapshot,
} from "../../../src/orchestrator/types.js";
import { issueState, taskSummary } from "../../../src/orchestrator/views.js";
import { PANEL, registerPanel } from "../../../src/panel/routes.js";
import { MemoryJira, MemoryLedger } from "../../integration/spine/harness.js";
import {
  canarySteps,
  NODE_A,
  NODE_B,
  pendingRows,
  runRow,
  taskRow,
} from "../../unit/spine/fixtures.js";

const SECRET = "contract-secret-0123456789";
const exp = Math.floor(Date.now() / 1000) + 600;
const bearer = (siteId: string, accountId: string, admin = false) =>
  `Bearer ${mintTestToken(SECRET, { siteId, accountId, accountType: "atlassian", exp, admin })}`;
const DEMO_DIR = fileURLToPath(new URL("../../../../../demo", import.meta.url));

const SITE = "site-1";
const action = {
  type: "deploy" as const,
  service: "checkout",
  version: "2.3",
  environment: "production",
  strategy: "canary" as const,
};
const steps = canarySteps();
const chosen = { region: "eu-1", nodeIds: [NODE_A, NODE_B], notBefore: "2026-12-08T10:00:00Z" };
const policy: PolicyResult = {
  verdict: "needs_approval",
  rule: "production-named-approver",
  approvers: ["acc-approver"],
  selfApprovable: false,
  minApprovals: 1,
  risk: "high",
  riskFactors: [{ factor: "production", detail: "Production change." }],
  blastRadius: { nodes: 2, services: ["checkout"], dependents: [], configurationItems: [] },
  reasons: [{ text: "Production needs a named approver who is not the requester." }],
  rules: [
    { rule: "production-named-approver", outcome: "applied", detail: "acc-approver decides." },
  ],
  policyVersion: "1",
};
const plan: Plan = {
  planId: "pln_01JZ00000000000000000000P1",
  taskId: "tsk_01JZ00000000000000000000T1",
  siteId: SITE,
  issueKey: "OPS-142",
  actions: [action],
  steps,
  chosen,
  placement: {
    feasible: true,
    mode: "now_greenest",
    chosen,
    ranked: [],
    reasons: [{ text: "eu-1 is cleanest now." }],
    estimates: {
      wallSec: 90,
      cpuSec: 30,
      energy_kWh: 0.002,
      est_gCO2e: 0.6,
      cost: { amount: 0.01, currency: "USD" },
    },
    savingsVsNow: null,
    carbon: {
      source: "replay",
      fetchedAt: "2026-12-08T09:00:00Z",
      replay: true,
      stale: false,
      available: true,
      horizonEnd: null,
    },
    engine: "ecoroute",
  },
  policy,
  planHash: planHash([action], steps, chosen),
  summary: "Deploy checkout 2.3 to production.",
  reasons: [{ text: "The work item asks for this deploy." }],
  status: "proposed",
  createdAt: "2026-12-08T10:00:00Z",
  expiresAt: "2026-12-09T10:00:00Z",
  contextUpdatedAt: null,
  supersedes: null,
};
const planRow: PlanRow = {
  plan,
  extras: {
    environment: "production",
    services: [],
    healthChecks: [],
    nodes: [
      { nodeId: NODE_A, name: "eu-1-a", region: "eu-1", idleW: 40, maxW: 120 },
      { nodeId: NODE_B, name: "eu-1-b", region: "eu-1", idleW: 40, maxW: 120 },
    ],
    intensity_gPerKWh: 300,
    plannerEngine: "rule-planner",
    contextEngine: "fixture",
  },
};
const task = taskRow({
  state: "awaiting_panel",
  planId: plan.planId,
  statusLine: "Waiting for a named approver.",
});

function fakeOrchestrator(): Orchestrator {
  const settings = new Map<string, SiteSettings>();
  const approvals: Approval[] = [];
  const snapshot = (): TaskSnapshot => ({
    task,
    plan: planRow,
    approvals,
    receipt: null,
    context: null,
    statusLines: [],
  });
  return {
    start: vi.fn(),
    reply: vi.fn(),
    snapshot: async (siteId) => (siteId === SITE ? snapshot() : null),
    cancel: async (siteId, taskId) => {
      if (siteId !== SITE || taskId !== task.taskId)
        throw new NexusError("NOT_FOUND", "There is no such task.");
      return snapshot();
    },
    decide: async (siteId, actor, req) => {
      if (siteId !== SITE || req.planId !== plan.planId)
        throw new NexusError("NOT_FOUND", "There is no such plan.");
      if (req.planHash !== plan.planHash)
        throw new NexusError("CONFLICT", "This plan changed.", {
          details: { reason: "plan_changed" },
        });
      const a: Approval = {
        approvalId: newId("apr"),
        siteId,
        taskId: task.taskId,
        planId: plan.planId,
        planHash: plan.planHash,
        decision: req.decision,
        by: actor.accountId,
        via: "panel",
        note: req.note ?? null,
        at: "2026-12-08T10:05:00Z",
      };
      approvals.push(a);
      return a;
    },
    startNow: async () => {
      throw new NexusError("CONFLICT", "This run isn't waiting for a scheduled time.", {
        details: { reason: "not_scheduled" },
      });
    },
    issueState: async (siteId, issueKey, actor, admin) =>
      siteId === SITE && issueKey === "OPS-142"
        ? issueState({
            issueKey,
            task,
            plan: planRow,
            run: runRow({ fleetStatus: "creating" }),
            rows: pendingRows(steps),
            approvals,
            receipts: [],
            context: null,
            statusLines: [{ at: "2026-12-08T10:00:00Z", level: "info", text: "Planning." }],
            actor,
            admin,
            now: new Date("2026-12-08T10:00:00Z"),
          })
        : null,
    listTasks: async (siteId) => ({
      items: siteId === SITE ? [taskSummary(task, planRow)] : [],
      nextCursor: null,
    }),
    getSettings: async (siteId) => settings.get(siteId) ?? defaultSettings(),
    putSettings: async (siteId, s) => {
      const current = settings.get(siteId)?.version ?? 0;
      if (s.version !== current)
        throw new NexusError("CONFLICT", "Stale.", {
          details: { reason: "stale_version", version: current },
        });
      const saved = { ...s, version: current + 1 };
      settings.set(siteId, saved);
      return saved;
    },
    ingestRunEvent: vi.fn(),
    recordLifecycle: vi.fn(),
    deleteSite: vi.fn(),
  };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function setup(opts: { testMode?: boolean; fleetDown?: boolean } = {}) {
  const app = createServer({ logLevel: "silent", logger: false });
  apps.push(app);
  const fleet = new FakeFleet({ emit: () => {}, stepDelayMs: 1 });
  if (opts.fleetDown) {
    fleet.getNodes = async () => {
      throw new NexusError("UPSTREAM", "The fleet could not be reached (nodes)", {
        retryable: true,
      });
    };
  }
  const ledger = new MemoryLedger();
  registerPanel(app, {
    auth: createAuthenticator({
      testMode: true,
      testTokenSecret: SECRET,
      fit: null,
      identity: { myself: vi.fn(), isJiraAdmin: vi.fn() },
    }),
    orchestrator: fakeOrchestrator(),
    fleet,
    ledger,
    jira: new MemoryJira(),
    leases: new TokenLeases(),
    drain: async () => {},
    testMode: opts.testMode ?? true,
    demoDir: DEMO_DIR,
    clock: () => new Date("2026-12-08T10:00:00Z"),
    log: silentLogger,
  });
  return { app, ledger };
}

const README_ROUTES: [string, string][] = [
  ["GET", "/issues/:issueKey"],
  ["POST", "/approvals"],
  ["POST", "/runs/:runId/start-now"],
  ["POST", "/tasks/:taskId/cancel"],
  ["GET", "/tasks"],
  ["GET", "/settings"],
  ["PUT", "/settings"],
  ["GET", "/nodes"],
  ["POST", "/nodes/enrolment-tokens"],
  ["POST", "/sandbox/attach"],
  ["POST", "/demo/attach"],
  ["GET", "/receipts/:receiptId"],
  ["GET", "/deployments"],
  ["GET", "/rollup"],
  ["GET", "/feed"],
  ["GET", "/ledger/verify"],
  ["GET", "/outbox"],
  ["POST", "/outbox/ack"],
];

describe("C2 panel contract", () => {
  it("registers every route in the README table", async () => {
    const { app } = setup();
    await app.ready();
    for (const [method, path] of README_ROUTES) {
      expect(
        app.hasRoute({ method: method as "GET", url: `${PANEL}${path}` }),
        `${method} ${path}`,
      ).toBe(true);
    }
  });

  it("answers with contract shapes", async () => {
    const { app } = setup();
    const me = bearer(SITE, "acc-approver");
    const issue = await app.inject({
      method: "GET",
      url: `${PANEL}/issues/OPS-142`,
      headers: { authorization: me },
    });
    expect(issue.statusCode).toBe(200);
    expect(check(IssueState, issue.json())).toBe(true);
    expect(issue.json().run.status).toBe("queued");

    const tasks = (
      await app.inject({
        method: "GET",
        url: `${PANEL}/tasks?state=awaiting_panel`,
        headers: { authorization: me },
      })
    ).json();
    expect(tasks.items.every((t: unknown) => check(TaskSummary, t))).toBe(true);

    // The cancel body may only carry a reason (an acting account in the body is refused).
    for (const payload of [
      { reason: "Not now.", by: "acc-approver" },
      { reason: 7 },
      ["Not now."],
    ]) {
      const bad = await app.inject({
        method: "POST",
        url: `${PANEL}/tasks/${task.taskId}/cancel`,
        headers: { authorization: me },
        payload,
      });
      expect(bad.statusCode).toBe(400);
      expect(check(ErrorBody, bad.json())).toBe(true);
    }
    const cancel = await app.inject({
      method: "POST",
      url: `${PANEL}/tasks/${task.taskId}/cancel`,
      headers: { authorization: me },
      payload: { reason: "Not now." },
    });
    expect(check(TaskSummary, cancel.json())).toBe(true);

    const req: ApprovalRequest = {
      planId: plan.planId,
      planHash: plan.planHash,
      decision: "approved",
    };
    expect(check(ApprovalRequest, req)).toBe(true);
    const approval = await app.inject({
      method: "POST",
      url: `${PANEL}/approvals`,
      headers: { authorization: me },
      payload: req,
    });
    expect(approval.json()).toMatchObject({ by: "acc-approver", via: "panel" });

    const nodes = (
      await app.inject({ method: "GET", url: `${PANEL}/nodes`, headers: { authorization: me } })
    ).json();
    expect(nodes.items.length).toBeGreaterThan(0);
    expect(nodes.items.every((n: unknown) => check(NodeInfo, n))).toBe(true);

    const token = await app.inject({
      method: "POST",
      url: `${PANEL}/nodes/enrolment-tokens`,
      headers: { authorization: bearer(SITE, "acc-admin", true) },
      payload: { ttlSec: 600, region: "eu-1", gridZone: "DE", environments: ["staging"] },
    });
    expect(check(EnrolmentTokenResponse, token.json())).toBe(true);

    const settings = (
      await app.inject({ method: "GET", url: `${PANEL}/settings`, headers: { authorization: me } })
    ).json();
    expect(check(SiteSettings, settings)).toBe(true);
  });

  it("answers every failure with an ErrorBody and the README status", async () => {
    const { app } = setup();
    const me = bearer(SITE, "acc-approver");
    const cases: [Promise<{ statusCode: number; json(): unknown }>, number][] = [
      [app.inject({ method: "GET", url: `${PANEL}/settings` }), 401],
      [
        app.inject({
          method: "GET",
          url: `${PANEL}/issues/not-a-key`,
          headers: { authorization: me },
        }),
        400,
      ],
      [
        app.inject({ method: "GET", url: `${PANEL}/issues/OPS-9`, headers: { authorization: me } }),
        404,
      ],
      [
        app.inject({
          method: "POST",
          url: `${PANEL}/approvals`,
          headers: { authorization: me },
          payload: { planId: plan.planId, planHash: "0".repeat(64), decision: "approved" },
        }),
        409,
      ],
      [
        app.inject({
          method: "POST",
          url: `${PANEL}/approvals`,
          headers: { authorization: me },
          payload: { planId: plan.planId, decision: "maybe" },
        }),
        400,
      ],
      [
        app.inject({
          method: "POST",
          url: `${PANEL}/runs/${newId("run")}/start-now`,
          headers: { authorization: me },
        }),
        409,
      ],
      [
        app.inject({
          method: "POST",
          url: `${PANEL}/runs/../start-now`,
          headers: { authorization: me },
        }),
        404,
      ],
      [
        app.inject({
          method: "PUT",
          url: `${PANEL}/settings`,
          headers: { authorization: me },
          payload: defaultSettings(),
        }),
        403,
      ],
      [
        app.inject({
          method: "POST",
          url: `${PANEL}/nodes/enrolment-tokens`,
          headers: { authorization: me },
          payload: {},
        }),
        403,
      ],
      [
        app.inject({
          method: "GET",
          url: `${PANEL}/receipts/${newId("rcp")}`,
          headers: { authorization: me },
        }),
        404,
      ],
      [
        app.inject({
          method: "GET",
          url: `${PANEL}/tasks?limit=999`,
          headers: { authorization: me },
        }),
        400,
      ],
      [app.inject({ method: "GET", url: `${PANEL}/rollup`, headers: { authorization: me } }), 400],
      [
        app.inject({
          method: "POST",
          url: `${PANEL}/demo/attach`,
          headers: { authorization: me },
          payload: { projectKey: "DEMO", approverAccountId: "acc-approver" },
        }),
        403,
      ],
    ];
    for (const [p, status] of cases) {
      const res = await p;
      expect(res.statusCode).toBe(status);
      expect(check(ErrorBody, res.json())).toBe(true);
    }
    const stale = await app.inject({
      method: "PUT",
      url: `${PANEL}/settings`,
      headers: { authorization: bearer(SITE, "acc-admin", true) },
      payload: { ...defaultSettings(), version: 7 },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { details: unknown } }).error.details).toMatchObject({
      reason: "stale_version",
    });
  });

  it("authenticates first: a missing or wrongly signed token is 401 whatever else is wrong", async () => {
    const { app } = setup();
    const forged = `Bearer ${mintTestToken("another-secret-0123456789", { siteId: SITE, accountId: "acc-1", accountType: "atlassian", exp, admin: true })}`;
    const calls = [
      { method: "GET" as const, url: `${PANEL}/issues/OPS-142` },
      { method: "GET" as const, url: `${PANEL}/issues/not-a-key` },
      { method: "GET" as const, url: `${PANEL}/receipts/not-an-id` },
      {
        method: "POST" as const,
        url: `${PANEL}/approvals`,
        payload: "{broken",
        headers: { "content-type": "application/json" },
      },
      { method: "PUT" as const, url: `${PANEL}/settings`, payload: { nonsense: true } },
      { method: "GET" as const, url: `${PANEL}/test/comments?issueKey=OPS-142` },
    ];
    for (const c of calls) {
      for (const authorization of [undefined, forged]) {
        const res = await app.inject({
          ...c,
          headers: { ...(c.headers ?? {}), ...(authorization ? { authorization } : {}) },
        });
        expect(res.statusCode, `${c.method} ${c.url}`).toBe(401);
        expect(check(ErrorBody, res.json())).toBe(true);
      }
    }
  });

  it("filters deployments by validated UTC timestamps, with no filter required", async () => {
    const { app, ledger } = setup();
    const spy = vi.spyOn(ledger, "listDeployments");
    const me = bearer(SITE, "acc-1");
    const newest = await app.inject({
      method: "GET",
      url: `${PANEL}/deployments?limit=1`,
      headers: { authorization: me },
    });
    expect(newest.statusCode).toBe(200);
    expect(spy).toHaveBeenLastCalledWith(SITE, {}, { limit: 1, cursor: null });
    const ranged = await app.inject({
      method: "GET",
      url: `${PANEL}/deployments?from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00.000Z&outcome=succeeded&environment=staging`,
      headers: { authorization: me },
    });
    expect(ranged.statusCode).toBe(200);
    expect(spy).toHaveBeenLastCalledWith(
      SITE,
      {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-08T00:00:00.000Z",
        outcome: "succeeded",
        environment: "staging",
      },
      { limit: 50, cursor: null },
    );
    for (const bad of [
      "from=2026-12-01",
      "to=2026-12-01T00:00:00+05:30",
      "from=2026-12-08T00:00:00Z&to=2026-12-01T00:00:00Z",
      "outcome=exploded",
      "service=Bad Name",
    ]) {
      const res = await app.inject({
        method: "GET",
        url: `${PANEL}/deployments?${bad}`,
        headers: { authorization: me },
      });
      expect(res.statusCode, bad).toBe(400);
    }
  });

  it("answers 502 for nodes when the fleet is down", async () => {
    const { app } = setup({ fleetDown: true });
    const res = await app.inject({
      method: "GET",
      url: `${PANEL}/nodes`,
      headers: { authorization: bearer(SITE, "acc-1") },
    });
    expect(res.statusCode).toBe(502);
    expect(check(ErrorBody, res.json())).toBe(true);
  });

  it("never lets another site see or act on this site's IDs (E12.2)", async () => {
    const { app, ledger } = setup();
    const other = bearer("site-2", "acc-approver", true);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${PANEL}/issues/OPS-142`,
          headers: { authorization: other },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${PANEL}/tasks/${task.taskId}/cancel`,
          headers: { authorization: other },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${PANEL}/approvals`,
          headers: { authorization: other },
          payload: { planId: plan.planId, planHash: plan.planHash, decision: "approved" },
        })
      ).statusCode,
    ).toBe(404);
    const saved = await ledger.saveReceipt(
      buildReceiptDraft({
        task,
        pending: {
          state: "canceled",
          outcome: "canceled",
          reason: "Canceled on request.",
          outcomeCertain: true,
          statusLine: "Canceled.",
        },
        plan: planRow,
        approvals: [],
        run: null,
        rows: new Map(),
        context: null,
        engines: { planner: "rule-planner", context: "fixture", carbon: "replay:replay" },
      }),
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${PANEL}/receipts/${saved.receiptId}`,
          headers: { authorization: bearer(SITE, "acc-1") },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${PANEL}/receipts/${saved.receiptId}`,
          headers: { authorization: other },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("serves the local Jira sink only in test mode", async () => {
    const on = setup();
    expect(
      (
        await on.app.inject({
          method: "GET",
          url: `${PANEL}/test/comments?issueKey=OPS-142`,
          headers: { authorization: bearer(SITE, "acc-1") },
        })
      ).json(),
    ).toEqual({ items: [] });
    const off = setup({ testMode: false });
    expect(
      (
        await off.app.inject({
          method: "GET",
          url: `${PANEL}/test/comments?issueKey=OPS-142`,
          headers: { authorization: bearer(SITE, "acc-1") },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("attaches the demo pack as valid SiteSettings with the demo approver", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: `${PANEL}/demo/attach`,
      headers: { authorization: bearer(SITE, "acc-admin", true) },
      payload: { projectKey: "DEMO", approverAccountId: "acc-demo-approver" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(check(SiteSettings, body.settings)).toBe(true);
    expect(body.settings.demo).toEqual({
      projectKey: "DEMO",
      approverAccountId: "acc-demo-approver",
    });
    expect(JSON.stringify(body.settings)).not.toContain("{{approver}}");
    expect(body.settings.sandbox.attached).toBe(true);
    expect(body.nodes.every((n: unknown) => check(NodeInfo, n))).toBe(true);
    // Safe to repeat.
    const again = await app.inject({
      method: "POST",
      url: `${PANEL}/demo/attach`,
      headers: { authorization: bearer(SITE, "acc-admin", true) },
      payload: { projectKey: "DEMO", approverAccountId: "acc-demo-approver" },
    });
    expect(again.statusCode).toBe(200);
  });
});

describe("receipt drafts", () => {
  const ledger = new MemoryLedger();
  it.each([
    [
      "succeeded",
      "done",
      runRow({
        outcome: "succeeded",
        startedAt: "2026-12-08T10:00:01Z",
        finishedAt: "2026-12-08T10:01:31Z",
        cpuMs: 30_000,
      }),
    ],
    [
      "rolled_back",
      "failed",
      runRow({
        outcome: "rolled_back",
        startedAt: "2026-12-08T10:00:01Z",
        finishedAt: "2026-12-08T10:01:00Z",
      }),
    ],
    ["rejected", "rejected", null],
    ["expired", "expired", null],
  ] as const)("a %s draft becomes a valid Receipt", async (outcome, state, run) => {
    const draft = buildReceiptDraft({
      task: taskRow({ taskId: newId("tsk"), state: "finalizing" }),
      pending: { state, outcome, reason: "Because.", outcomeCertain: true, statusLine: "Ended." },
      plan: planRow,
      approvals: [],
      run,
      rows: pendingRows(steps),
      context: null,
      engines: { planner: "rule-planner", context: "fixture", carbon: "replay:replay" },
    });
    const r = await ledger.saveReceipt(draft);
    expect(check(Receipt, r)).toBe(true);
    if (run?.startedAt) {
      expect(r.actuals?.wallSec).toBeGreaterThan(0);
      expect(r.run?.steps.every((s) => s.status === "skipped")).toBe(true);
    }
    if (outcome === "succeeded") {
      expect(r.actuals?.energy_kWh).toBeGreaterThan(0);
      expect(r.actuals?.gCO2e).toBeGreaterThan(0);
    }
  });
});
