// Shared types for the orchestrator (D16, D20–D22, D26) and the surfaces that call it (A2A, panel).
import type {
  AccountType,
  Action,
  Approval,
  ApprovalRequest,
  HealthCheck,
  Invocation,
  IssueState,
  NodeInfo,
  PageOf,
  Plan,
  PlannerResult,
  Receipt,
  RunEvent,
  ServiceSpec,
  SiteSettings,
  StatusLine,
  TaskState,
  TaskSummary,
  WorkContext,
} from "@nexus/contracts";
import type { Actor } from "../auth/authenticate.js";

export interface Logger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export type Clock = () => Date;

/** A pending end the task is moving to: saved first, then the receipt, then the transition. */
export interface PendingTerminal {
  state: "done" | "rejected" | "canceled" | "failed" | "expired";
  outcome: Receipt["outcome"];
  reason: string;
  outcomeCertain: boolean;
  /** The status line shown at the end, before the receipt's audit ID is added. */
  statusLine: string;
}

export interface ClarifyState {
  question: string;
  missing: string[];
  options: string[];
  answers: string[];
  /** When the question expires unanswered (the task ends "expired"). */
  expiresAt: string;
}

export interface TaskRow {
  taskId: string;
  siteId: string;
  contextId: string;
  messageId: string | null;
  issueKey: string | null;
  issueId: string | null;
  state: TaskState;
  invocation: Invocation;
  requesterId: string;
  requesterType: AccountType;
  request: import("@nexus/contracts").Request;
  statusLine: string;
  a2ui: boolean;
  planId: string | null;
  runId: string | null;
  plannerResult: PlannerResult | null;
  clarify: ClarifyState | null;
  pendingTerminal: PendingTerminal | null;
  cancelRequested: boolean;
  cancelReason: string | null;
  outcome: Receipt["outcome"] | null;
  receiptId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** What the orchestrator keeps beside the Plan contract object to run and receipt it. */
export interface PlanExtras {
  environment: string;
  services: ServiceSpec[];
  healthChecks: { service: string; checks: HealthCheck[] }[];
  /** Power and region of the chosen nodes when planned, for the receipt's measured energy. */
  nodes: { nodeId: string; name: string; region: string; idleW: number; maxW: number }[];
  /** The grid intensity of the chosen option, for actuals (null without carbon data). */
  intensity_gPerKWh: number | null;
  plannerEngine: string;
  contextEngine: string;
}

export interface PlanRow {
  plan: Plan;
  extras: PlanExtras;
}

export type FleetRunStatus =
  | "creating"
  | "queued"
  | "scheduled"
  | "ready"
  | "active"
  | "canceling"
  | "closed";

export type RunPhase = "forward" | "compensating" | "closing" | "closed";

export interface RunRow {
  runId: string;
  siteId: string;
  taskId: string;
  planId: string;
  fleetStatus: FleetRunStatus;
  phase: RunPhase;
  /** Why compensation started: "rollback" after a failure, "cancel" when canceled. */
  compensationReason: "rollback" | "cancel" | null;
  failureReason: string | null;
  queuePosition: number | null;
  notBefore: string | null;
  outcome: "succeeded" | "failed" | "rolled_back" | "canceled" | null;
  outcomeCertain: boolean;
  closeReason: string | null;
  warnings: string[];
  offlineNodes: string[];
  lastSeq: number;
  cpuMs: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type OrchestratorStepStatus =
  | "pending"
  | "dispatched"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "unknown"
  | "canceled"
  | "rejected"
  | "skipped";

export interface RunStepRow {
  runId: string;
  stepId: string;
  status: OrchestratorStepStatus;
  attempts: number;
  uncertainRetries: number;
  applied: "yes" | "no" | "unknown";
  /** True once the step can't move again (success, or failure with no retry left). */
  final: boolean;
  /** A cleanup failure kept as a warning (the outcome stays succeeded). */
  warning: boolean;
  retryAt: string | null;
  dispatchId: string | null;
  executionId: string | null;
  errorCode: string | null;
  classification: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** What A2A needs to render a task, read from Postgres (never from memory alone). */
export interface TaskSnapshot {
  task: TaskRow;
  plan: PlanRow | null;
  approvals: Approval[];
  receipt: Receipt | null;
  context: WorkContext | null;
  statusLines: StatusLine[];
}

export interface StartInput {
  siteId: string;
  /** Optional caller-made task ID (tsk_…), so a token lease can open before the task exists. */
  taskId?: string;
  actor: Actor;
  messageId: string | null;
  contextId: string | null;
  invocation: Invocation;
  issueKey: string | null;
  issueId: string | null;
  text: string;
  a2ui: boolean;
}

export type StartResult =
  | { kind: "started"; snapshot: TaskSnapshot }
  | { kind: "repeat"; snapshot: TaskSnapshot }
  | { kind: "duplicate"; active: TaskSnapshot }
  /** Not started, with a sentence saying why (e.g. the transition trigger is off, E2.6). */
  | { kind: "refused"; text: string };

export interface ReplyInput {
  siteId: string;
  actor: Actor;
  contextId: string;
  taskId: string | null;
  messageId: string | null;
  text: string;
  /** Used when the reply starts a new task in the same context. */
  invocation: Invocation;
  newTaskId?: string;
  issueKey: string | null;
  issueId: string | null;
  /** A2UI button event: {action, planId, planHash, note?}. */
  decision: {
    decision: "approved" | "rejected";
    planId: string;
    planHash: string;
    note?: string;
  } | null;
  a2ui: boolean;
}

export type ReplyResult =
  | { kind: "updated"; snapshot: TaskSnapshot; note?: string }
  | { kind: "new_task"; result: StartResult }
  | { kind: "message"; text: string; snapshot: TaskSnapshot | null };

export interface TaskFilter {
  state?: TaskState;
  issueKey?: string;
}

/** The orchestrator as A2A, the panel and the webhook see it. */
export interface Orchestrator {
  start(input: StartInput): Promise<StartResult>;
  reply(input: ReplyInput): Promise<ReplyResult>;
  snapshot(siteId: string, taskId: string): Promise<TaskSnapshot | null>;
  /** actor null: the system (uninstall, A2A CancelTask is still the verified actor). */
  cancel(
    siteId: string,
    taskId: string,
    actor: Actor | null,
    reason: string | null,
    admin?: boolean,
  ): Promise<TaskSnapshot>;
  decide(
    siteId: string,
    actor: Actor,
    req: ApprovalRequest,
    via: "panel" | "card",
  ): Promise<Approval>;
  /** Returns the run's task so the caller can show its issue. */
  startNow(siteId: string, runId: string, actor: Actor, admin: boolean): Promise<TaskRow>;
  issueState(
    siteId: string,
    issueKey: string,
    actor: Actor | null,
    admin: boolean,
  ): Promise<IssueState | null>;
  listTasks(
    siteId: string,
    filter: TaskFilter,
    page: { limit: number; cursor: string | null },
  ): Promise<PageOf<TaskSummary>>;
  getSettings(siteId: string): Promise<SiteSettings>;
  putSettings(siteId: string, settings: SiteSettings, by: string): Promise<SiteSettings>;
  ingestRunEvent(event: RunEvent): Promise<{ duplicate: boolean }>;
  /** C3 install/upgrade: records the site and stores safe default settings if it has none. */
  recordLifecycle(siteId: string, event: "installed" | "upgraded"): Promise<void>;
  deleteSite(siteId: string): Promise<void>;
}

export type { Action, NodeInfo };
