// The HTTP surfaces on Postgres: A2A (duplicate start, E2.1), the panel (contract shapes, admin
// checks, cross-site 404, E12.2), the HMAC run-event webhook (duplicates) and C3 lifecycle; plus
// commit-before-emit (D4): listeners always find the change already in Postgres.
import {
  check,
  ErrorBody,
  IssueState,
  isTerminal,
  newId,
  type RunEvent,
  SiteSettings,
  TaskSummary,
} from "@nexus/contracts";
import { hmacSignature, mintTestToken } from "@nexus/contracts/crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { A2A_PATH, registerA2a } from "../../../src/a2a/routes.js";
import { createAuthenticator } from "../../../src/auth/authenticate.js";
import { RUN_EVENTS_PATH, registerRunEvents } from "../../../src/http/run-events.js";
import { createServer } from "../../../src/http/server.js";
import { LIFECYCLE_PATH, registerLifecycle } from "../../../src/lifecycle/routes.js";
import { getTask } from "../../../src/orchestrator/store.js";
import { silentLogger } from "../../../src/orchestrator/types.js";
import { PANEL, registerPanel } from "../../../src/panel/routes.js";
import { openTestDb, type TestDb } from "../../helpers/db.js";
import {
  APPROVER,
  createHarness,
  type Harness,
  OTHER_SITE,
  REQUESTER,
  SITE,
  testSettings,
} from "./harness.js";

const SECRET = "test-token-secret-0123456789";
const HMAC = "hmac-secret-0123456789abcdef";
const exp = Math.floor(Date.now() / 1000) + 3600;
const token = (siteId: string, accountId: string, admin = false) =>
  `Bearer ${mintTestToken(SECRET, { siteId, accountId, accountType: "atlassian", exp, admin })}`;

let db: TestDb;
let h: Harness;
let app: FastifyInstance;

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
  await app?.close();
  await h?.close();
});

async function setup(opts: { testMode?: boolean; workers?: boolean } = {}) {
  h = createHarness(db, { workers: opts.workers });
  const current = await h.service.getSettings(SITE);
  await h.service.putSettings(SITE, { ...testSettings(), version: current.version }, "admin");
  app = createServer({ logLevel: "silent", logger: false });
  const auth = createAuthenticator({
    testMode: true,
    testTokenSecret: SECRET,
    fit: null,
    identity: { myself: vi.fn(), isJiraAdmin: vi.fn() },
  });
  registerRunEvents(app, { secret: HMAC, orchestrator: h.service, clock: () => new Date() });
  registerA2a(app, {
    auth,
    orchestrator: h.service,
    leases: h.leases,
    events: h.events,
    publicUrl: "http://cloud.test",
    version: "1.1.0",
    waitForContext: false,
    log: silentLogger,
  });
  registerPanel(app, {
    auth,
    orchestrator: h.service,
    fleet: h.fleet,
    ledger: h.ledger,
    jira: h.jira,
    leases: h.leases,
    drain: (s) => h.service.engine.drain(s),
    testMode: opts.testMode ?? true,
    demoDir: "/nonexistent",
    clock: () => new Date(),
    log: silentLogger,
  });
  registerLifecycle(app, {
    auth,
    orchestrator: h.service,
    ledger: h.ledger,
    jira: h.jira,
    fleet: h.fleet,
    log: silentLogger,
  });
}

const send = (
  messageId: string,
  issueKey: string,
  text: string,
  as = token(SITE, REQUESTER.accountId),
) =>
  app.inject({
    method: "POST",
    url: A2A_PATH,
    headers: { authorization: as },
    payload: {
      jsonrpc: "2.0",
      id: messageId,
      method: "SendMessage",
      params: {
        message: {
          messageId,
          role: "ROLE_USER",
          parts: [
            { text },
            {
              data: {
                invocationType: "ISSUE_ASSIGNMENT",
                issue: { id: "10001", fields: { key: issueKey } },
              },
            },
          ],
        },
      },
    },
  });

describe("A2A on Postgres", () => {
  it('answers a second start for the same work item with "Already working on" (E2.1)', async () => {
    await setup();
    const first = (await send("m-1", "OPS-21", "Deploy checkout 2.3 to staging")).json();
    const task = first.result.task;
    expect(task.status.state).toMatch(/^TASK_STATE_(SUBMITTED|WORKING|INPUT_REQUIRED)$/);
    // The same message again is the same task.
    const repeat = (await send("m-1", "OPS-21", "Deploy checkout 2.3 to staging")).json();
    expect(repeat.result.task.id).toBe(task.id);
    const dup = (await send("m-2", "OPS-21", "Deploy checkout 2.3 to staging")).json();
    expect(dup.result.message.parts[0].text).toMatch(
      /^Already working on OPS-21 in another request\./,
    );
    expect(dup.result.message.taskId).toBe(task.id);
    const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM core.tasks");
    expect(Number(rows[0]?.n)).toBe(1);
  });

  it("refuses a concurrent double start for one work item, keeping one task", async () => {
    await setup();
    const results = await Promise.all(
      ["c-1", "c-2", "c-3", "c-4"].map((m) => send(m, "OPS-22", "Deploy checkout 2.3 to staging")),
    );
    const bodies = results.map((r) => r.json());
    expect(bodies.filter((b) => b.result?.task).length).toBe(1);
    expect(bodies.filter((b) => b.result?.message).length).toBe(3);
    const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM core.tasks");
    expect(Number(rows[0]?.n)).toBe(1);
  });

  it("never shows a task to another site", async () => {
    await setup();
    const task = (await send("m-3", "OPS-23", "Deploy checkout 2.3 to staging")).json().result.task;
    const get = await app.inject({
      method: "POST",
      url: A2A_PATH,
      headers: { authorization: token(OTHER_SITE, REQUESTER.accountId) },
      payload: { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: task.id } },
    });
    expect(get.json().error.code).toBe(-32001);
  });
});

describe("panel on Postgres", () => {
  async function waitingTask(issueKey: string, env = "production") {
    const r = await h.service.start({
      siteId: SITE,
      actor: REQUESTER,
      messageId: `p-${issueKey}`,
      contextId: null,
      invocation: "assign",
      issueKey,
      issueId: "10001",
      text: `Deploy checkout 2.3 to ${env}`,
      a2ui: false,
    });
    if (r.kind !== "started") throw new Error(r.kind);
    const t = await h.until(
      r.snapshot.task.taskId,
      (x) => x.state === "awaiting_panel" || x.state === "awaiting_card",
    );
    if (t.state === "awaiting_panel") await h.comment(issueKey, "approval_request");
    return t;
  }

  it("serves IssueState and task pages in their contract shapes", async () => {
    await setup();
    const t = await waitingTask("OPS-31");
    const res = await app.inject({
      method: "GET",
      url: `${PANEL}/issues/OPS-31`,
      headers: { authorization: token(SITE, APPROVER.accountId) },
    });
    expect(res.statusCode).toBe(200);
    const state = res.json();
    expect(check(IssueState, state)).toBe(true);
    expect(state.can).toMatchObject({ approve: true, reject: true, cancel: true });
    expect(state.task.taskId).toBe(t.taskId);

    const asRequester = (
      await app.inject({
        method: "GET",
        url: `${PANEL}/issues/OPS-31`,
        headers: { authorization: token(SITE, REQUESTER.accountId) },
      })
    ).json();
    expect(asRequester.can.approve).toBe(false);

    const page = (
      await app.inject({
        method: "GET",
        url: `${PANEL}/tasks?limit=10`,
        headers: { authorization: token(SITE, REQUESTER.accountId) },
      })
    ).json();
    expect(page.items).toHaveLength(1);
    expect(page.items.every((i: unknown) => check(TaskSummary, i))).toBe(true);
    expect(page.nextCursor).toBeNull();

    const settings = (
      await app.inject({
        method: "GET",
        url: `${PANEL}/settings`,
        headers: { authorization: token(SITE, REQUESTER.accountId) },
      })
    ).json();
    expect(check(SiteSettings, settings)).toBe(true);
  });

  it("approves through the panel as the verified actor, ignoring any account in the body", async () => {
    await setup();
    const t = await waitingTask("OPS-32");
    const p = (await h.service.snapshot(SITE, t.taskId))?.plan?.plan;
    const res = await app.inject({
      method: "POST",
      url: `${PANEL}/approvals`,
      headers: { authorization: token(SITE, REQUESTER.accountId) },
      payload: {
        planId: p?.planId,
        planHash: p?.planHash,
        decision: "approved",
        by: APPROVER.accountId,
      },
    });
    // The body's "by" is not part of the contract: refused as invalid, never trusted.
    expect(res.statusCode).toBe(400);
    const self = await app.inject({
      method: "POST",
      url: `${PANEL}/approvals`,
      headers: { authorization: token(SITE, REQUESTER.accountId) },
      payload: { planId: p?.planId, planHash: p?.planHash, decision: "approved" },
    });
    expect(self.statusCode).toBe(403);
    expect(check(ErrorBody, self.json())).toBe(true);
    const ok = await app.inject({
      method: "POST",
      url: `${PANEL}/approvals`,
      headers: { authorization: token(SITE, APPROVER.accountId) },
      payload: { planId: p?.planId, planHash: p?.planHash, decision: "approved" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ by: APPROVER.accountId, via: "panel" });
    await h.until(t.taskId, (x) => isTerminal(x.state));
  });

  it("answers 404 for another site's work item, task, plan and receipt (E12.2)", async () => {
    await setup();
    const t = await waitingTask("OPS-33");
    const p = (await h.service.snapshot(SITE, t.taskId))?.plan?.plan;
    const other = token(OTHER_SITE, APPROVER.accountId, true);
    const issue = await app.inject({
      method: "GET",
      url: `${PANEL}/issues/OPS-33`,
      headers: { authorization: other },
    });
    expect(issue.statusCode).toBe(404);
    const cancel = await app.inject({
      method: "POST",
      url: `${PANEL}/tasks/${t.taskId}/cancel`,
      headers: { authorization: other },
      payload: {},
    });
    expect(cancel.statusCode).toBe(404);
    const approve = await app.inject({
      method: "POST",
      url: `${PANEL}/approvals`,
      headers: { authorization: other },
      payload: { planId: p?.planId, planHash: p?.planHash, decision: "approved" },
    });
    expect(approve.statusCode).toBe(404);
    const tasks = (
      await app.inject({ method: "GET", url: `${PANEL}/tasks`, headers: { authorization: other } })
    ).json();
    expect(tasks.items).toEqual([]);

    // Finish it, then look for its receipt from the other site.
    await h.service.cancel(SITE, t.taskId, REQUESTER, null);
    const end = await h.until(t.taskId, (x) => isTerminal(x.state));
    const mine = await app.inject({
      method: "GET",
      url: `${PANEL}/receipts/${end.receiptId}`,
      headers: { authorization: token(SITE, REQUESTER.accountId) },
    });
    expect(mine.statusCode).toBe(200);
    const theirs = await app.inject({
      method: "GET",
      url: `${PANEL}/receipts/${end.receiptId}`,
      headers: { authorization: other },
    });
    expect(theirs.statusCode).toBe(404);
    const bad = await app.inject({
      method: "GET",
      url: `${PANEL}/receipts/not-an-id`,
      headers: { authorization: other },
    });
    expect(bad.statusCode).toBe(404);
  });

  it("lets only a Jira admin change settings, with optimistic concurrency", async () => {
    await setup();
    const current = (
      await app.inject({
        method: "GET",
        url: `${PANEL}/settings`,
        headers: { authorization: token(SITE, APPROVER.accountId) },
      })
    ).json();
    const changed = { ...current, ecoMode: "green" };
    const notAdmin = await app.inject({
      method: "PUT",
      url: `${PANEL}/settings`,
      headers: { authorization: token(SITE, APPROVER.accountId) },
      payload: changed,
    });
    expect(notAdmin.statusCode).toBe(403);
    const ok = await app.inject({
      method: "PUT",
      url: `${PANEL}/settings`,
      headers: { authorization: token(SITE, APPROVER.accountId, true) },
      payload: changed,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ecoMode: "green", version: current.version + 1 });
    const stale = await app.inject({
      method: "PUT",
      url: `${PANEL}/settings`,
      headers: { authorization: token(SITE, APPROVER.accountId, true) },
      payload: changed,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.details).toMatchObject({ reason: "stale_version" });
  });

  it("shows the local Jira sink only in test mode", async () => {
    await setup();
    const t = await waitingTask("OPS-34");
    const res = await app.inject({
      method: "GET",
      url: `${PANEL}/test/comments?issueKey=OPS-34`,
      headers: { authorization: token(SITE, REQUESTER.accountId) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((i: { kind: string }) => i.kind)).toEqual(["approval_request"]);
    expect(t.state).toBe("awaiting_panel");
    await app.close();
    await h.close();
    await setup({ testMode: false });
    const off = await app.inject({
      method: "GET",
      url: `${PANEL}/test/comments?issueKey=OPS-34`,
      headers: { authorization: token(SITE, REQUESTER.accountId) },
    });
    expect(off.statusCode).toBe(404);
  });
});

describe("run events and lifecycle on Postgres", () => {
  it("stores each run event once, rejects unknown runs, and accepts a signed duplicate as a 2xx", async () => {
    await setup();
    const r = await h.service.start({
      siteId: SITE,
      actor: REQUESTER,
      messageId: "re-1",
      contextId: null,
      invocation: "assign",
      issueKey: "OPS-41",
      issueId: null,
      text: "Deploy checkout 2.3 to staging",
      a2ui: false,
    });
    if (r.kind !== "started") throw new Error(r.kind);
    const taskId = r.snapshot.task.taskId;
    await h.until(taskId, (t) => t.state === "awaiting_card");
    const p = (await h.service.snapshot(SITE, taskId))?.plan?.plan;
    await h.service.decide(
      SITE,
      REQUESTER,
      { planId: p?.planId as string, planHash: p?.planHash as string, decision: "approved" },
      "card",
    );
    const end = await h.until(taskId, (t) => isTerminal(t.state));
    const { rows } = await db.query<{ event: RunEvent }>(
      "SELECT event FROM core.run_events WHERE run_id = $1 ORDER BY seq LIMIT 1",
      [end.runId],
    );
    const event = rows[0]?.event as RunEvent;
    expect(event.seq).toBe(1);

    const post = (e: unknown) => {
      const body = JSON.stringify(e);
      const ts = String(Math.floor(Date.now() / 1000));
      return app.inject({
        method: "POST",
        url: RUN_EVENTS_PATH,
        headers: {
          "content-type": "application/json",
          "x-nexus-timestamp": ts,
          "x-nexus-signature": hmacSignature(HMAC, ts, body),
        },
        payload: body,
      });
    };
    const dup = await post(event);
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toEqual({ ok: true, duplicate: true });
    expect((await post({ ...event, runId: newId("run") })).statusCode).toBe(404);
    expect((await post({ ...event, siteId: OTHER_SITE })).statusCode).toBe(404);
    // A replayed event changes nothing.
    expect((await getTask(db, SITE, taskId))?.state).toBe("done");
  });

  it("uninstall removes the site's rows; install stores safe defaults", async () => {
    await setup();
    const r = await h.service.start({
      siteId: SITE,
      actor: REQUESTER,
      messageId: "lc-1",
      contextId: null,
      invocation: "assign",
      issueKey: "OPS-51",
      issueId: null,
      text: "Deploy checkout 2.3 to production",
      a2ui: false,
    });
    if (r.kind !== "started") throw new Error(r.kind);
    await h.until(r.snapshot.task.taskId, (t) => t.state === "awaiting_panel");
    await h.comment("OPS-51", "approval_request");
    const auth = token(SITE, REQUESTER.accountId);
    const gone = await app.inject({
      method: "POST",
      url: LIFECYCLE_PATH,
      headers: { authorization: auth },
      payload: { event: "uninstalling" },
    });
    expect(gone.statusCode).toBe(204);
    const { rows } = await db.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM core.tasks WHERE site_id = $1) + (SELECT count(*) FROM core.plans WHERE site_id = $1)
            + (SELECT count(*) FROM core.settings WHERE site_id = $1) + (SELECT count(*) FROM core.work WHERE site_id = $1) AS n`,
      [SITE],
    );
    expect(Number(rows[0]?.n)).toBe(0);
    expect(await h.jira.localComments(SITE, "OPS-51")).toEqual([]);

    const installed = await app.inject({
      method: "POST",
      url: LIFECYCLE_PATH,
      headers: { authorization: auth },
      payload: { event: "installed" },
    });
    expect(installed.statusCode).toBe(204);
    const s = await h.service.getSettings(SITE);
    expect(s.environments.find((e) => e.production)?.requireNamedApprover).toBe(true);
    expect(s.autoApprove).toEqual({ actionTypes: [], environments: [] });
    const bad = await app.inject({
      method: "POST",
      url: LIFECYCLE_PATH,
      headers: { authorization: auth },
      payload: { event: "installed", siteId: OTHER_SITE },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe("commit before emit (D4)", () => {
  it("publishes only after the change is visible in Postgres", async () => {
    await setup({ workers: false });
    const taskId = newId("tsk");
    const seen: Promise<string | null>[] = [];
    h.events.subscribe(taskId, () => {
      seen.push(getTask(db, SITE, taskId).then((t) => t?.state ?? null));
    });
    const r = await h.service.start({
      siteId: SITE,
      taskId,
      actor: REQUESTER,
      messageId: "pb-1",
      contextId: null,
      invocation: "assign",
      issueKey: "OPS-61",
      issueId: null,
      text: "Deploy checkout 2.3 to production",
      a2ui: false,
    });
    expect(r.kind).toBe("started");
    expect(await Promise.all(seen)).toEqual(["received"]);

    // Drive the engine by hand: every publish must find a state at least as new as the one published.
    for (let i = 0; i < 20; i++) {
      await h.service.pool.tick();
      const t = await getTask(db, SITE, taskId);
      if (t?.state === "awaiting_panel") break;
    }
    const states = await Promise.all(seen);
    expect(states.every((s) => s !== null)).toBe(true);
    expect(states.at(-1)).toBe("awaiting_panel");

    const p = (await h.service.snapshot(SITE, taskId))?.plan?.plan;
    const before = seen.length;
    await h.service.decide(
      SITE,
      APPROVER,
      { planId: p?.planId as string, planHash: p?.planHash as string, decision: "approved" },
      "panel",
    );
    const after = await Promise.all(seen.slice(before));
    expect(after).toEqual(["approved"]);
    const approvals = await db.query("SELECT 1 FROM core.approvals WHERE plan_id = $1", [
      p?.planId,
    ]);
    expect(approvals.rowCount).toBe(1);
  });
});
