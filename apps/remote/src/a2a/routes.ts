// C1: the A2A JSON-RPC endpoint (/a2a/json-rpc), its SSE streams and the agent card. The site and
// the acting account come only from the verified token; approvals and rejections act as that
// account. The user's Forge token is lent to the orchestrator only while this request is open.
import {
  isNexusError,
  isTerminal,
  JIRA_TASK_STATE,
  NexusError,
  newId,
  type Receipt,
} from "@nexus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuthContext, Authenticator, RequestTokens } from "../auth/authenticate.js";
import type { TaskEvents } from "../orchestrator/events.js";
import type { Lease, TokenLeases } from "../orchestrator/leases.js";
import type {
  Logger,
  Orchestrator,
  ReplyResult,
  StartResult,
  TaskRow,
  TaskSnapshot,
} from "../orchestrator/types.js";
import {
  type A2aMessage,
  A2UI_EXTENSION,
  agentMessage,
  endsStream,
  invocationOf,
  RPC,
  RpcError,
  type RpcId,
  readA2uiDecision,
  readJiraData,
  readMessage,
  rpcError,
  rpcResult,
  textOf,
  toA2aTask,
  wantsA2ui,
} from "./protocol.js";

export interface A2aOrchestrator
  extends Pick<Orchestrator, "start" | "reply" | "snapshot" | "cancel"> {
  waitFor(
    siteId: string,
    taskId: string,
    until: (t: TaskRow) => boolean,
    timeoutMs: number,
  ): Promise<TaskRow | null>;
}

export interface A2aDeps {
  auth: Authenticator;
  orchestrator: A2aOrchestrator;
  leases: TokenLeases;
  events: TaskEvents;
  publicUrl: string;
  version: string;
  /** True with the Jira context reader: the first read needs the user's token from a request. */
  waitForContext: boolean;
  renderReceiptMarkdown?: (r: Receipt) => string;
  log: Logger;
  stream?: { keepaliveMs: number; maxMs: number; pollMs: number };
}

export const A2A_PATH = "/a2a/json-rpc";

const PUSH_METHODS = new Set([
  "SetTaskPushNotificationConfig",
  "CreateTaskPushNotificationConfig",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig",
]);
const UNSUPPORTED = new Set(["ListTasks", "GetExtendedAgentCard"]);

const isRpcId = (v: unknown): v is RpcId =>
  v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

/** Waiting for the user's token: the work item has not been read yet. */
const needsToken = (t: TaskRow) => t.state === "received" || t.state === "reading";

type Outcome = { snapshot: TaskSnapshot } | { message: A2aMessage };

export function agentCard(deps: Pick<A2aDeps, "publicUrl" | "version">) {
  const url = `${deps.publicUrl}${A2A_PATH}`;
  return {
    name: "NEXUS",
    description:
      "Assign it. Approve it. Prove it. NEXUS turns a Jira work item into a typed deploy, test or rollback plan, gets the right approval, runs it on the greenest suitable node and posts a signed receipt.",
    version: deps.version,
    url,
    preferredTransport: "JSONRPC",
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    provider: { organization: "NEXUS", url: deps.publicUrl },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [
        {
          uri: A2UI_EXTENSION,
          required: false,
          description: "Approval cards, sent only to clients that say they render A2UI.",
        },
      ],
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: [
      {
        id: "deploy",
        name: "Deploy a service",
        description:
          "Deploys a catalogued service version to an environment, canary or blue-green.",
        tags: ["deploy", "release"],
        examples: ["Deploy checkout 2.3 to staging"],
      },
      {
        id: "run_suite",
        name: "Run a test suite",
        description: "Runs a catalogued test suite in an environment, when the grid is cleanest.",
        tags: ["test", "suite"],
        examples: ["Run the regression suite 4.2 in staging"],
      },
      {
        id: "rollback",
        name: "Roll back a service",
        description: "Rolls a service back to its last good version, or to a named one.",
        tags: ["rollback"],
        examples: ["Roll back checkout in production"],
      },
    ],
  };
}

export function registerA2a(app: FastifyInstance, deps: A2aDeps): void {
  const orch = deps.orchestrator;
  const opts = { renderReceiptMarkdown: deps.renderReceiptMarkdown };
  const streamCfg = deps.stream ?? { keepaliveMs: 15_000, maxMs: 900_000, pollMs: 2_000 };

  app.get("/.well-known/agent-card.json", async () => agentCard(deps));

  const fromStart = (r: StartResult): Outcome => {
    switch (r.kind) {
      case "started":
      case "repeat":
        return { snapshot: r.snapshot };
      case "duplicate": {
        const t = r.active.task;
        return {
          message: agentMessage(
            `Already working on ${t.issueKey ?? "this"} in another request. ${t.statusLine}`,
            { contextId: t.contextId, taskId: t.taskId },
          ),
        };
      }
      case "refused":
        return { message: agentMessage(r.text, { contextId: newId("ctx") }) };
    }
  };

  const fromReply = (r: ReplyResult, contextId: string): Outcome => {
    switch (r.kind) {
      case "updated":
        return { snapshot: r.snapshot };
      case "new_task":
        return fromStart(r.result);
      case "message":
        return {
          message: agentMessage(r.text, {
            contextId,
            ...(r.snapshot ? { taskId: r.snapshot.task.taskId } : {}),
          }),
        };
    }
  };

  /** Lends the request's tokens to a task until `fn` ends. */
  const withLeases = async <T>(
    auth: AuthContext,
    taskIds: string[],
    fn: (lend: (taskId: string) => void) => Promise<T>,
  ): Promise<T> => {
    const leases: Lease[] = taskIds.map((id) => deps.leases.open(auth.siteId, id, auth.tokens));
    try {
      return await fn((id) => leases.push(deps.leases.open(auth.siteId, id, auth.tokens)));
    } finally {
      for (const l of leases) l.close();
    }
  };

  async function settle(siteId: string, s: TaskSnapshot, ms: number): Promise<TaskSnapshot> {
    if (!deps.waitForContext || !needsToken(s.task)) return s;
    await orch.waitFor(siteId, s.task.taskId, (t) => !needsToken(t), ms);
    return (await orch.snapshot(siteId, s.task.taskId)) ?? s;
  }

  async function sendMessage(auth: AuthContext, params: Record<string, unknown>): Promise<Outcome> {
    const actor = await auth.requireActor();
    const msg = readMessage(params.message);
    if (!msg) throw new RpcError(RPC.INVALID_PARAMS, "params.message isn't a valid A2A message.");
    const data = readJiraData(msg.parts);
    const invocation = invocationOf(data);
    const text =
      invocation === "mention" && data?.commentText ? data.commentText : textOf(msg.parts);
    const a2ui = wantsA2ui(msg, params);
    const newTaskId = newId("tsk");
    return withLeases(auth, [newTaskId], async (lend) => {
      let contextId = msg.contextId ?? null;
      if (msg.taskId && !contextId) {
        const s = await orch.snapshot(auth.siteId, msg.taskId);
        if (!s) throw new RpcError(RPC.TASK_NOT_FOUND, "Task not found.");
        contextId = s.task.contextId;
      }
      const out = contextId
        ? fromReply(
            await orch.reply({
              siteId: auth.siteId,
              actor,
              contextId,
              taskId: msg.taskId ?? null,
              messageId: msg.messageId,
              text,
              decision: readA2uiDecision(msg.parts),
              a2ui,
              invocation,
              issueKey: data?.issueKey ?? null,
              issueId: data?.issueId ?? null,
              newTaskId,
            }),
            contextId,
          )
        : fromStart(
            await orch.start({
              siteId: auth.siteId,
              taskId: newTaskId,
              actor,
              messageId: msg.messageId,
              contextId: null,
              invocation,
              issueKey: data?.issueKey ?? null,
              issueId: data?.issueId ?? null,
              text,
              a2ui,
            }),
          );
      if (!("snapshot" in out)) return out;
      if (out.snapshot.task.taskId !== newTaskId) lend(out.snapshot.task.taskId);
      return { snapshot: await settle(auth.siteId, out.snapshot, 8_000) };
    });
  }

  async function getTask(auth: AuthContext, params: Record<string, unknown>) {
    if (typeof params.id !== "string")
      throw new RpcError(RPC.INVALID_PARAMS, "params.id is required.");
    const id = params.id;
    let s = await orch.snapshot(auth.siteId, id);
    if (!s) throw new RpcError(RPC.TASK_NOT_FOUND, "Task not found.");
    const first = s;
    s = await withLeases(auth, [id], () => settle(auth.siteId, first, 5_000));
    return toA2aTask(s, opts);
  }

  async function cancelTask(auth: AuthContext, params: Record<string, unknown>) {
    if (typeof params.id !== "string")
      throw new RpcError(RPC.INVALID_PARAMS, "params.id is required.");
    const actor = await auth.requireActor();
    const s = await orch.snapshot(auth.siteId, params.id);
    if (!s) throw new RpcError(RPC.TASK_NOT_FOUND, "Task not found.");
    if (isTerminal(s.task.state)) {
      throw new RpcError(RPC.TASK_NOT_CANCELABLE, "This task can't be canceled now.");
    }
    try {
      await orch.cancel(auth.siteId, params.id, actor, "Canceled from Jira.");
    } catch (err) {
      if (isNexusError(err) && (err.code === "FORBIDDEN" || err.code === "CONFLICT")) {
        throw new RpcError(RPC.TASK_NOT_CANCELABLE, err.message);
      }
      throw err;
    }
    await orch.waitFor(auth.siteId, params.id, (t) => isTerminal(t.state), 3_000);
    const after = await orch.snapshot(auth.siteId, params.id);
    if (!after) throw new RpcError(RPC.TASK_NOT_FOUND, "Task not found.");
    return toA2aTask(after, opts);
  }

  /** SSE: the task first, then status and artifact updates; closes when terminal or interrupted. */
  function stream(
    req: FastifyRequest,
    reply: FastifyReply,
    id: RpcId,
    siteId: string,
    first: TaskSnapshot,
    tokens: RequestTokens,
  ): void {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-request-id": req.id,
    });
    const taskId = first.task.taskId;
    const contextId = first.task.contextId;
    const lease = deps.leases.open(siteId, taskId, tokens);
    let closed = false;
    let busy = false;
    let again = false;
    const write = (result: unknown) => {
      if (!closed && !res.writableEnded)
        res.write(`data: ${JSON.stringify(rpcResult(id, result))}\n\n`);
    };
    const firstTask = toA2aTask(first, opts);
    const sent = new Set((firstTask.artifacts ?? []).map((a) => a.artifactId));
    const keyOf = (s: TaskSnapshot) => `${s.task.state}|${s.task.statusLine}|${s.task.updatedAt}`;
    let lastKey = keyOf(first);

    const end = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      clearInterval(poll);
      clearInterval(keepalive);
      clearTimeout(limit);
      lease.close();
      if (!res.writableEnded) res.end();
    };
    const look = async () => {
      if (closed) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const s = await orch.snapshot(siteId, taskId);
          if (!s) return end();
          const t = toA2aTask(s, opts);
          for (const a of t.artifacts ?? []) {
            if (sent.has(a.artifactId)) continue;
            sent.add(a.artifactId);
            write({
              artifactUpdate: { taskId, contextId, artifact: a, append: false, lastChunk: true },
            });
          }
          const k = keyOf(s);
          if (k !== lastKey) {
            lastKey = k;
            write({ statusUpdate: { taskId, contextId, status: t.status } });
          }
          if (endsStream(JIRA_TASK_STATE[s.task.state])) return end();
        } while (again && !closed);
      } catch (err) {
        deps.log.warn(
          { taskId, error: isNexusError(err) ? err.code : "error" },
          "stream read failed",
        );
      } finally {
        busy = false;
      }
    };
    const unsubscribe = deps.events.subscribe(taskId, () => void look());
    const poll = setInterval(() => void look(), streamCfg.pollMs);
    const keepalive = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(": keepalive\n\n");
    }, streamCfg.keepaliveMs);
    const limit = setTimeout(end, streamCfg.maxMs);
    req.raw.on("close", end);

    write({ task: firstTask });
    if (endsStream(JIRA_TASK_STATE[first.task.state])) end();
    else void look();
  }

  function streamMessage(req: FastifyRequest, reply: FastifyReply, id: RpcId, message: A2aMessage) {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-request-id": req.id,
    });
    reply.raw.end(`data: ${JSON.stringify(rpcResult(id, { message }))}\n\n`);
  }

  app.register(async (scope) => {
    // Authenticate before anything else, the body included: an unauthenticated call is HTTP 401.
    const authOf = new WeakMap<FastifyRequest, AuthContext>();
    scope.addHook("onRequest", async (req) => {
      authOf.set(req, await deps.auth.authenticate(req.headers));
    });

    scope.setErrorHandler((err, _req, reply) => {
      if (isNexusError(err)) return reply.status(err.httpStatus).send(err.toBody());
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 413) {
        return reply
          .status(413)
          .send(rpcError(null, RPC.INVALID_REQUEST, "The request is too large."));
      }
      if (status === 400 || status === 415) {
        return reply.status(200).send(rpcError(null, RPC.PARSE_ERROR, "Parse error."));
      }
      return reply.status(500).send(rpcError(null, RPC.INTERNAL, "Internal error."));
    });

    scope.post(A2A_PATH, async (req, reply) => {
      const body = req.body as Record<string, unknown> | null | undefined;
      const id: RpcId = body && isRpcId(body.id) ? body.id : null;
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        body.jsonrpc !== "2.0" ||
        typeof body.method !== "string" ||
        (body.id !== undefined && !isRpcId(body.id))
      ) {
        return rpcError(id, RPC.INVALID_REQUEST, "Invalid request.");
      }
      const auth = authOf.get(req);
      if (!auth) throw new NexusError("UNAUTHENTICATED", "A bearer token is required");
      const params =
        typeof body.params === "object" && body.params !== null && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : {};
      try {
        switch (body.method) {
          case "SendMessage": {
            const out = await sendMessage(auth, params);
            return rpcResult(id, "snapshot" in out ? { task: toA2aTask(out.snapshot, opts) } : out);
          }
          case "SendStreamingMessage": {
            const out = await sendMessage(auth, params);
            if ("message" in out) return streamMessage(req, reply, id, out.message);
            return stream(req, reply, id, auth.siteId, out.snapshot, auth.tokens);
          }
          case "GetTask":
            return rpcResult(id, await getTask(auth, params));
          case "CancelTask":
            return rpcResult(id, await cancelTask(auth, params));
          case "SubscribeToTask": {
            if (typeof params.id !== "string") {
              throw new RpcError(RPC.INVALID_PARAMS, "params.id is required.");
            }
            const s = await orch.snapshot(auth.siteId, params.id);
            if (!s) throw new RpcError(RPC.TASK_NOT_FOUND, "Task not found.");
            if (endsStream(JIRA_TASK_STATE[s.task.state])) {
              throw new RpcError(
                RPC.UNSUPPORTED_OPERATION,
                "This task isn't running; use GetTask.",
              );
            }
            return stream(req, reply, id, auth.siteId, s, auth.tokens);
          }
          default:
            if (PUSH_METHODS.has(body.method)) {
              throw new RpcError(RPC.PUSH_NOT_SUPPORTED, "Push notifications aren't supported.");
            }
            if (UNSUPPORTED.has(body.method)) {
              throw new RpcError(RPC.UNSUPPORTED_OPERATION, "This operation isn't supported.");
            }
            throw new RpcError(RPC.METHOD_NOT_FOUND, "Method not found.");
        }
      } catch (err) {
        if (reply.sent) return;
        if (err instanceof RpcError) return rpcError(id, err.code, err.message, err.data);
        if (isNexusError(err)) {
          if (err.code === "UNAUTHENTICATED") throw err;
          if (err.code === "NOT_FOUND") return rpcError(id, RPC.TASK_NOT_FOUND, err.message);
          if (err.code === "INVALID") return rpcError(id, RPC.INVALID_PARAMS, err.message);
          return rpcError(id, RPC.INTERNAL, err.message, {
            code: err.code,
            retryable: err.retryable,
          });
        }
        deps.log.error(
          { method: body.method, error: err instanceof Error ? err.name : "error" },
          "A2A call failed",
        );
        return rpcError(id, RPC.INTERNAL, "Internal error.");
      }
    });
  });
}
