// The part of Jira the harness plays: an A2A 1.0 JSON-RPC client (docs/a2a-notes.md), sending
// what Jira sends when a work item is assigned or a user replies in the agent panel.
import { randomUUID } from "node:crypto";
import { SseParser } from "./sse.js";

export interface A2APart {
  text?: string;
  data?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface A2AMessage {
  messageId: string;
  role: "ROLE_USER" | "ROLE_AGENT";
  parts: A2APart[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface A2ATask {
  id: string;
  contextId: string;
  status: { state: string; message?: A2AMessage; timestamp?: string };
  artifacts?: { artifactId?: string; name?: string; parts?: A2APart[] }[];
  history?: A2AMessage[];
}

export interface StreamResult {
  task?: A2ATask;
  message?: A2AMessage;
  statusUpdate?: { taskId: string; contextId: string; status: A2ATask["status"] };
  artifactUpdate?: { taskId: string; contextId: string; artifact: unknown };
}

export class A2AError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
  }
}

export const TERMINAL = new Set([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
]);
export const INTERRUPTED = new Set(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);

export type InvocationType =
  | "ISSUE_ASSIGNMENT"
  | "ISSUE_COMMENT_MENTION"
  | "ISSUE_WORKFLOW_ASSIGNMENT"
  | "ISSUE_MANUAL_TRIGGER"
  | "AUTOMATION";

export interface JiraIssue {
  id: string;
  key: string;
  summary: string;
  description: string;
}

/** What Jira sends when a work item is assigned to (or mentions) the agent. */
export function jiraTrigger(input: {
  issue: JiraIssue;
  invocationType: InvocationType;
  userAccountId: string;
  comment?: { id: string; body: string };
}): A2AMessage {
  const { issue } = input;
  return {
    messageId: randomUUID(),
    role: "ROLE_USER",
    parts: [
      { text: `${issue.key}: ${issue.summary}` },
      {
        data: {
          userAccountId: input.userAccountId,
          agentAccountId: "UNKNOWN",
          invocationType: input.invocationType,
          issue: {
            id: issue.id,
            fields: { key: issue.key, summary: issue.summary, description: issue.description },
          },
          ...(input.comment ? { comment: input.comment } : {}),
        },
      },
    ],
  };
}

/** A chat reply in the agent panel: the context only, no task ID (docs/a2a-notes.md). */
export function chatReply(contextId: string, text: string): A2AMessage {
  return { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], contextId };
}

export function statusText(task: A2ATask): string {
  return (task.status.message?.parts ?? [])
    .map((p) => p.text ?? "")
    .filter(Boolean)
    .join(" ");
}

export class A2AClient {
  #id = 0;
  constructor(
    private readonly endpoint: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(method: string, params: unknown): Promise<T> {
    const res = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method, params }),
    });
    const text = await res.text();
    let body: { result?: T; error?: { code: number; message: string } } = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new A2AError(-32700, `non-JSON response (HTTP ${res.status})`, res.status);
    }
    if (!res.ok && !body.error) {
      throw new A2AError(-32000, `HTTP ${res.status}`, res.status);
    }
    if (body.error) throw new A2AError(body.error.code, body.error.message, res.status);
    if (body.result === undefined) throw new A2AError(-32603, "missing result", res.status);
    return body.result;
  }

  sendMessage(message: A2AMessage): Promise<StreamResult> {
    return this.call<StreamResult>("SendMessage", { message });
  }

  getTask(id: string): Promise<A2ATask> {
    return this.call<A2ATask>("GetTask", { id });
  }

  cancelTask(id: string): Promise<A2ATask> {
    return this.call<A2ATask>("CancelTask", { id });
  }

  /** SendStreamingMessage: yields each SSE result until the server closes the stream. */
  async *stream(message: A2AMessage, timeoutMs: number): AsyncGenerator<StreamResult> {
    const res = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.#id,
        method: "SendStreamingMessage",
        params: { message },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || !res.body) throw new A2AError(-32000, `HTTP ${res.status}`, res.status);
    const parser = new SseParser();
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      for (const ev of parser.push(decoder.decode(chunk as Uint8Array, { stream: true }))) {
        const rpc = JSON.parse(ev.data) as {
          result?: StreamResult;
          error?: { code: number; message: string };
        };
        if (rpc.error) throw new A2AError(rpc.error.code, rpc.error.message, res.status);
        if (rpc.result) yield rpc.result;
      }
    }
  }
}
