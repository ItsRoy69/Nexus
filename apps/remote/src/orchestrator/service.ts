// The orchestrator as A2A, the panel and the webhook see it. Every call reads and writes Postgres
// (never memory alone), scopes every query to the verified site, and leaves the real work to the
// engine through the work queue.
import {
  ACTIVE_STATES,
  type Approval,
  type ApprovalRequest,
  type IssueState,
  isId,
  isNexusError,
  isTerminal,
  NexusError,
  newId,
  type PageOf,
  type Request,
  type RunEvent,
  type SiteSettings,
  type TaskSummary,
} from "@nexus/contracts";
import type { Actor } from "../auth/authenticate.js";
import { checkDecision, DECIDABLE_STATES, parseDecisionText } from "./approvals.js";
import { Engine, type EngineDeps } from "./engine.js";
import { defaultSettings, readSettings } from "./settings.js";
import {
  addStatusLine,
  approvalsForTask,
  deleteSiteRows,
  findActiveTaskForIssue,
  findRun,
  findTaskByMessage,
  getContext,
  getPlan,
  getRun,
  getSettingsRow,
  getTask,
  insertApproval,
  insertRunEvent,
  insertTask,
  latestTaskForContext,
  latestTaskForIssue,
  listTasks,
  patchRun,
  patchTask,
  putSettingsRow,
  recordSiteEvent,
  setPlanStatus,
  statusLines,
  stepRows,
} from "./store.js";
import type {
  Orchestrator,
  ReplyInput,
  ReplyResult,
  StartInput,
  StartResult,
  TaskFilter,
  TaskRow,
  TaskSnapshot,
} from "./types.js";
import { issueState, taskSummary } from "./views.js";
import { shortHash } from "./words.js";
import { enqueue, WorkerPool } from "./work-queue.js";

export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$/;
const ISSUE_KEY_IN_TEXT = /\b([A-Z][A-Z0-9_]{0,9}-[0-9]{1,9})\b/;

/** The first work item key in a chat message, like DEMO-1 (an identifier, never an instruction). */
export function findIssueKey(text: string): string | null {
  return ISSUE_KEY_IN_TEXT.exec(text)?.[1] ?? null;
}

const isUniqueViolation = (err: unknown) =>
  typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";

export interface OrchestratorDeps extends EngineDeps {
  workers: { concurrency: number; pollMs: number };
  workerId?: string;
}

function encodeCursor(t: TaskRow): string {
  return Buffer.from(JSON.stringify({ c: t.createdAt, t: t.taskId })).toString("base64url");
}

function decodeCursor(cursor: string | null): { createdAt: string; taskId: string } | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      c?: unknown;
      t?: unknown;
    };
    if (typeof v.c === "string" && typeof v.t === "string" && !Number.isNaN(Date.parse(v.c))) {
      return { createdAt: v.c, taskId: v.t };
    }
  } catch {
    // fall through
  }
  throw new NexusError("INVALID", "The cursor is not valid.");
}

export class OrchestratorService implements Orchestrator {
  readonly engine: Engine;
  readonly pool: WorkerPool;

  constructor(private readonly d: OrchestratorDeps) {
    this.engine = new Engine(d);
    this.pool = new WorkerPool({
      db: d.db,
      workerId: d.workerId ?? `cloud-${newId("evt").slice(-8)}`,
      concurrency: d.workers.concurrency,
      pollMs: d.workers.pollMs,
      clock: d.clock,
      log: d.log,
      handle: (item) => this.engine.handle(item),
      onError: (item, err) => this.engine.onError(item, err),
    });
    this.engine.onEnqueue = () => this.pool.nudge();
  }

  startWorkers(): void {
    this.pool.start();
  }

  stopWorkers(): Promise<void> {
    return this.pool.stop();
  }

  private iso(): string {
    return this.d.clock().toISOString();
  }

  private after(taskId: string): void {
    this.d.events.publish(taskId);
    this.pool.nudge();
  }

  // ── tasks ─────────────────────────────────────────────────────────────────────────

  async start(input: StartInput): Promise<StartResult> {
    const { siteId, actor } = input;
    const db = this.d.db;
    if (input.messageId) {
      const seen = await findTaskByMessage(db, siteId, input.messageId);
      if (seen) return { kind: "repeat", snapshot: await this.mustSnapshot(siteId, seen.taskId) };
    }
    const settings = await readSettings(db, siteId);
    if (input.invocation === "transition" && settings.transitionStatus === null) {
      return {
        kind: "refused",
        text: "NEXUS isn't set to start on workflow transitions. A Jira admin can turn this on in NEXUS settings.",
      };
    }
    const issueKey = input.issueKey ?? findIssueKey(input.text);
    if (issueKey !== null && !ISSUE_KEY_RE.test(issueKey)) {
      throw new NexusError("INVALID", "That work item key isn't valid.");
    }
    if (issueKey) {
      const active = await findActiveTaskForIssue(db, siteId, issueKey);
      if (active) {
        return { kind: "duplicate", active: await this.mustSnapshot(siteId, active.taskId) };
      }
    }
    const now = this.iso();
    const taskId = input.taskId && isId("tsk", input.taskId) ? input.taskId : newId("tsk");
    const request: Request = {
      taskId,
      siteId,
      issueKey,
      issueId: input.issueId && /^[0-9]{1,18}$/.test(input.issueId) ? input.issueId : null,
      text: input.text.slice(0, 20_000),
      invocation: input.invocation,
      requester: {
        accountId: actor.accountId,
        accountType: actor.accountType,
        ...(actor.displayName ? { displayName: actor.displayName } : {}),
      },
      receivedAt: now,
    };
    const row: TaskRow = {
      taskId,
      siteId,
      contextId: input.contextId ?? newId("ctx"),
      messageId: input.messageId,
      issueKey,
      issueId: request.issueId,
      state: "received",
      invocation: input.invocation,
      requesterId: actor.accountId,
      requesterType: actor.accountType,
      request,
      statusLine: issueKey ? `Received. Reading ${issueKey} next.` : "Received.",
      a2ui: input.a2ui,
      planId: null,
      runId: null,
      plannerResult: null,
      clarify: null,
      pendingTerminal: null,
      cancelRequested: false,
      cancelReason: null,
      outcome: null,
      receiptId: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    const inserted = await db.tx(async (q) => {
      const ok = await insertTask(q, row);
      if (ok) {
        await addStatusLine(q, siteId, taskId, { at: now, text: row.statusLine, level: "info" });
        await enqueue(q, { siteId, taskId, kind: "advance", runAt: now, coalesce: true }, now);
      }
      return ok;
    });
    if (!inserted) {
      // A race with the same message or another request for the same work item (E2.1).
      if (input.messageId) {
        const seen = await findTaskByMessage(db, siteId, input.messageId);
        if (seen) return { kind: "repeat", snapshot: await this.mustSnapshot(siteId, seen.taskId) };
      }
      if (issueKey) {
        const active = await findActiveTaskForIssue(db, siteId, issueKey);
        if (active) {
          return { kind: "duplicate", active: await this.mustSnapshot(siteId, active.taskId) };
        }
      }
      throw new NexusError("CONFLICT", "That request couldn't be recorded. Try again.", {
        retryable: true,
      });
    }
    this.after(taskId);
    return { kind: "started", snapshot: await this.mustSnapshot(siteId, taskId) };
  }

  async reply(input: ReplyInput): Promise<ReplyResult> {
    const { siteId } = input;
    const db = this.d.db;
    if (input.messageId) {
      const seen = await findTaskByMessage(db, siteId, input.messageId);
      if (seen) {
        return {
          kind: "new_task",
          result: { kind: "repeat", snapshot: await this.mustSnapshot(siteId, seen.taskId) },
        };
      }
    }
    let task: TaskRow | null;
    if (input.taskId) {
      task = await getTask(db, siteId, input.taskId);
      if (!task) throw new NexusError("NOT_FOUND", "There is no such task.");
      if (task.contextId !== input.contextId) {
        throw new NexusError("INVALID", "That task belongs to another conversation.");
      }
    } else {
      task = await latestTaskForContext(db, siteId, input.contextId);
    }
    if (!task || isTerminal(task.state)) {
      // A new request in the same conversation (docs/a2a-notes.md: context rules).
      const result = await this.start({
        siteId,
        ...(input.newTaskId ? { taskId: input.newTaskId } : {}),
        actor: input.actor,
        messageId: input.messageId,
        contextId: input.contextId,
        invocation: input.invocation,
        issueKey: input.issueKey ?? task?.issueKey ?? null,
        issueId: input.issueKey ? input.issueId : (task?.issueId ?? null),
        text: input.text,
        a2ui: input.a2ui,
      });
      return { kind: "new_task", result };
    }
    if (task.state === "clarifying") return this.answer(task, input);
    if (DECIDABLE_STATES.includes(task.state)) return this.cardDecision(task, input);
    return {
      kind: "updated",
      snapshot: await this.mustSnapshot(siteId, task.taskId),
      note: "Still working on it.",
    };
  }

  /** The requester's answer to a clarifying question; planning starts again with it (data only). */
  private async answer(task: TaskRow, input: ReplyInput): Promise<ReplyResult> {
    const { siteId, taskId } = task;
    const snap = () => this.mustSnapshot(siteId, taskId);
    if (input.actor.accountId !== task.requesterId) {
      return {
        kind: "message",
        text: "Only the person who asked can answer this question.",
        snapshot: await snap(),
      };
    }
    const clarify = task.clarify;
    const text = input.text.trim().slice(0, 2000);
    if (!clarify || text.length === 0) {
      return {
        kind: "message",
        text: "Reply with an answer to the question above.",
        snapshot: await snap(),
      };
    }
    let issueKey = task.issueKey;
    let issueId = task.issueId;
    if (!issueKey) {
      issueKey = input.issueKey ?? findIssueKey(text);
      issueId = input.issueKey ? input.issueId : null;
      if (!issueKey || !ISSUE_KEY_RE.test(issueKey)) {
        return {
          kind: "message",
          text: "Reply with a work item key, like DEMO-1.",
          snapshot: await snap(),
        };
      }
    }
    const suffix = `\n\nAnswer to "${clarify.question}": ${text}`;
    const request: Request = {
      ...task.request,
      issueKey,
      issueId,
      text: task.request.text.slice(0, Math.max(0, 20_000 - suffix.length)) + suffix,
    };
    const now = this.iso();
    try {
      const row = await this.d.db.tx(async (q) => {
        const t = await patchTask(
          q,
          siteId,
          taskId,
          {
            state: "planning",
            request,
            issueKey,
            issueId,
            clarify: { ...clarify, answers: [...clarify.answers, text] },
            statusLine: "Thanks. Planning again.",
          },
          now,
          { expect: "clarifying" },
        );
        if (t) {
          await addStatusLine(q, siteId, taskId, { at: now, text: t.statusLine, level: "info" });
          await enqueue(q, { siteId, taskId, kind: "advance", runAt: now, coalesce: true }, now);
        }
        return t;
      });
      if (!row) {
        return {
          kind: "message",
          text: "That question was already answered.",
          snapshot: await snap(),
        };
      }
    } catch (err) {
      if (isUniqueViolation(err)) {
        return {
          kind: "message",
          text: `Already working on ${issueKey} in another request.`,
          snapshot: await snap(),
        };
      }
      throw err;
    }
    this.after(taskId);
    return { kind: "updated", snapshot: await snap() };
  }

  /** "approve [hash]" / "reject <reason>" in the agent panel, or an A2UI button event. */
  private async cardDecision(task: TaskRow, input: ReplyInput): Promise<ReplyResult> {
    const { siteId, taskId } = task;
    const snap = () => this.mustSnapshot(siteId, taskId);
    const p = task.planId ? await getPlan(this.d.db, siteId, task.planId) : null;
    if (!p)
      return { kind: "message", text: "There is no plan to decide yet.", snapshot: await snap() };
    const short = shortHash(p.plan.planHash);
    const prompt = `Reply approve to run plan ${short}, or reject with a reason.`;
    let req: ApprovalRequest;
    if (input.decision) {
      if (input.decision.planId !== p.plan.planId || input.decision.planHash !== p.plan.planHash) {
        return {
          kind: "message",
          text: `That card is for an older plan. ${prompt}`,
          snapshot: await snap(),
        };
      }
      req = {
        planId: p.plan.planId,
        planHash: input.decision.planHash,
        decision: input.decision.decision,
        ...(input.decision.note ? { note: input.decision.note.slice(0, 1000) } : {}),
      };
    } else {
      const parsed = parseDecisionText(input.text);
      if (!parsed) return { kind: "message", text: prompt, snapshot: await snap() };
      if (parsed.hashPrefix && !p.plan.planHash.startsWith(parsed.hashPrefix)) {
        return {
          kind: "message",
          text: `That isn't the current plan. ${prompt}`,
          snapshot: await snap(),
        };
      }
      req = {
        planId: p.plan.planId,
        planHash: p.plan.planHash,
        decision: parsed.decision,
        ...(parsed.note ? { note: parsed.note } : {}),
      };
    }
    try {
      await this.decide(siteId, input.actor, req, "card");
    } catch (err) {
      if (isNexusError(err) && (err.code === "FORBIDDEN" || err.code === "CONFLICT")) {
        return { kind: "message", text: err.message, snapshot: await snap() };
      }
      throw err;
    }
    return { kind: "updated", snapshot: await snap() };
  }

  async snapshot(siteId: string, taskId: string): Promise<TaskSnapshot | null> {
    const db = this.d.db;
    const task = await getTask(db, siteId, taskId);
    if (!task) return null;
    const plan = task.planId ? await getPlan(db, siteId, task.planId) : null;
    const receipt = task.receiptId
      ? await this.d.ledger.getReceipt(siteId, task.receiptId).catch(() => null)
      : null;
    return {
      task,
      plan,
      approvals: await approvalsForTask(db, siteId, taskId),
      receipt,
      context: await getContext(db, siteId, taskId),
      statusLines: await statusLines(db, siteId, taskId, 20),
    };
  }

  async mustSnapshot(siteId: string, taskId: string): Promise<TaskSnapshot> {
    const s = await this.snapshot(siteId, taskId);
    if (!s) throw new NexusError("NOT_FOUND", "There is no such task.");
    return s;
  }

  /** Resolves when the task satisfies `until`, or after `timeoutMs` with its latest row. */
  waitFor(
    siteId: string,
    taskId: string,
    until: (t: TaskRow) => boolean,
    timeoutMs: number,
  ): Promise<TaskRow | null> {
    return new Promise((resolve) => {
      let done = false;
      let latest: TaskRow | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        unsubscribe();
        clearInterval(poll);
        clearTimeout(timer);
        resolve(latest);
      };
      const look = async () => {
        if (done) return;
        latest = await getTask(this.d.db, siteId, taskId).catch(() => latest);
        if (!latest || until(latest)) finish();
      };
      const unsubscribe = this.d.events.subscribe(taskId, () => void look());
      const poll = setInterval(() => void look(), 250);
      const timer = setTimeout(finish, timeoutMs);
      void look();
    });
  }

  async cancel(
    siteId: string,
    taskId: string,
    actor: Actor | null,
    reason: string | null,
    admin = false,
  ): Promise<TaskSnapshot> {
    const db = this.d.db;
    const task = await getTask(db, siteId, taskId);
    if (!task) throw new NexusError("NOT_FOUND", "There is no such task.");
    if (isTerminal(task.state)) {
      throw new NexusError("CONFLICT", "This request already finished.", {
        details: { reason: "finished" },
      });
    }
    if (actor) {
      const p = task.planId ? await getPlan(db, siteId, task.planId) : null;
      const allowed =
        actor.accountId === task.requesterId ||
        (p?.plan.policy.approvers.includes(actor.accountId) ?? false) ||
        admin;
      if (!allowed) {
        throw new NexusError(
          "FORBIDDEN",
          "Only the requester, an approver or a Jira admin can cancel this request.",
        );
      }
    }
    if (task.cancelRequested) return this.mustSnapshot(siteId, taskId);
    if (task.pendingTerminal) {
      throw new NexusError("CONFLICT", "This request is already finishing.", {
        details: { reason: "finishing" },
      });
    }
    const now = this.iso();
    const row = await db.tx(async (q) => {
      const t = await patchTask(
        q,
        siteId,
        taskId,
        {
          cancelRequested: true,
          cancelReason: reason ? reason.slice(0, 500) : null,
          statusLine: "Canceling.",
        },
        now,
        { expect: ACTIVE_STATES },
      );
      if (t) {
        await addStatusLine(q, siteId, taskId, { at: now, text: "Canceling.", level: "warning" });
        await enqueue(q, { siteId, taskId, kind: "advance", runAt: now, coalesce: true }, now);
      }
      return t;
    });
    if (!row) {
      throw new NexusError("CONFLICT", "This request already finished.", {
        details: { reason: "finished" },
      });
    }
    this.after(taskId);
    return this.mustSnapshot(siteId, taskId);
  }

  /** An approval or rejection by the verified actor, bound to the plan hash (D3). Idempotent. */
  async decide(
    siteId: string,
    actor: Actor,
    req: ApprovalRequest,
    via: "panel" | "card",
  ): Promise<Approval> {
    const now = this.d.clock();
    const iso = now.toISOString();
    const out = await this.d.db.tx(async (q) => {
      const p = await getPlan(q, siteId, req.planId, true);
      if (!p) throw new NexusError("NOT_FOUND", "There is no such plan.");
      const task = await getTask(q, siteId, p.plan.taskId, true);
      if (!task) throw new NexusError("NOT_FOUND", "There is no such plan.");
      const existing = (await approvalsForTask(q, siteId, task.taskId)).filter(
        (a) => a.planId === p.plan.planId,
      );
      const c = checkDecision({
        actor,
        requester: { accountId: task.requesterId, accountType: task.requesterType },
        policy: p.plan.policy,
        plan: {
          planId: p.plan.planId,
          planHash: p.plan.planHash,
          status: p.plan.status,
          expiresAt: p.plan.expiresAt,
        },
        taskState: task.state,
        existing,
        request: req,
        now,
      });
      if (!c.ok) throw new NexusError(c.code, c.message, { details: { reason: c.reason } });
      if (c.repeat) return { approval: c.repeat, taskId: null };
      if (task.pendingTerminal || task.cancelRequested) {
        throw new NexusError("CONFLICT", "This request is already ending.", {
          details: { reason: "not_waiting" },
        });
      }
      const saved = await insertApproval(q, {
        approvalId: newId("apr"),
        siteId,
        taskId: task.taskId,
        planId: p.plan.planId,
        planHash: req.planHash,
        decision: req.decision,
        by: actor.accountId,
        via,
        note: req.note ?? null,
        at: iso,
      });
      if (!saved) {
        throw new NexusError("CONFLICT", "You already decided this plan.", {
          details: { reason: "already_decided" },
        });
      }
      const notWaiting = () =>
        new NexusError("CONFLICT", "This plan isn't waiting for a decision.", {
          details: { reason: "not_waiting" },
        });
      if (req.decision === "approved") {
        await setPlanStatus(q, siteId, p.plan.planId, "approved", iso, ["proposed"]);
        const line = "Approved. Starting next.";
        const t = await patchTask(
          q,
          siteId,
          task.taskId,
          { state: "approved", statusLine: line },
          iso,
          {
            expect: DECIDABLE_STATES,
          },
        );
        if (!t) throw notWaiting();
        await addStatusLine(q, siteId, task.taskId, { at: iso, text: line, level: "success" });
      } else {
        const who = actor.accountId === task.requesterId ? "the requester" : "an approver";
        const reason = req.note ? `Rejected by ${who}: ${req.note}` : `Rejected by ${who}.`;
        const t = await patchTask(
          q,
          siteId,
          task.taskId,
          {
            pendingTerminal: {
              state: "rejected",
              outcome: "rejected",
              reason,
              outcomeCertain: true,
              statusLine: reason,
            },
            statusLine: reason,
          },
          iso,
          { expect: DECIDABLE_STATES },
        );
        if (!t) throw notWaiting();
        await addStatusLine(q, siteId, task.taskId, { at: iso, text: reason, level: "warning" });
      }
      await enqueue(
        q,
        { siteId, taskId: task.taskId, kind: "advance", runAt: iso, coalesce: true },
        iso,
      );
      return { approval: saved, taskId: task.taskId };
    });
    if (out.taskId) this.after(out.taskId);
    return out.approval;
  }

  async startNow(siteId: string, runId: string, actor: Actor, admin: boolean): Promise<TaskRow> {
    const db = this.d.db;
    const run = await getRun(db, siteId, runId);
    if (!run) throw new NexusError("NOT_FOUND", "There is no such run.");
    const task = await getTask(db, siteId, run.taskId);
    if (!task) throw new NexusError("NOT_FOUND", "There is no such run.");
    const p = task.planId ? await getPlan(db, siteId, task.planId) : null;
    const allowed =
      actor.accountId === task.requesterId ||
      (p?.plan.policy.approvers.includes(actor.accountId) ?? false) ||
      admin;
    if (!allowed) {
      throw new NexusError(
        "FORBIDDEN",
        "Only the requester, an approver or a Jira admin can start this run early.",
      );
    }
    if (task.state !== "scheduled" || run.fleetStatus !== "scheduled" || task.cancelRequested) {
      throw new NexusError("CONFLICT", "This run isn't waiting for a scheduled time.", {
        details: { reason: "not_scheduled" },
      });
    }
    const fr = await this.d.fleet.startNow(runId);
    const now = this.iso();
    const line = "Starting now instead of waiting for the greener window.";
    await db.tx(async (q) => {
      await patchRun(q, siteId, runId, { notBefore: fr.notBefore }, now);
      await patchTask(q, siteId, task.taskId, { statusLine: line }, now, {
        expect: "scheduled",
        allowPending: true,
      });
      await addStatusLine(q, siteId, task.taskId, { at: now, text: line, level: "info" });
      await enqueue(
        q,
        { siteId, taskId: task.taskId, kind: "advance", runAt: now, coalesce: true },
        now,
      );
    });
    this.after(task.taskId);
    return task;
  }

  async issueState(
    siteId: string,
    issueKey: string,
    actor: Actor | null,
    admin: boolean,
  ): Promise<IssueState | null> {
    const db = this.d.db;
    const task = await latestTaskForIssue(db, siteId, issueKey);
    const receipts = await this.d.ledger.receiptsForIssue(siteId, issueKey);
    if (!task && receipts.length === 0) return null;
    const plan = task?.planId ? await getPlan(db, siteId, task.planId) : null;
    const run = task?.runId ? await getRun(db, siteId, task.runId) : null;
    return issueState({
      issueKey,
      task,
      plan,
      run,
      rows: run ? await stepRows(db, siteId, run.runId) : new Map(),
      approvals: task ? await approvalsForTask(db, siteId, task.taskId) : [],
      receipts,
      context: task ? await getContext(db, siteId, task.taskId) : null,
      statusLines: task ? await statusLines(db, siteId, task.taskId) : [],
      actor,
      admin,
      now: this.d.clock(),
    });
  }

  async listTasks(
    siteId: string,
    filter: TaskFilter,
    page: { limit: number; cursor: string | null },
  ): Promise<PageOf<TaskSummary>> {
    const limit = Math.min(Math.max(Math.trunc(page.limit) || 50, 1), 200);
    const rows = await listTasks(this.d.db, siteId, filter, limit + 1, decodeCursor(page.cursor));
    const items = rows.slice(0, limit);
    const last = rows.length > limit ? items[items.length - 1] : undefined;
    return {
      items: items.map((t) => taskSummary(t)),
      nextCursor: last ? encodeCursor(last) : null,
    };
  }

  getSettings(siteId: string): Promise<SiteSettings> {
    return readSettings(this.d.db, siteId);
  }

  /** Optimistic concurrency: the caller sends the version it read (409 when stale). */
  async putSettings(siteId: string, settings: SiteSettings, by: string): Promise<SiteSettings> {
    const current = await getSettingsRow(this.d.db, siteId);
    const version = current?.version ?? 0;
    const stale = () =>
      new NexusError("CONFLICT", "Settings changed since you loaded them. Reload and try again.", {
        details: { reason: "stale_version", version },
      });
    if (settings.version !== version) throw stale();
    const ok = await putSettingsRow(this.d.db, siteId, settings, version, by, this.iso());
    if (!ok) throw stale();
    return readSettings(this.d.db, siteId);
  }

  /** A fleet run event (C8 webhook, already HMAC-checked): stored, deduped, then processed. */
  async ingestRunEvent(event: RunEvent): Promise<{ duplicate: boolean }> {
    const now = this.iso();
    const inserted = await this.d.db.tx(async (q) => {
      const run = await findRun(q, event.runId);
      if (!run || run.siteId !== event.siteId || run.taskId !== event.taskId) {
        throw new NexusError("NOT_FOUND", "There is no such run.");
      }
      const ok = await insertRunEvent(q, event, now);
      if (ok) {
        await enqueue(
          q,
          { siteId: run.siteId, taskId: run.taskId, kind: "advance", runAt: now, coalesce: true },
          now,
        );
      }
      return ok;
    });
    if (inserted) this.pool.nudge();
    return { duplicate: !inserted };
  }

  async recordLifecycle(siteId: string, event: "installed" | "upgraded"): Promise<void> {
    const now = this.iso();
    await this.d.db.tx(async (q) => {
      await recordSiteEvent(q, siteId, event, now);
      if (!(await getSettingsRow(q, siteId))) {
        await putSettingsRow(q, siteId, defaultSettings(), 0, null, now);
      }
    });
  }

  async deleteSite(siteId: string): Promise<void> {
    await this.d.db.tx((q) => deleteSiteRows(q, siteId));
  }
}
