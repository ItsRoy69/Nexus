import { check } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { createC2Client } from "../src/shared/c2-client";
import { isPanelApiError, PanelApiError } from "../src/shared/errors";
import { type ResponseValidator, withShallowFallback } from "../src/shared/validate";
import {
  issueState,
  nodeInfo,
  outboxItem,
  PLAN_HASH,
  PLAN_ID,
  RECEIPT_ID,
  RUN_ID,
  receipt,
  receiptSummary,
  siteSettings,
  TASK_ID,
} from "./fixtures";
import { errorBody, fakeTransport, json } from "./helpers/fake-transport";

const ids = () => {
  let n = 0;
  return () => `req-${++n}`;
};

function setup(...answers: Parameters<typeof fakeTransport>) {
  const fake = fakeTransport(...answers);
  const client = createC2Client({ transport: fake.transport, newRequestId: ids() });
  return { fake, client };
}

async function rejection(promise: Promise<unknown>): Promise<PanelApiError> {
  try {
    await promise;
  } catch (err) {
    if (isPanelApiError(err)) return err;
    throw err;
  }
  throw new Error("expected the call to fail");
}

describe("C2 client: routes, bodies and headers", () => {
  it("reads the work item state", async () => {
    const { fake, client } = setup(json(200, issueState()));
    const state = await client.getIssueState("DEMO-1");
    expect(state?.plan?.planHash).toBe(PLAN_HASH);
    expect(fake.requests[0]).toEqual({
      method: "GET",
      path: "/panel/v1/issues/DEMO-1",
      headers: { accept: "application/json", "x-request-id": "req-1" },
      body: undefined,
    });
  });

  it("returns null when NEXUS never saw the work item (404)", async () => {
    const { client } = setup(errorBody(404, "NOT_FOUND", "NEXUS has no record of DEMO-9."));
    await expect(client.getIssueState("DEMO-9")).resolves.toBeNull();
  });

  it("refuses a malformed issue key before calling the cloud", async () => {
    const { fake, client } = setup();
    for (const key of ["demo-1", "DEMO-1/../settings", "DEMO", ""]) {
      const err = await rejection(client.getIssueState(key));
      expect(err.code).toBe("INVALID");
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("posts an approval bound to the plan hash, with an idempotency key", async () => {
    const approval = {
      approvalId: "apr_01JF3Z8Q4M5N6P7R8S9T0VWXYZ",
      siteId: "site-1",
      taskId: TASK_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      decision: "approved",
      by: "acc-approver",
      via: "panel",
      note: null,
      at: "2026-12-08T10:03:00Z",
    };
    const { fake, client } = setup(json(200, approval));
    const request = { planId: PLAN_ID, planHash: PLAN_HASH, decision: "approved" as const };
    await expect(client.decideApproval(request, "click-1")).resolves.toEqual(approval);
    expect(fake.requests[0]).toMatchObject({
      method: "POST",
      path: "/panel/v1/approvals",
      body: request,
      headers: {
        "content-type": "application/json",
        "idempotency-key": "click-1",
      },
    });
  });

  it.each([["plan_changed"], ["plan_expired"], ["already_decided"]])(
    "maps 409 %s onto CONFLICT with its reason",
    async (reason) => {
      const { client } = setup(errorBody(409, "CONFLICT", "The plan changed.", { reason }));
      const err = await rejection(
        client.decideApproval({ planId: PLAN_ID, planHash: PLAN_HASH, decision: "approved" }),
      );
      expect(err).toBeInstanceOf(PanelApiError);
      expect(err.code).toBe("CONFLICT");
      expect(err.status).toBe(409);
      expect(err.reason).toBe(reason);
    },
  );

  it("maps 403 onto FORBIDDEN", async () => {
    const { client } = setup(
      errorBody(403, "FORBIDDEN", "You aren't an approver for this plan.", {
        reason: "not_approver",
      }),
    );
    const err = await rejection(
      client.decideApproval({ planId: PLAN_ID, planHash: PLAN_HASH, decision: "rejected" }),
    );
    expect(err.code).toBe("FORBIDDEN");
    expect(err.reason).toBe("not_approver");
    expect(err.message).toBe("You aren't an approver for this plan.");
  });

  it("starts a scheduled run now", async () => {
    const { fake, client } = setup(json(200, issueState()));
    await client.startNow(RUN_ID);
    expect(fake.requests[0]).toMatchObject({
      method: "POST",
      path: `/panel/v1/runs/${RUN_ID}/start-now`,
    });
  });

  it("refuses IDs with the wrong prefix or shape", async () => {
    const { fake, client } = setup();
    expect((await rejection(client.startNow(TASK_ID))).code).toBe("INVALID");
    expect((await rejection(client.cancelTask("tsk_../../x"))).code).toBe("INVALID");
    expect((await rejection(client.getReceipt("NX-7F3K-2Q"))).code).toBe("INVALID");
    expect(fake.requests).toHaveLength(0);
  });

  it("cancels a task with a trimmed reason, or none", async () => {
    const summary = {
      taskId: TASK_ID,
      issueKey: "DEMO-1",
      state: "canceled",
      outcome: "canceled",
      action: "deploy",
      service: "checkout",
      environment: "production",
      version: "2.3",
      requester: "acc-requester",
      statusLine: "Canceled.",
      createdAt: "2026-12-08T10:00:00Z",
      updatedAt: "2026-12-08T10:04:00Z",
    };
    const { fake, client } = setup(json(200, summary), json(200, summary));
    await client.cancelTask(TASK_ID, "  Wrong version  ");
    await client.cancelTask(TASK_ID, "   ");
    expect(fake.requests[0]).toMatchObject({
      path: `/panel/v1/tasks/${TASK_ID}/cancel`,
      body: { reason: "Wrong version" },
    });
    expect(fake.requests[1]?.body).toEqual({});
  });

  it("lists tasks with an encoded query", async () => {
    const { fake, client } = setup(json(200, { items: [], nextCursor: null }));
    await client.listTasks({ state: "running", issueKey: "DEMO-1", limit: 500, cursor: "a+b/c" });
    expect(fake.requests[0]?.path).toBe(
      "/panel/v1/tasks?state=running&issueKey=DEMO-1&limit=200&cursor=a%2Bb%2Fc",
    );
  });

  it("reads and writes settings, and reports a stale version", async () => {
    const settings = siteSettings();
    const { fake, client } = setup(
      json(200, settings),
      json(200, { ...settings, version: 4 }),
      errorBody(409, "CONFLICT", "Settings changed since you loaded them.", { reason: "stale" }),
    );
    await expect(client.getSettings()).resolves.toEqual(settings);
    await expect(client.putSettings(settings)).resolves.toMatchObject({ version: 4 });
    expect(fake.requests[1]).toMatchObject({
      method: "PUT",
      path: "/panel/v1/settings",
      body: settings,
    });
    const err = await rejection(client.putSettings(settings));
    expect(err.code).toBe("CONFLICT");
    expect(err.reason).toBe("stale");
  });

  it("lists nodes and keeps the fleet-down status", async () => {
    const { client } = setup(
      json(200, { items: [nodeInfo()] }),
      errorBody(502, "UPSTREAM", "The fleet isn't answering."),
    );
    await expect(client.listNodes()).resolves.toHaveLength(1);
    const err = await rejection(client.listNodes());
    expect(err.code).toBe("UPSTREAM");
    expect(err.status).toBe(502);
    expect(err.retryable).toBe(true);
  });

  it("creates an enrolment token once per click", async () => {
    const token = {
      token: "one-time-secret",
      expiresAt: "2026-12-08T11:00:00Z",
      fleetUrl: "https://fleet.example.com:8443",
      caFingerprint: `sha256:${"ab".repeat(32)}`,
      installCommand:
        "curl -fsSL https://fleet.example.com/install.sh | sh -s -- --token one-time-secret",
    };
    const { fake, client } = setup(json(200, token));
    const request = { ttlSec: 3600, region: "eu-1", gridZone: "DE", environments: ["staging"] };
    await expect(client.createEnrolmentToken(request)).resolves.toEqual(token);
    expect(fake.requests[0]).toMatchObject({
      method: "POST",
      path: "/panel/v1/nodes/enrolment-tokens",
      body: request,
    });
    const headers = fake.requests[0]?.headers ?? {};
    expect(headers["idempotency-key"]).toMatch(/^req-\d$/);
    expect(headers["idempotency-key"]).not.toBe(headers["x-request-id"]);
  });

  it("attaches the sandbox and the demo settings", async () => {
    const result = { settings: siteSettings(), nodes: [nodeInfo()] };
    const { fake, client } = setup(json(200, result), json(200, result));
    await client.attachSandbox();
    await client.attachDemo({ projectKey: "DEMO", approverAccountId: "acc-approver" });
    expect(fake.requests.map((r) => [r.method, r.path, r.body])).toEqual([
      ["POST", "/panel/v1/sandbox/attach", {}],
      ["POST", "/panel/v1/demo/attach", { projectKey: "DEMO", approverAccountId: "acc-approver" }],
    ]);
  });

  it("reads a receipt, and a missing one is NOT_FOUND (not null)", async () => {
    const { fake, client } = setup(
      json(200, receipt()),
      errorBody(404, "NOT_FOUND", "No such receipt."),
    );
    await expect(client.getReceipt(RECEIPT_ID)).resolves.toMatchObject({ auditId: "NX-7F3K-2Q" });
    expect(fake.requests[0]?.path).toBe(`/panel/v1/receipts/${RECEIPT_ID}`);
    expect((await rejection(client.getReceipt(RECEIPT_ID))).code).toBe("NOT_FOUND");
  });

  it("lists deployments with every filter", async () => {
    const { fake, client } = setup(json(200, { items: [receiptSummary()], nextCursor: "next 1" }));
    const page = await client.listDeployments({
      projectKey: "DEMO",
      service: "checkout",
      environment: "production",
      outcome: "rolled_back",
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-08T00:00:00Z",
      limit: 25,
      cursor: "c1",
    });
    expect(page.nextCursor).toBe("next 1");
    expect(fake.requests[0]?.path).toBe(
      "/panel/v1/deployments?projectKey=DEMO&service=checkout&environment=production&outcome=rolled_back" +
        "&from=2026-12-01T00%3A00%3A00Z&to=2026-12-08T00%3A00%3A00Z&limit=25&cursor=c1",
    );
  });

  it("reads the roll-up, the feed, the ledger check and the outbox", async () => {
    const rollup = {
      projectKey: "DEMO",
      fixVersion: "2.3",
      totals: {
        requests: 1,
        succeeded: 1,
        failed: 0,
        rolledBack: 0,
        rejected: 0,
        canceled: 0,
        gCO2e: 1.1,
        savedGCO2e: 0.4,
      },
      services: [],
    };
    const verification = {
      siteId: "site-1",
      ok: true,
      count: 5,
      firstBadIndex: null,
      detail: "",
      verifiedAt: "2026-12-08T10:10:00Z",
    };
    const { fake, client } = setup(
      json(200, rollup),
      json(200, rollup),
      json(200, { items: [receipt()], nextCursor: null }),
      json(200, verification),
      json(200, { items: [outboxItem()] }),
      json(204, null),
    );
    await client.getRollup("DEMO", "2.3");
    await client.getRollup("DEMO", null);
    await client.getFeed(null);
    await client.verifyLedger();
    await expect(client.getOutbox()).resolves.toHaveLength(1);
    await client.ackOutbox({ results: [{ outboxId: "obx_1", ok: true, status: 201 }] });
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /panel/v1/rollup?projectKey=DEMO&fixVersion=2.3",
      "GET /panel/v1/rollup?projectKey=DEMO",
      "GET /panel/v1/feed?limit=50",
      "GET /panel/v1/ledger/verify",
      "GET /panel/v1/outbox?limit=20",
      "POST /panel/v1/outbox/ack",
    ]);
  });

  it("sends the C3 lifecycle event with nothing else in the body", async () => {
    const { fake, client } = setup(json(204, null));
    await client.notifyLifecycle("uninstalling");
    expect(fake.requests[0]).toMatchObject({
      method: "POST",
      path: "/forge/v1/lifecycle",
      body: { event: "uninstalling" },
    });
  });
});

describe("C2 client: failures", () => {
  it("turns a transport failure into a retryable UNAVAILABLE", async () => {
    const { client } = setup(new Error("socket hang up"));
    const err = await rejection(client.getSettings());
    expect(err.code).toBe("UNAVAILABLE");
    expect(err.status).toBe(0);
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain("socket");
  });

  it("maps a status without an ErrorBody onto the shared codes", async () => {
    const { client } = setup(
      json(500, "<html>oops</html>"),
      json(429, null),
      json(401, { message: "no" }),
    );
    const e500 = await rejection(client.getSettings());
    expect([e500.code, e500.retryable, e500.message]).toEqual([
      "UPSTREAM",
      true,
      "The NEXUS service answered 500.",
    ]);
    const e429 = await rejection(client.getSettings());
    expect([e429.code, e429.retryable]).toEqual(["RATE_LIMITED", true]);
    expect((await rejection(client.getSettings())).code).toBe("UNAUTHENTICATED");
  });

  it("refuses a body that doesn't match its contract", async () => {
    const { client } = setup(
      json(200, { hello: "world" }),
      json(200, { items: [], nextCursor: 7 }),
      json(200, { items: "nope" }),
    );
    const bad = await rejection(client.getIssueState("DEMO-1"));
    expect(bad.code).toBe("UPSTREAM");
    expect(bad.retryable).toBe(false);
    expect((await rejection(client.listDeployments({ projectKey: "DEMO" }))).code).toBe("UPSTREAM");
    expect((await rejection(client.listNodes())).code).toBe("UPSTREAM");
  });

  it("uses the full contract check when given one (Forge functions)", async () => {
    const full: ResponseValidator = withShallowFallback((schema, value) =>
      check(schema as Parameters<typeof check>[0], value),
    );
    const broken = { ...issueState(), pollAfterSec: 999 };
    const shallow = setup(json(200, broken));
    await expect(shallow.client.getIssueState("DEMO-1")).resolves.toMatchObject({
      pollAfterSec: 999,
    });
    const fake = fakeTransport(json(200, broken));
    const strict = createC2Client({ transport: fake.transport, validate: full });
    expect((await rejection(strict.getIssueState("DEMO-1"))).code).toBe("UPSTREAM");
  });
});
