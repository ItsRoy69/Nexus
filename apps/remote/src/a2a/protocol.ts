// C1: A2A 1.0 shapes and how NEXUS tasks map onto them (docs/a2a-notes.md). Every point the notes
// mark "unconfirmed" sits behind one function here, so a correction stays local.
import { randomUUID } from "node:crypto";
import {
  type Invocation,
  JIRA_TASK_STATE,
  type JiraTaskState,
  type Receipt,
} from "@nexus/contracts";
import type { TaskSnapshot } from "../orchestrator/types.js";
import { shortHash } from "../orchestrator/words.js";

// ── JSON-RPC ──────────────────────────────────────────────────────────────────────────

export type RpcId = string | number | null;

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
} as const;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });

export const rpcError = (id: RpcId, code: number, message: string, data?: unknown) => ({
  jsonrpc: "2.0" as const,
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

// ── A2A shapes (no `kind`; roles ROLE_*; states TASK_STATE_*) ─────────────────────────

export interface Part {
  text?: string;
  data?: unknown;
  url?: string;
  raw?: string;
  mediaType?: string;
  metadata?: Record<string, unknown>;
}

export interface A2aMessage {
  messageId: string;
  role: "ROLE_USER" | "ROLE_AGENT";
  parts: Part[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface A2aArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
}

export interface A2aTask {
  id: string;
  contextId: string;
  status: { state: string; message: A2aMessage; timestamp: string };
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
}

const STATE: Record<JiraTaskState, string> = {
  submitted: "TASK_STATE_SUBMITTED",
  working: "TASK_STATE_WORKING",
  "input-required": "TASK_STATE_INPUT_REQUIRED",
  "auth-required": "TASK_STATE_AUTH_REQUIRED",
  completed: "TASK_STATE_COMPLETED",
  canceled: "TASK_STATE_CANCELED",
  failed: "TASK_STATE_FAILED",
  rejected: "TASK_STATE_REJECTED",
};

export const a2aState = (s: JiraTaskState): string => STATE[s];

/** A stream ends once the task is terminal or interrupted (input or auth required). */
export const endsStream = (s: JiraTaskState): boolean => s !== "submitted" && s !== "working";

/** A message is valid when it has an ID, the user role and 1–20 parts with exactly one content field. */
export function readMessage(value: unknown): A2aMessage | null {
  if (typeof value !== "object" || value === null) return null;
  const m = value as Record<string, unknown>;
  if (typeof m.messageId !== "string" || m.messageId.length === 0 || m.messageId.length > 200) {
    return null;
  }
  if (m.role !== "ROLE_USER") return null;
  if (!Array.isArray(m.parts) || m.parts.length === 0 || m.parts.length > 20) return null;
  for (const p of m.parts) {
    if (typeof p !== "object" || p === null) return null;
    const keys = ["text", "data", "url", "raw"].filter((k) => k in (p as object));
    if (keys.length !== 1) return null;
    if ("text" in p && typeof (p as Part).text !== "string") return null;
  }
  for (const k of ["contextId", "taskId"] as const) {
    if (m[k] !== undefined && (typeof m[k] !== "string" || (m[k] as string).length > 200)) {
      return null;
    }
  }
  if (m.metadata !== undefined && (typeof m.metadata !== "object" || m.metadata === null)) {
    return null;
  }
  return m as unknown as A2aMessage;
}

// ── what arrives from Jira ────────────────────────────────────────────────────────────

export interface JiraData {
  invocationType: string | null;
  issueKey: string | null;
  issueId: string | null;
  commentText: string | null;
}

/** The Jira data part: invocation type, issue key and ID, and the @mention comment (E2.5). */
export function readJiraData(parts: readonly Part[]): JiraData | null {
  for (const p of parts) {
    if (typeof p.data !== "object" || p.data === null) continue;
    const d = p.data as Record<string, unknown>;
    if (!("invocationType" in d) && !("issue" in d)) continue;
    const issue = (d.issue ?? {}) as { id?: unknown; fields?: { key?: unknown } };
    const comment = (d.comment ?? null) as { body?: unknown } | null;
    return {
      invocationType: typeof d.invocationType === "string" ? d.invocationType : null,
      issueKey: typeof issue.fields?.key === "string" ? issue.fields.key : null,
      issueId:
        typeof issue.id === "string" || typeof issue.id === "number" ? String(issue.id) : null,
      commentText: comment ? adfText(comment.body) : null,
    };
  }
  return null;
}

/** NEXUS invocation from Jira's invocationType (docs/a2a-notes.md table). */
export function invocationOf(data: JiraData | null): Invocation {
  switch (data?.invocationType) {
    case "ISSUE_COMMENT_MENTION":
      return "mention";
    case "ISSUE_WORKFLOW_ASSIGNMENT":
    case "AUTOMATION":
      return "transition";
    case "ISSUE_ASSIGNMENT":
    case "ISSUE_MANUAL_TRIGGER":
      return "assign";
    default:
      return data ? "assign" : "chat";
  }
}

/** Plain text from a string or an Atlassian Document Format node, capped at 20000 characters. */
export function adfText(body: unknown): string | null {
  if (typeof body === "string") return body.slice(0, 20_000);
  if (typeof body !== "object" || body === null) return null;
  const out: string[] = [];
  const walk = (n: unknown, depth: number) => {
    if (depth > 50 || typeof n !== "object" || n === null) return;
    const node = n as { type?: unknown; text?: unknown; content?: unknown };
    if (typeof node.text === "string") out.push(node.text);
    if (Array.isArray(node.content)) for (const c of node.content) walk(c, depth + 1);
    if (node.type === "paragraph") out.push("\n");
  };
  walk(body, 0);
  return out.join("").trim().slice(0, 20_000);
}

export const textOf = (parts: readonly Part[]): string =>
  parts
    .map((p) => p.text)
    .filter((t): t is string => typeof t === "string")
    .join("\n")
    .slice(0, 20_000);

/** Whether the client renders A2UI (unconfirmed for Jira, so only when it says so). */
export const wantsA2ui = (m: A2aMessage, params: Record<string, unknown>): boolean =>
  !!(
    m.metadata?.a2uiRendererCapabilities ??
    (params.metadata as Record<string, unknown> | undefined)?.a2uiRendererCapabilities
  );

export const A2UI_EXTENSION = "https://a2ui.org/a2a-extension/a2ui/v1.0";
export const A2UI_MIME = "application/a2ui+json";

/** An A2UI approval surface for a plan; its buttons send {planId, planHash} back (unconfirmed). */
export function approvalSurface(planId: string, planHash: string, summary: string): Part {
  const ctx = [
    { key: "planId", value: { literalString: planId } },
    { key: "planHash", value: { literalString: planHash } },
  ];
  const surfaceId = `nexus-approval-${planId}`;
  return {
    data: {
      a2ui: [
        {
          surfaceUpdate: {
            surfaceId,
            components: [
              {
                id: "root",
                component: {
                  Column: { children: { explicitList: ["summary", "hash", "buttons"] } },
                },
              },
              { id: "summary", component: { Text: { text: { literalString: summary } } } },
              {
                id: "hash",
                component: { Text: { text: { literalString: `Plan ${shortHash(planHash)}` } } },
              },
              {
                id: "buttons",
                component: { Row: { children: { explicitList: ["approve", "reject"] } } },
              },
              { id: "approve-label", component: { Text: { text: { literalString: "Approve" } } } },
              { id: "reject-label", component: { Text: { text: { literalString: "Reject" } } } },
              {
                id: "approve",
                component: {
                  Button: {
                    child: "approve-label",
                    action: { name: "nexus.approve", context: ctx },
                  },
                },
              },
              {
                id: "reject",
                component: {
                  Button: { child: "reject-label", action: { name: "nexus.reject", context: ctx } },
                },
              },
            ],
          },
        },
        { beginRendering: { surfaceId, root: "root" } },
      ],
    },
    metadata: { mimeType: A2UI_MIME },
  };
}

/** A button event from the approval surface, in either A2UI event shape (unconfirmed). */
export function readA2uiDecision(
  parts: readonly Part[],
): { decision: "approved" | "rejected"; planId: string; planHash: string; note?: string } | null {
  for (const p of parts) {
    if (typeof p.data !== "object" || p.data === null) continue;
    const d = p.data as Record<string, unknown>;
    const ev = (d.userAction ?? d) as { name?: unknown; action?: unknown; context?: unknown };
    const name =
      typeof ev.name === "string" ? ev.name : typeof ev.action === "string" ? ev.action : null;
    if (name !== "nexus.approve" && name !== "nexus.reject") continue;
    const c = (typeof ev.context === "object" && ev.context !== null ? ev.context : {}) as Record<
      string,
      unknown
    >;
    if (typeof c.planId !== "string" || typeof c.planHash !== "string") return null;
    return {
      decision: name === "nexus.approve" ? "approved" : "rejected",
      planId: c.planId,
      planHash: c.planHash,
      ...(typeof c.note === "string" ? { note: c.note.slice(0, 1000) } : {}),
    };
  }
  return null;
}

// ── NEXUS task → A2A task ─────────────────────────────────────────────────────────────

export function agentMessage(
  text: string,
  ids: { contextId: string; taskId?: string },
  extra: Part[] = [],
): A2aMessage {
  return {
    messageId: randomUUID(),
    role: "ROLE_AGENT",
    parts: [{ text }, ...extra],
    contextId: ids.contextId,
    ...(ids.taskId ? { taskId: ids.taskId } : {}),
  };
}

/** The sentence Jira shows for the task now. */
export function statusText(s: TaskSnapshot): string {
  const { task, plan } = s;
  if (task.state === "clarifying" && task.clarify) {
    const opts = task.clarify.options;
    return opts.length > 0
      ? `${task.clarify.question}\n\nOptions: ${opts.join(", ")}`
      : task.clarify.question;
  }
  if (task.state === "awaiting_card" && plan) {
    const reasons = plan.plan.reasons
      .slice(0, 4)
      .map((r) => `- ${r.text}`)
      .join("\n");
    return `${plan.plan.summary}\n\n${reasons}${reasons ? "\n\n" : ""}Reply **approve** to run plan \`${shortHash(plan.plan.planHash)}\`, or **reject** with a reason.`;
  }
  return task.statusLine;
}

export interface ArtifactOptions {
  renderReceiptMarkdown?: (r: Receipt) => string;
}

export function artifactsOf(s: TaskSnapshot, opts: ArtifactOptions = {}): A2aArtifact[] {
  const out: A2aArtifact[] = [];
  if (s.context) {
    out.push({
      artifactId: `context-${s.task.taskId}`,
      name: "Context",
      description: "What NEXUS read before planning.",
      parts: [
        {
          data: {
            issueKey: s.context.issue.key,
            sources: s.context.sources.map((x) => ({ kind: x.kind, title: x.title, url: x.url })),
            inaccessible: s.context.inaccessible.length,
            readAt: s.context.readAt,
            origin: s.context.origin,
          },
        },
      ],
    });
  }
  if (s.plan && s.plan.plan.actions.length > 0) {
    const p = s.plan.plan;
    out.push({
      artifactId: `plan-${p.planId}`,
      name: "Plan",
      description: p.summary,
      parts: [
        {
          data: {
            planId: p.planId,
            planHash: p.planHash,
            status: p.status,
            actions: p.actions,
            verdict: p.policy.verdict,
            risk: p.policy.risk,
            approvers: p.policy.approvers,
            expiresAt: p.expiresAt,
            region: p.chosen?.region ?? null,
            notBefore: p.chosen?.notBefore ?? null,
            steps: p.steps.filter((x) => x.phase === "forward").map((x) => x.label),
          },
        },
      ],
    });
  }
  if (s.receipt) {
    const r = s.receipt;
    let text = `Receipt ${r.auditId}: ${r.outcome}. ${r.reason}`;
    if (opts.renderReceiptMarkdown) {
      try {
        text = opts.renderReceiptMarkdown(r);
      } catch {
        // keep the short line
      }
    }
    out.push({
      artifactId: `receipt-${r.receiptId}`,
      name: "Receipt",
      parts: [
        { text },
        { data: { receiptId: r.receiptId, auditId: r.auditId, outcome: r.outcome, hash: r.hash } },
      ],
    });
  }
  return out;
}

export function toA2aTask(s: TaskSnapshot, opts: ArtifactOptions = {}): A2aTask {
  const { task, plan } = s;
  const extra: Part[] = [];
  if (task.a2ui && task.state === "awaiting_card" && plan?.plan.status === "proposed") {
    extra.push(approvalSurface(plan.plan.planId, plan.plan.planHash, plan.plan.summary));
  }
  const artifacts = artifactsOf(s, opts);
  return {
    id: task.taskId,
    contextId: task.contextId,
    status: {
      state: a2aState(JIRA_TASK_STATE[task.state]),
      message: agentMessage(
        statusText(s),
        { contextId: task.contextId, taskId: task.taskId },
        extra,
      ),
      timestamp: task.updatedAt,
    },
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}
