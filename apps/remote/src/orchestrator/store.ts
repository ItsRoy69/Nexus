// Postgres access for the core schema (owner of core: the orchestrator). Every query filters by
// site. State changes are compare-and-set on the expected state, so a concurrent change (a cancel,
// an approval) is never overwritten: the loser sees `null` and stops.
import type {
  Approval,
  Plan,
  PlannerResult,
  Request,
  RunEvent,
  SiteSettings,
  StatusLine,
  TaskState,
  WorkContext,
} from "@nexus/contracts";
import { TERMINAL_STATES } from "@nexus/contracts";
import type { Queryable } from "../db/types.js";
import type {
  ClarifyState,
  FleetRunStatus,
  PendingTerminal,
  PlanExtras,
  PlanRow,
  RunPhase,
  RunRow,
  RunStepRow,
  TaskRow,
} from "./types.js";

type Row = Record<string, unknown>;
const json = (v: unknown): string => JSON.stringify(v);

// ── tasks ─────────────────────────────────────────────────────────────────────────────

const TASK_COLUMNS = `task_id, site_id, context_id, message_id, issue_key, issue_id, state, invocation,
  requester_id, requester_type, request, status_line, a2ui, plan_id, run_id, planner_result, clarify,
  pending_terminal, cancel_requested, cancel_reason, outcome, receipt_id, created_at, updated_at, finished_at`;

function toTask(r: Row): TaskRow {
  return {
    taskId: r.task_id as string,
    siteId: r.site_id as string,
    contextId: r.context_id as string,
    messageId: (r.message_id as string | null) ?? null,
    issueKey: (r.issue_key as string | null) ?? null,
    issueId: (r.issue_id as string | null) ?? null,
    state: r.state as TaskState,
    invocation: r.invocation as TaskRow["invocation"],
    requesterId: r.requester_id as string,
    requesterType: r.requester_type as TaskRow["requesterType"],
    request: r.request as Request,
    statusLine: r.status_line as string,
    a2ui: r.a2ui as boolean,
    planId: (r.plan_id as string | null) ?? null,
    runId: (r.run_id as string | null) ?? null,
    plannerResult: (r.planner_result as PlannerResult | null) ?? null,
    clarify: (r.clarify as ClarifyState | null) ?? null,
    pendingTerminal: (r.pending_terminal as PendingTerminal | null) ?? null,
    cancelRequested: r.cancel_requested as boolean,
    cancelReason: (r.cancel_reason as string | null) ?? null,
    outcome: (r.outcome as TaskRow["outcome"]) ?? null,
    receiptId: (r.receipt_id as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    finishedAt: (r.finished_at as string | null) ?? null,
  };
}

export async function insertTask(q: Queryable, t: TaskRow): Promise<boolean> {
  const r = await q.query(
    `INSERT INTO core.tasks (${TASK_COLUMNS})
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18::jsonb,
             $19,$20,$21,$22,$23,$24,$25)
     ON CONFLICT DO NOTHING`,
    [
      t.taskId,
      t.siteId,
      t.contextId,
      t.messageId,
      t.issueKey,
      t.issueId,
      t.state,
      t.invocation,
      t.requesterId,
      t.requesterType,
      json(t.request),
      t.statusLine,
      t.a2ui,
      t.planId,
      t.runId,
      t.plannerResult === null ? null : json(t.plannerResult),
      t.clarify === null ? null : json(t.clarify),
      t.pendingTerminal === null ? null : json(t.pendingTerminal),
      t.cancelRequested,
      t.cancelReason,
      t.outcome,
      t.receiptId,
      t.createdAt,
      t.updatedAt,
      t.finishedAt,
    ],
  );
  return (r.rowCount ?? 0) === 1;
}

export async function getTask(
  q: Queryable,
  siteId: string,
  taskId: string,
  lock = false,
): Promise<TaskRow | null> {
  const r = await q.query(
    `SELECT ${TASK_COLUMNS} FROM core.tasks WHERE site_id = $1 AND task_id = $2${lock ? " FOR UPDATE" : ""}`,
    [siteId, taskId],
  );
  return r.rows[0] ? toTask(r.rows[0]) : null;
}

export async function findTaskByMessage(
  q: Queryable,
  siteId: string,
  messageId: string,
): Promise<TaskRow | null> {
  const r = await q.query(
    `SELECT ${TASK_COLUMNS} FROM core.tasks WHERE site_id = $1 AND message_id = $2`,
    [siteId, messageId],
  );
  return r.rows[0] ? toTask(r.rows[0]) : null;
}

const TERMINAL_SQL = `(${TERMINAL_STATES.map((s) => `'${s}'`).join(", ")})`;

export async function findActiveTaskForIssue(
  q: Queryable,
  siteId: string,
  issueKey: string,
): Promise<TaskRow | null> {
  const r = await q.query(
    `SELECT ${TASK_COLUMNS} FROM core.tasks
      WHERE site_id = $1 AND issue_key = $2 AND state NOT IN ${TERMINAL_SQL}
      ORDER BY created_at DESC LIMIT 1`,
    [siteId, issueKey],
  );
  return r.rows[0] ? toTask(r.rows[0]) : null;
}

export async function latestTaskForIssue(
  q: Queryable,
  siteId: string,
  issueKey: string,
): Promise<TaskRow | null> {
  const r = await q.query(
    `SELECT ${TASK_COLUMNS} FROM core.tasks WHERE site_id = $1 AND issue_key = $2
      ORDER BY (state NOT IN ${TERMINAL_SQL}) DESC, created_at DESC, task_id DESC LIMIT 1`,
    [siteId, issueKey],
  );
  return r.rows[0] ? toTask(r.rows[0]) : null;
}

export async function latestTaskForContext(
  q: Queryable,
  siteId: string,
  contextId: string,
): Promise<TaskRow | null> {
  const r = await q.query(
    `SELECT ${TASK_COLUMNS} FROM core.tasks WHERE site_id = $1 AND context_id = $2
      ORDER BY created_at DESC, task_id DESC LIMIT 1`,
    [siteId, contextId],
  );
  return r.rows[0] ? toTask(r.rows[0]) : null;
}

export interface TaskPatch {
  state?: TaskState;
  statusLine?: string;
  issueKey?: string | null;
  issueId?: string | null;
  request?: Request;
  planId?: string | null;
  runId?: string | null;
  plannerResult?: PlannerResult | null;
  clarify?: ClarifyState | null;
  pendingTerminal?: PendingTerminal | null;
  cancelRequested?: boolean;
  cancelReason?: string | null;
  outcome?: TaskRow["outcome"];
  receiptId?: string | null;
}

const TASK_FIELDS: Record<keyof TaskPatch, { col: string; json?: boolean }> = {
  state: { col: "state" },
  statusLine: { col: "status_line" },
  issueKey: { col: "issue_key" },
  issueId: { col: "issue_id" },
  request: { col: "request", json: true },
  planId: { col: "plan_id" },
  runId: { col: "run_id" },
  plannerResult: { col: "planner_result", json: true },
  clarify: { col: "clarify", json: true },
  pendingTerminal: { col: "pending_terminal", json: true },
  cancelRequested: { col: "cancel_requested" },
  cancelReason: { col: "cancel_reason" },
  outcome: { col: "outcome" },
  receiptId: { col: "receipt_id" },
};

export interface PatchOptions {
  expect?: TaskState | readonly TaskState[];
  allowPending?: boolean;
}

/**
 * Updates a task. With `expect`, only when it is still in that state (and, unless `allowPending`,
 * has no pending end): returns null when someone else moved it first.
 */
export async function patchTask(
  q: Queryable,
  siteId: string,
  taskId: string,
  patch: TaskPatch,
  now: string,
  opts: PatchOptions = {},
): Promise<TaskRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [siteId, taskId, now];
  for (const [key, value] of Object.entries(patch) as [keyof TaskPatch, unknown][]) {
    if (value === undefined) continue;
    const f = TASK_FIELDS[key];
    params.push(f.json && value !== null ? json(value) : value);
    sets.push(`${f.col} = $${params.length}${f.json ? "::jsonb" : ""}`);
  }
  sets.push("updated_at = $3");
  if (patch.state !== undefined && TERMINAL_STATES.includes(patch.state)) {
    sets.push("finished_at = $3");
  }
  let where = "site_id = $1 AND task_id = $2";
  if (opts.expect !== undefined) {
    const states = typeof opts.expect === "string" ? [opts.expect] : [...opts.expect];
    params.push(states);
    where += ` AND state = ANY($${params.length}::text[])`;
    if (!opts.allowPending) where += " AND pending_terminal IS NULL";
  }
  const sql = `UPDATE core.tasks SET ${sets.join(", ")} WHERE ${where} RETURNING ${TASK_COLUMNS}`;
  const r = await q.query(sql, params);
  return r.rows[0] ? toTask(r.rows[0]) : null;
}

export async function listTasks(
  q: Queryable,
  siteId: string,
  filter: { state?: TaskState; issueKey?: string },
  limit: number,
  cursor: { createdAt: string; taskId: string } | null,
): Promise<TaskRow[]> {
  const params: unknown[] = [siteId];
  let where = "site_id = $1";
  if (filter.state) {
    params.push(filter.state);
    where += ` AND state = $${params.length}`;
  }
  if (filter.issueKey) {
    params.push(filter.issueKey);
    where += ` AND issue_key = $${params.length}`;
  }
  if (cursor) {
    params.push(cursor.createdAt, cursor.taskId);
    where += ` AND (created_at, task_id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  params.push(limit);
  const r = await q.query(
    `SELECT ${TASK_COLUMNS} FROM core.tasks WHERE ${where}
      ORDER BY created_at DESC, task_id DESC LIMIT $${params.length}`,
    params,
  );
  return r.rows.map(toTask);
}

// ── contexts ──────────────────────────────────────────────────────────────────────────

export async function saveContext(
  q: Queryable,
  siteId: string,
  taskId: string,
  ctx: WorkContext,
): Promise<void> {
  await q.query(
    `INSERT INTO core.task_contexts (task_id, site_id, context, read_at) VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (task_id) DO UPDATE SET context = EXCLUDED.context, read_at = EXCLUDED.read_at`,
    [taskId, siteId, json(ctx), ctx.readAt],
  );
}

export async function getContext(
  q: Queryable,
  siteId: string,
  taskId: string,
): Promise<WorkContext | null> {
  const r = await q.query(
    "SELECT context FROM core.task_contexts WHERE site_id = $1 AND task_id = $2",
    [siteId, taskId],
  );
  return (r.rows[0]?.context as WorkContext | undefined) ?? null;
}

// ── plans ─────────────────────────────────────────────────────────────────────────────

export async function insertPlan(q: Queryable, plan: Plan, extras: PlanExtras): Promise<void> {
  await q.query(
    `INSERT INTO core.plans (plan_id, site_id, task_id, plan, plan_hash, status, extras, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9, $9)`,
    [
      plan.planId,
      plan.siteId,
      plan.taskId,
      json(plan),
      plan.planHash,
      plan.status,
      json(extras),
      plan.expiresAt,
      plan.createdAt,
    ],
  );
}

function toPlan(r: Row): PlanRow {
  const plan = r.plan as Plan;
  return { plan: { ...plan, status: r.status as Plan["status"] }, extras: r.extras as PlanExtras };
}

export async function getPlan(
  q: Queryable,
  siteId: string,
  planId: string,
  lock = false,
): Promise<PlanRow | null> {
  const r = await q.query(
    `SELECT plan, status, extras FROM core.plans WHERE site_id = $1 AND plan_id = $2${lock ? " FOR UPDATE" : ""}`,
    [siteId, planId],
  );
  return r.rows[0] ? toPlan(r.rows[0]) : null;
}

export async function setPlanStatus(
  q: Queryable,
  siteId: string,
  planId: string,
  status: Plan["status"],
  now: string,
  expect?: Plan["status"][],
): Promise<boolean> {
  const params: unknown[] = [siteId, planId, status, now];
  let where = "site_id = $1 AND plan_id = $2";
  if (expect) {
    params.push(expect);
    where += " AND status = ANY($5::text[])";
  }
  const r = await q.query(
    `UPDATE core.plans SET status = $3, updated_at = $4 WHERE ${where}`,
    params,
  );
  return (r.rowCount ?? 0) === 1;
}

// ── approvals ─────────────────────────────────────────────────────────────────────────

function toApproval(r: Row): Approval {
  return {
    approvalId: r.approval_id as string,
    siteId: r.site_id as string,
    taskId: r.task_id as string,
    planId: r.plan_id as string,
    planHash: r.plan_hash as string,
    decision: r.decision as Approval["decision"],
    by: r.by_account as string,
    via: r.via as Approval["via"],
    note: (r.note as string | null) ?? null,
    at: r.at as string,
  };
}

export async function insertApproval(q: Queryable, a: Approval): Promise<Approval | null> {
  const r = await q.query(
    `INSERT INTO core.approvals (approval_id, site_id, task_id, plan_id, plan_hash, decision, by_account, via, note, at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (plan_id, by_account) DO NOTHING RETURNING *`,
    [a.approvalId, a.siteId, a.taskId, a.planId, a.planHash, a.decision, a.by, a.via, a.note, a.at],
  );
  return r.rows[0] ? toApproval(r.rows[0]) : null;
}

export async function approvalsForTask(
  q: Queryable,
  siteId: string,
  taskId: string,
): Promise<Approval[]> {
  const r = await q.query(
    "SELECT * FROM core.approvals WHERE site_id = $1 AND task_id = $2 ORDER BY at, approval_id",
    [siteId, taskId],
  );
  return r.rows.map(toApproval);
}

// ── runs and steps ────────────────────────────────────────────────────────────────────

function toRun(r: Row): RunRow {
  return {
    runId: r.run_id as string,
    siteId: r.site_id as string,
    taskId: r.task_id as string,
    planId: r.plan_id as string,
    fleetStatus: r.fleet_status as FleetRunStatus,
    phase: r.phase as RunPhase,
    compensationReason: (r.compensation_reason as RunRow["compensationReason"]) ?? null,
    failureReason: (r.failure_reason as string | null) ?? null,
    queuePosition: (r.queue_position as number | null) ?? null,
    notBefore: (r.not_before as string | null) ?? null,
    outcome: (r.outcome as RunRow["outcome"]) ?? null,
    outcomeCertain: r.outcome_certain as boolean,
    closeReason: (r.close_reason as string | null) ?? null,
    warnings: r.warnings as string[],
    offlineNodes: r.offline_nodes as string[],
    lastSeq: r.last_seq as number,
    cpuMs: r.cpu_ms as number,
    startedAt: (r.started_at as string | null) ?? null,
    finishedAt: (r.finished_at as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export async function insertRun(
  q: Queryable,
  run: Pick<RunRow, "runId" | "siteId" | "taskId" | "planId" | "notBefore" | "createdAt">,
  stepIds: string[],
): Promise<void> {
  await q.query(
    `INSERT INTO core.runs (run_id, site_id, task_id, plan_id, fleet_status, phase, not_before, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'creating', 'forward', $5, $6, $6) ON CONFLICT (run_id) DO NOTHING`,
    [run.runId, run.siteId, run.taskId, run.planId, run.notBefore, run.createdAt],
  );
  if (stepIds.length > 0) {
    await q.query(
      `INSERT INTO core.run_steps (run_id, step_id, site_id, status)
       SELECT $1, s, $2, 'pending' FROM unnest($3::text[]) AS s ON CONFLICT DO NOTHING`,
      [run.runId, run.siteId, stepIds],
    );
  }
}

export async function getRun(
  q: Queryable,
  siteId: string,
  runId: string,
  lock = false,
): Promise<RunRow | null> {
  const r = await q.query(
    `SELECT * FROM core.runs WHERE site_id = $1 AND run_id = $2${lock ? " FOR UPDATE" : ""}`,
    [siteId, runId],
  );
  return r.rows[0] ? toRun(r.rows[0]) : null;
}

/** For the webhook: find a run by ID alone, then check its site against the event. */
export async function findRun(q: Queryable, runId: string): Promise<RunRow | null> {
  const r = await q.query("SELECT * FROM core.runs WHERE run_id = $1", [runId]);
  return r.rows[0] ? toRun(r.rows[0]) : null;
}

export interface RunPatch {
  fleetStatus?: FleetRunStatus;
  phase?: RunPhase;
  compensationReason?: RunRow["compensationReason"];
  failureReason?: string | null;
  queuePosition?: number | null;
  notBefore?: string | null;
  outcome?: RunRow["outcome"];
  outcomeCertain?: boolean;
  closeReason?: string | null;
  warnings?: string[];
  offlineNodes?: string[];
  lastSeq?: number;
  cpuMs?: number;
  startedAt?: string | null;
  finishedAt?: string | null;
}

const RUN_FIELDS: Record<keyof RunPatch, { col: string; json?: boolean }> = {
  fleetStatus: { col: "fleet_status" },
  phase: { col: "phase" },
  compensationReason: { col: "compensation_reason" },
  failureReason: { col: "failure_reason" },
  queuePosition: { col: "queue_position" },
  notBefore: { col: "not_before" },
  outcome: { col: "outcome" },
  outcomeCertain: { col: "outcome_certain" },
  closeReason: { col: "close_reason" },
  warnings: { col: "warnings", json: true },
  offlineNodes: { col: "offline_nodes", json: true },
  lastSeq: { col: "last_seq" },
  cpuMs: { col: "cpu_ms" },
  startedAt: { col: "started_at" },
  finishedAt: { col: "finished_at" },
};

export async function patchRun(
  q: Queryable,
  siteId: string,
  runId: string,
  patch: RunPatch,
  now: string,
): Promise<RunRow | null> {
  const sets: string[] = ["updated_at = $3"];
  const params: unknown[] = [siteId, runId, now];
  for (const [key, value] of Object.entries(patch) as [keyof RunPatch, unknown][]) {
    if (value === undefined) continue;
    const f = RUN_FIELDS[key];
    params.push(f.json ? json(value) : value);
    sets.push(`${f.col} = $${params.length}${f.json ? "::jsonb" : ""}`);
  }
  const r = await q.query(
    `UPDATE core.runs SET ${sets.join(", ")} WHERE site_id = $1 AND run_id = $2 RETURNING *`,
    params,
  );
  return r.rows[0] ? toRun(r.rows[0]) : null;
}

function toStep(r: Row): RunStepRow {
  return {
    runId: r.run_id as string,
    stepId: r.step_id as string,
    status: r.status as RunStepRow["status"],
    attempts: r.attempts as number,
    uncertainRetries: r.uncertain_retries as number,
    applied: r.applied as RunStepRow["applied"],
    final: r.final as boolean,
    warning: r.warning as boolean,
    retryAt: (r.retry_at as string | null) ?? null,
    dispatchId: (r.dispatch_id as string | null) ?? null,
    executionId: (r.execution_id as string | null) ?? null,
    errorCode: (r.error_code as string | null) ?? null,
    classification: (r.classification as string | null) ?? null,
    startedAt: (r.started_at as string | null) ?? null,
    finishedAt: (r.finished_at as string | null) ?? null,
  };
}

export async function stepRows(
  q: Queryable,
  siteId: string,
  runId: string,
): Promise<Map<string, RunStepRow>> {
  const r = await q.query(
    "SELECT * FROM core.run_steps WHERE site_id = $1 AND run_id = $2 ORDER BY step_id",
    [siteId, runId],
  );
  return new Map(r.rows.map((row) => [row.step_id as string, toStep(row)]));
}

export async function saveStep(q: Queryable, siteId: string, s: RunStepRow): Promise<void> {
  await q.query(
    `UPDATE core.run_steps SET status = $3, attempts = $4, uncertain_retries = $5, applied = $6, final = $7,
       warning = $8, retry_at = $9, dispatch_id = $10, execution_id = $11, error_code = $12,
       classification = $13, started_at = $14, finished_at = $15
     WHERE site_id = $1 AND run_id = $2 AND step_id = $16`,
    [
      siteId,
      s.runId,
      s.status,
      s.attempts,
      s.uncertainRetries,
      s.applied,
      s.final,
      s.warning,
      s.retryAt,
      s.dispatchId,
      s.executionId,
      s.errorCode,
      s.classification,
      s.startedAt,
      s.finishedAt,
      s.stepId,
    ],
  );
}

// ── run events ────────────────────────────────────────────────────────────────────────

export async function insertRunEvent(q: Queryable, e: RunEvent, now: string): Promise<boolean> {
  const r = await q.query(
    `INSERT INTO core.run_events (run_id, seq, site_id, type, event, received_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) ON CONFLICT (run_id, seq) DO NOTHING`,
    [e.runId, e.seq, e.siteId, e.type, json(e), now],
  );
  return (r.rowCount ?? 0) === 1;
}

/** Unprocessed events after `afterSeq`, in order. Processing stops at the first gap. */
export async function pendingRunEvents(
  q: Queryable,
  siteId: string,
  runId: string,
  afterSeq: number,
): Promise<RunEvent[]> {
  const r = await q.query(
    `SELECT event FROM core.run_events WHERE site_id = $1 AND run_id = $2 AND seq > $3 ORDER BY seq LIMIT 200`,
    [siteId, runId, afterSeq],
  );
  return r.rows.map((x) => x.event as RunEvent);
}

export async function markRunEventsProcessed(
  q: Queryable,
  siteId: string,
  runId: string,
  upToSeq: number,
  now: string,
): Promise<void> {
  await q.query(
    `UPDATE core.run_events SET processed_at = $4 WHERE site_id = $1 AND run_id = $2 AND seq <= $3 AND processed_at IS NULL`,
    [siteId, runId, upToSeq, now],
  );
}

// ── status lines ──────────────────────────────────────────────────────────────────────

export async function addStatusLine(
  q: Queryable,
  siteId: string,
  taskId: string,
  line: StatusLine,
): Promise<void> {
  await q.query(
    `INSERT INTO core.status_lines (site_id, task_id, at, level, text, step_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [siteId, taskId, line.at, line.level, line.text, line.stepId ?? null],
  );
}

export async function statusLines(
  q: Queryable,
  siteId: string,
  taskId: string,
  limit = 50,
): Promise<StatusLine[]> {
  const r = await q.query(
    `SELECT at, level, text, step_id FROM (
       SELECT id, at, level, text, step_id FROM core.status_lines
        WHERE site_id = $1 AND task_id = $2 ORDER BY id DESC LIMIT $3
     ) s ORDER BY id`,
    [siteId, taskId, limit],
  );
  return r.rows.map((x) => ({
    at: x.at as string,
    level: x.level as StatusLine["level"],
    text: x.text as string,
    ...(x.step_id ? { stepId: x.step_id as string } : {}),
  }));
}

// ── settings and sites ────────────────────────────────────────────────────────────────

export async function getSettingsRow(
  q: Queryable,
  siteId: string,
): Promise<{ version: number; settings: SiteSettings } | null> {
  const r = await q.query("SELECT version, settings FROM core.settings WHERE site_id = $1", [
    siteId,
  ]);
  const row = r.rows[0];
  return row ? { version: row.version as number, settings: row.settings as SiteSettings } : null;
}

/** Stores settings when `expectVersion` matches the stored one (0 for none); returns false if stale. */
export async function putSettingsRow(
  q: Queryable,
  siteId: string,
  settings: SiteSettings,
  expectVersion: number,
  by: string | null,
  now: string,
): Promise<boolean> {
  const next = { ...settings, version: expectVersion + 1 };
  if (expectVersion === 0) {
    const r = await q.query(
      `INSERT INTO core.settings (site_id, version, settings, updated_at, updated_by)
       VALUES ($1, 1, $2::jsonb, $3, $4) ON CONFLICT (site_id) DO NOTHING`,
      [siteId, json(next), now, by],
    );
    return (r.rowCount ?? 0) === 1;
  }
  const r = await q.query(
    `UPDATE core.settings SET version = version + 1, settings = $2::jsonb, updated_at = $3, updated_by = $4
      WHERE site_id = $1 AND version = $5`,
    [siteId, json(next), now, by, expectVersion],
  );
  return (r.rowCount ?? 0) === 1;
}

export async function recordSiteEvent(
  q: Queryable,
  siteId: string,
  event: "installed" | "upgraded" | "uninstalling",
  now: string,
): Promise<void> {
  await q.query(
    `INSERT INTO core.sites (site_id, installed_at, last_event, updated_at) VALUES ($1, $3, $2, $3)
     ON CONFLICT (site_id) DO UPDATE SET last_event = EXCLUDED.last_event, updated_at = EXCLUDED.updated_at`,
    [siteId, event, now],
  );
}

/** Uninstall (C3): every core row of the site. Other schemas go through their owners. */
export async function deleteSiteRows(q: Queryable, siteId: string): Promise<void> {
  for (const table of [
    "core.work",
    "core.run_events",
    "core.status_lines",
    "core.run_steps",
    "core.runs",
    "core.approvals",
    "core.plans",
    "core.task_contexts",
    "core.tasks",
    "core.settings",
    "core.sites",
  ]) {
    await q.query(`DELETE FROM ${table} WHERE site_id = $1`, [siteId]);
  }
}
