// C1: the A2A mapping (docs/a2a-notes.md) and the JSON-RPC endpoint with a fake orchestrator.
import { mintTestToken } from "@nexus/contracts/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  a2aState,
  adfText,
  approvalSurface,
  endsStream,
  invocationOf,
  RPC,
  readA2uiDecision,
  readJiraData,
  readMessage,
  toA2aTask,
} from "../../../src/a2a/protocol.js";
import { A2A_PATH, type A2aOrchestrator, registerA2a } from "../../../src/a2a/routes.js";
import { createAuthenticator } from "../../../src/auth/authenticate.js";
import { createServer } from "../../../src/http/server.js";
import { TaskEvents } from "../../../src/orchestrator/events.js";
import { TokenLeases } from "../../../src/orchestrator/leases.js";
import type { ReplyInput, StartInput, TaskSnapshot } from "../../../src/orchestrator/types.js";
import { silentLogger } from "../../../src/orchestrator/types.js";
import { snapshotOf } from "./fixtures.js";

const SECRET = "test-secret-0123456789abcdef";
const exp = Math.floor(Date.now() / 1000) + 600;
const TOKEN = mintTestToken(SECRET, {
  siteId: "site-1",
  accountId: "acc-requester",
  accountType: "atlassian",
  exp,
});
const HASH = "1a2b3c4d".padEnd(64, "0");

const jiraParts = (invocationType = "ISSUE_ASSIGNMENT", extra: Record<string, unknown> = {}) => [
  { text: "Deploy checkout 2.3 to staging" },
  {
    data: {
      userAccountId: "acc-requester",
      agentAccountId: "UNKNOWN",
      invocationType,
      issue: {
        id: "10042",
        fields: { key: "OPS-142", summary: "Deploy checkout", description: null },
      },
      ...extra,
    },
  },
];

describe("A2A mapping", () => {
  it("maps every Jira task state to TASK_STATE_* and ends streams on terminal or interrupted", () => {
    expect(a2aState("submitted")).toBe("TASK_STATE_SUBMITTED");
    expect(a2aState("input-required")).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(a2aState("rejected")).toBe("TASK_STATE_REJECTED");
    expect(endsStream("working")).toBe(false);
    expect(endsStream("submitted")).toBe(false);
    for (const s of [
      "input-required",
      "auth-required",
      "completed",
      "canceled",
      "failed",
      "rejected",
    ] as const) {
      expect(endsStream(s)).toBe(true);
    }
  });

  it("validates messages: ID, user role, 1–20 parts with exactly one content field", () => {
    const ok = { messageId: "m1", role: "ROLE_USER", parts: [{ text: "hi" }] };
    expect(readMessage(ok)).toEqual(ok);
    expect(readMessage({ ...ok, role: "ROLE_AGENT" })).toBeNull();
    expect(readMessage({ ...ok, role: "user" })).toBeNull();
    expect(readMessage({ ...ok, messageId: "" })).toBeNull();
    expect(readMessage({ ...ok, parts: [] })).toBeNull();
    expect(readMessage({ ...ok, parts: [{ text: "a", data: {} }] })).toBeNull();
    expect(readMessage({ ...ok, parts: [{ kind: "text" }] })).toBeNull();
    expect(
      readMessage({ ...ok, parts: Array.from({ length: 21 }, () => ({ text: "x" })) }),
    ).toBeNull();
    expect(readMessage({ ...ok, contextId: 42 })).toBeNull();
    expect(readMessage(null)).toBeNull();
  });

  it("reads the Jira data part and maps invocation types", () => {
    const data = readJiraData(jiraParts());
    expect(data).toEqual({
      invocationType: "ISSUE_ASSIGNMENT",
      issueKey: "OPS-142",
      issueId: "10042",
      commentText: null,
    });
    expect(invocationOf(data)).toBe("assign");
    expect(invocationOf({ ...data!, invocationType: "ISSUE_COMMENT_MENTION" })).toBe("mention");
    expect(invocationOf({ ...data!, invocationType: "ISSUE_WORKFLOW_ASSIGNMENT" })).toBe(
      "transition",
    );
    expect(invocationOf({ ...data!, invocationType: "AUTOMATION" })).toBe("transition");
    expect(invocationOf({ ...data!, invocationType: "ISSUE_MANUAL_TRIGGER" })).toBe("assign");
    expect(invocationOf(null)).toBe("chat");
  });

  it("takes a mention's trigger text from the comment's ADF body", () => {
    const body = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "mention", attrs: { id: "x" } },
            { type: "text", text: " deploy checkout 2.3" },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "to staging" }] },
      ],
    };
    expect(adfText(body)).toBe("deploy checkout 2.3\nto staging");
    const data = readJiraData(jiraParts("ISSUE_COMMENT_MENTION", { comment: { id: "1", body } }));
    expect(data?.commentText).toBe("deploy checkout 2.3\nto staging");
  });

  it("reads A2UI button events in both shapes and ignores anything else", () => {
    const ctx = { planId: "pln_1", planHash: HASH };
    expect(
      readA2uiDecision([{ data: { userAction: { name: "nexus.approve", context: ctx } } }]),
    ).toEqual({
      decision: "approved",
      ...ctx,
    });
    expect(
      readA2uiDecision([{ data: { action: "nexus.reject", context: { ...ctx, note: "no" } } }]),
    ).toEqual({
      decision: "rejected",
      ...ctx,
      note: "no",
    });
    expect(
      readA2uiDecision([{ data: { userAction: { name: "nexus.approve", context: {} } } }]),
    ).toBeNull();
    expect(
      readA2uiDecision([{ data: { userAction: { name: "shell.exec", context: ctx } } }]),
    ).toBeNull();
    expect(readA2uiDecision([{ text: "approve" }])).toBeNull();
  });

  it("builds an approval surface whose buttons carry the plan ID and hash", () => {
    const part = approvalSurface("pln_1", HASH, "Deploy checkout 2.3");
    expect(part.metadata).toEqual({ mimeType: "application/a2ui+json" });
    const json = JSON.stringify(part.data);
    expect(json).toContain("nexus.approve");
    expect(json).toContain(HASH);
    expect(json).toContain("Plan 1a2b3c4d");
  });
});

type Fake = A2aOrchestrator & {
  current: Map<string, TaskSnapshot>;
  queue: TaskSnapshot[];
  start: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
};

function fakeOrchestrator(): Fake {
  const current = new Map<string, TaskSnapshot>();
  const queue: TaskSnapshot[] = [];
  const fake = {
    current,
    queue,
    start: vi.fn(async (input: StartInput) => {
      const s = snapshotOf({
        taskId: input.taskId ?? "tsk_x",
        siteId: input.siteId,
        issueKey: input.issueKey,
        invocation: input.invocation,
        requesterId: input.actor.accountId,
        a2ui: input.a2ui,
        state: "planning",
        statusLine: "Planning.",
      });
      current.set(s.task.taskId, s);
      return { kind: "started" as const, snapshot: s };
    }),
    reply: vi.fn(async (input: ReplyInput) => {
      const s = [...current.values()].find((x) => x.task.contextId === input.contextId) ?? null;
      return { kind: "message" as const, text: "Still working on it.", snapshot: s };
    }),
    snapshot: vi.fn(async (siteId: string, taskId: string) => {
      const next = queue.shift();
      if (next) current.set(next.task.taskId, next);
      const s = current.get(taskId) ?? null;
      return s && s.task.siteId === siteId ? s : null;
    }),
    cancel: vi.fn(async (_site: string, taskId: string) => {
      const s = current.get(taskId);
      if (!s) throw new Error("missing");
      const done = snapshotOf({ ...s.task, state: "canceled", statusLine: "Canceled." });
      current.set(taskId, done);
      return done;
    }),
    waitFor: vi.fn(async () => null),
  };
  return fake as unknown as Fake;
}

const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function setup(testMode = true) {
  const app = createServer({ logLevel: "silent", logger: false });
  apps.push(app);
  const orchestrator = fakeOrchestrator();
  const events = new TaskEvents();
  registerA2a(app, {
    auth: createAuthenticator({
      testMode,
      testTokenSecret: SECRET,
      fit: null,
      identity: { myself: vi.fn(), isJiraAdmin: vi.fn() },
    }),
    orchestrator,
    leases: new TokenLeases(),
    events,
    publicUrl: "https://nexus.example",
    version: "1.1.0",
    waitForContext: false,
    log: silentLogger,
    stream: { keepaliveMs: 60_000, maxMs: 5_000, pollMs: 50 },
  });
  const rpc = (
    method: string,
    params: unknown = {},
    headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` },
  ) =>
    app.inject({
      method: "POST",
      url: A2A_PATH,
      headers,
      payload: { jsonrpc: "2.0", id: 7, method, params },
    });
  return { app, orchestrator, events, rpc };
}

describe("A2A endpoint", () => {
  it("serves the agent card with streaming on and push off", async () => {
    const { app } = setup();
    const card = (await app.inject({ method: "GET", url: "/.well-known/agent-card.json" })).json();
    expect(card).toMatchObject({
      name: "NEXUS",
      url: "https://nexus.example/a2a/json-rpc",
      capabilities: { streaming: true, pushNotifications: false },
    });
    expect(card.skills.map((s: { id: string }) => s.id)).toEqual([
      "deploy",
      "run_suite",
      "rollback",
    ]);
  });

  it("answers JSON-RPC errors with the standard codes", async () => {
    const { app, rpc } = setup();
    const parse = await app.inject({
      method: "POST",
      url: A2A_PATH,
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      payload: "{oops",
    });
    expect(parse.statusCode).toBe(200);
    expect(parse.json().error.code).toBe(RPC.PARSE_ERROR);
    const invalid = await app.inject({
      method: "POST",
      url: A2A_PATH,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { jsonrpc: "1.0", id: 1, method: "GetTask" },
    });
    expect(invalid.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: RPC.INVALID_REQUEST, message: expect.any(String) },
    });
    expect((await rpc("Nope")).json().error.code).toBe(RPC.METHOD_NOT_FOUND);
    expect((await rpc("CreateTaskPushNotificationConfig")).json().error.code).toBe(
      RPC.PUSH_NOT_SUPPORTED,
    );
    expect((await rpc("ListTasks")).json().error.code).toBe(RPC.UNSUPPORTED_OPERATION);
    expect((await rpc("GetTask", {})).json().error.code).toBe(RPC.INVALID_PARAMS);
    expect((await rpc("GetTask", { id: "tsk_missing" })).json().error.code).toBe(
      RPC.TASK_NOT_FOUND,
    );
    expect(
      (
        await rpc("SendMessage", {
          message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "x" }] },
        })
      ).json().error.code,
    ).toBe(RPC.INVALID_PARAMS);
  });

  it("requires a verified token, and refuses test tokens outside test mode", async () => {
    const { app, rpc } = setup();
    // 401 whatever the body: nothing is parsed for an unauthenticated caller.
    const garbage = await app.inject({
      method: "POST",
      url: A2A_PATH,
      headers: { "content-type": "application/json" },
      payload: "{oops",
    });
    expect(garbage.statusCode).toBe(401);
    const notRpc = await app.inject({ method: "POST", url: A2A_PATH, payload: { hello: "world" } });
    expect(notRpc.statusCode).toBe(401);
    const forged = mintTestToken("another-secret-0123456789", {
      siteId: "site-1",
      accountId: "acc-requester",
      accountType: "atlassian",
      exp,
    });
    expect(
      (await rpc("GetTask", { id: "x" }, { authorization: `Bearer ${forged}` })).statusCode,
    ).toBe(401);
    const none = await rpc("GetTask", { id: "x" }, {});
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe("UNAUTHENTICATED");
    const prod = setup(false);
    expect((await prod.rpc("GetTask", { id: "x" })).statusCode).toBe(401);
  });

  it("starts a task with the site and actor from the token, never from the body", async () => {
    const { rpc, orchestrator } = setup();
    const res = await rpc("SendMessage", {
      siteId: "site-evil",
      message: {
        messageId: "m-1",
        role: "ROLE_USER",
        parts: jiraParts(),
        metadata: { siteId: "site-evil", accountId: "acc-evil" },
      },
    });
    expect(res.statusCode).toBe(200);
    const start = orchestrator.start.mock.calls[0]?.[0] as StartInput;
    expect(start).toMatchObject({
      siteId: "site-1",
      actor: { accountId: "acc-requester", accountType: "atlassian" },
      invocation: "assign",
      issueKey: "OPS-142",
      issueId: "10042",
      messageId: "m-1",
      text: "Deploy checkout 2.3 to staging",
      a2ui: false,
    });
    const task = res.json().result.task;
    expect(task.id).toBe(start.taskId);
    expect(task.status.state).toBe("TASK_STATE_WORKING");
    expect(task.status.message.role).toBe("ROLE_AGENT");
    expect(task.status.message.parts[0]).toEqual({ text: "Planning." });
    expect(JSON.stringify(task)).not.toContain('"kind"');
  });

  it('answers a duplicate start with "Already working on …" (E2.1)', async () => {
    const { rpc, orchestrator } = setup();
    const active = snapshotOf({ state: "running", statusLine: "Running step 3 of 8." });
    orchestrator.start.mockResolvedValueOnce({ kind: "duplicate", active });
    const res = await rpc("SendMessage", {
      message: { messageId: "m-2", role: "ROLE_USER", parts: jiraParts() },
    });
    const msg = res.json().result.message;
    expect(msg.role).toBe("ROLE_AGENT");
    expect(msg.parts[0].text).toBe(
      "Already working on OPS-142 in another request. Running step 3 of 8.",
    );
    expect(msg.taskId).toBe(active.task.taskId);
  });

  it("routes a message with a contextId to reply", async () => {
    const { rpc, orchestrator } = setup();
    const s = snapshotOf({ state: "running" });
    orchestrator.current.set(s.task.taskId, s);
    const res = await rpc("SendMessage", {
      message: {
        messageId: "m-3",
        role: "ROLE_USER",
        contextId: s.task.contextId,
        parts: [{ text: "status?" }],
      },
    });
    expect(orchestrator.reply).toHaveBeenCalledTimes(1);
    expect(orchestrator.start).not.toHaveBeenCalled();
    expect(res.json().result.message.parts[0].text).toBe("Still working on it.");
  });

  it("asks for approval in text, and with an A2UI card only when the client renders A2UI", async () => {
    const { rpc, orchestrator } = setup();
    const plan = {
      plan: {
        planId: "pln_1",
        planHash: HASH,
        status: "proposed",
        summary: "Deploy checkout 2.3 to staging.",
        reasons: [{ text: "Staging is fine." }],
        actions: [],
        steps: [],
        policy: { verdict: "needs_approval", risk: "low", approvers: [] },
        expiresAt: "2026-12-08T11:00:00Z",
        chosen: null,
      },
      extras: {},
    } as unknown as TaskSnapshot["plan"];
    const waiting = snapshotOf({ state: "awaiting_card", a2ui: true, planId: "pln_1" }, { plan });
    orchestrator.current.set(waiting.task.taskId, waiting);
    const res = await rpc("GetTask", { id: waiting.task.taskId });
    const task = res.json().result;
    expect(task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(task.status.message.parts[0].text).toContain(
      "Reply **approve** to run plan `1a2b3c4d`, or **reject** with a reason.",
    );
    expect(task.status.message.parts[1].metadata).toEqual({ mimeType: "application/a2ui+json" });

    const plain = toA2aTask(snapshotOf({ state: "awaiting_card", a2ui: false }, { plan }));
    expect(plain.status.message.parts).toHaveLength(1);
  });

  it("cancels as the verified actor, and refuses terminal tasks with -32002", async () => {
    const { rpc, orchestrator } = setup();
    const running = snapshotOf({ state: "running" });
    orchestrator.current.set(running.task.taskId, running);
    const res = await rpc("CancelTask", { id: running.task.taskId });
    expect(orchestrator.cancel.mock.calls[0]?.slice(0, 3)).toEqual([
      "site-1",
      running.task.taskId,
      { accountId: "acc-requester", accountType: "atlassian" },
    ]);
    expect(res.json().result.status.state).toBe("TASK_STATE_CANCELED");
    expect((await rpc("CancelTask", { id: running.task.taskId })).json().error.code).toBe(
      RPC.TASK_NOT_CANCELABLE,
    );

    const other = snapshotOf({ taskId: "tsk_01JZ00000000000000000000T2", state: "approved" });
    orchestrator.current.set(other.task.taskId, other);
    const { NexusError } = await import("@nexus/contracts");
    orchestrator.cancel.mockRejectedValueOnce(
      new NexusError("FORBIDDEN", "Only the requester or an approver can cancel."),
    );
    expect((await rpc("CancelTask", { id: other.task.taskId })).json().error.code).toBe(
      RPC.TASK_NOT_CANCELABLE,
    );
  });

  it("never shows another site's task", async () => {
    const { rpc, orchestrator } = setup();
    const foreign = snapshotOf({ siteId: "site-2", state: "running" });
    orchestrator.current.set(foreign.task.taskId, foreign);
    expect((await rpc("GetTask", { id: foreign.task.taskId })).json().error.code).toBe(
      RPC.TASK_NOT_FOUND,
    );
    expect((await rpc("CancelTask", { id: foreign.task.taskId })).json().error.code).toBe(
      RPC.TASK_NOT_FOUND,
    );
  });

  it("streams the task first, then updates, and closes at a terminal state", async () => {
    const { rpc, orchestrator } = setup();
    orchestrator.start.mockImplementationOnce(async (input: StartInput) => {
      const s = snapshotOf({ taskId: input.taskId, state: "running", statusLine: "Running." });
      orchestrator.current.set(s.task.taskId, s);
      orchestrator.queue.push(
        snapshotOf(
          {
            taskId: input.taskId,
            state: "done",
            statusLine: "Done. Audit ID NX-AB12-CD.",
            updatedAt: "2026-12-08T10:05:00.000Z",
          },
          {
            receipt: {
              receiptId: "rcp_1",
              auditId: "NX-AB12-CD",
              outcome: "succeeded",
              reason: "Every step succeeded.",
              hash: "f".repeat(64),
            } as unknown as TaskSnapshot["receipt"],
          },
        ),
      );
      return { kind: "started" as const, snapshot: s };
    });
    const res = await rpc("SendStreamingMessage", {
      message: { messageId: "m-9", role: "ROLE_USER", parts: jiraParts() },
    });
    expect(res.headers["content-type"]).toBe("text/event-stream");
    const events = res.body
      .split("\n\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)).result);
    expect(Object.keys(events[0])).toEqual(["task"]);
    expect(events[0].task.status.state).toBe("TASK_STATE_WORKING");
    for (const e of events) expect(Object.keys(e)).toHaveLength(1);
    const artifact = events.find((e) => e.artifactUpdate);
    expect(artifact.artifactUpdate.artifact.name).toBe("Receipt");
    const last = events.at(-1);
    expect(last.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
  });

  it("refuses to subscribe to a task that isn't running", async () => {
    const { rpc, orchestrator } = setup();
    const done = snapshotOf({ state: "done" });
    orchestrator.current.set(done.task.taskId, done);
    expect((await rpc("SubscribeToTask", { id: done.task.taskId })).json().error.code).toBe(
      RPC.UNSUPPORTED_OPERATION,
    );
  });
});
