// Read models for the panel (C2): IssueState and TaskSummary, computed from Postgres rows and the
// verified caller. Pure.
import {
  type Action,
  type Approval,
  actionTarget,
  type IssueState,
  isTerminal,
  JIRA_TASK_STATE,
  type ReceiptSummary,
  type RunStatus,
  type StatusLine,
  type TaskState,
  type TaskSummary,
  type WorkContext,
} from "@nexus/contracts";
import type { Actor } from "../auth/authenticate.js";
import { DECIDABLE_STATES, mayDecide } from "./approvals.js";
import type { PlanRow, RunRow, RunStepRow, TaskRow } from "./types.js";

const WAITING: readonly TaskState[] = [
  "clarifying",
  "awaiting_card",
  "awaiting_panel",
  "handed_off",
  "scheduled",
];

/** How soon the panel should poll again: quick while working, slower while waiting (E10.1). */
export function pollAfterSec(state: TaskState | null): number {
  if (state === null || isTerminal(state)) return 30;
  return WAITING.includes(state) ? 5 : 2;
}

export function planAction(task: TaskRow, plan: PlanRow | null): Action | null {
  if (plan?.plan.actions[0]) return plan.plan.actions[0];
  const r = task.plannerResult;
  return r?.kind === "plan" ? (r.actions[0] ?? null) : null;
}

const actionVersion = (a: Action): string | null =>
  a.type === "rollback" ? (a.toVersion ?? null) : a.version;

export function taskSummary(task: TaskRow, plan: PlanRow | null = null): TaskSummary {
  const a = planAction(task, plan);
  return {
    taskId: task.taskId,
    issueKey: task.issueKey,
    state: task.state,
    outcome: task.outcome,
    action: a?.type ?? null,
    service: a ? actionTarget(a) : null,
    environment: a?.environment ?? null,
    version: a ? actionVersion(a) : null,
    requester: task.requesterId,
    statusLine: task.statusLine,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/** The fleet's run status for the panel; a run still being created shows as queued. */
export const panelRunStatus = (run: RunRow): RunStatus =>
  run.fleetStatus === "creating" ? "queued" : run.fleetStatus;

export interface Permissions {
  approve: boolean;
  reject: boolean;
  runNow: boolean;
  cancel: boolean;
}

export function permissions(input: {
  task: TaskRow | null;
  plan: PlanRow | null;
  run: RunRow | null;
  approvals: readonly Approval[];
  actor: Actor | null;
  admin: boolean;
}): Permissions {
  const { task, plan, run, actor } = input;
  const none = { approve: false, reject: false, runNow: false, cancel: false };
  if (!task || !actor) return none;
  const policy = plan?.plan.policy;
  const requester = { accountId: task.requesterId, accountType: task.requesterType };
  const isRequester = actor.accountId === task.requesterId;
  const isApprover = policy?.approvers.includes(actor.accountId) ?? false;
  const decided = input.approvals.some(
    (a) => a.planId === plan?.plan.planId && a.by === actor.accountId,
  );
  const decidable =
    !!plan &&
    !!policy &&
    plan.plan.status === "proposed" &&
    plan.plan.planId === task.planId &&
    DECIDABLE_STATES.includes(task.state) &&
    task.pendingTerminal === null &&
    !task.cancelRequested &&
    !decided &&
    mayDecide({ actor, requester, policy }).ok;
  return {
    approve: decidable,
    reject: decidable,
    runNow:
      run?.fleetStatus === "scheduled" &&
      task.state === "scheduled" &&
      !task.cancelRequested &&
      (isRequester || isApprover || input.admin),
    cancel:
      !isTerminal(task.state) &&
      task.pendingTerminal === null &&
      !task.cancelRequested &&
      (isRequester || isApprover || input.admin),
  };
}

export interface IssueStateInput {
  issueKey: string;
  task: TaskRow | null;
  plan: PlanRow | null;
  run: RunRow | null;
  rows: ReadonlyMap<string, RunStepRow>;
  approvals: readonly Approval[];
  receipts: readonly ReceiptSummary[];
  context: WorkContext | null;
  statusLines: readonly StatusLine[];
  actor: Actor | null;
  admin: boolean;
  now: Date;
}

export function issueState(input: IssueStateInput): IssueState {
  const { task, plan, run, context } = input;
  const p = plan?.plan ?? null;
  const chosen = p?.chosen ?? null;
  const placement = p?.placement ?? null;
  return {
    issueKey: input.issueKey,
    task: task
      ? {
          taskId: task.taskId,
          state: task.state,
          jiraState: JIRA_TASK_STATE[task.state],
          statusLine: task.statusLine,
          requester: task.requesterId,
          startedAt: task.createdAt,
          updatedAt: task.updatedAt,
        }
      : null,
    plan: p
      ? {
          planId: p.planId,
          planHash: p.planHash,
          status: p.status,
          summary: p.summary,
          actions: p.actions,
          steps: p.steps.map((s) => {
            const row = input.rows.get(s.stepId);
            return {
              stepId: s.stepId,
              label: s.label,
              kind: s.kind,
              phase: s.phase,
              nodeId: s.nodeId,
              status: row?.status ?? "pending",
              attempts: row?.attempts ?? 0,
            };
          }),
          reasons: p.reasons,
          verdict: p.policy.verdict,
          risk: p.policy.risk,
          rules: p.policy.rules,
          approvers: p.policy.approvers,
          selfApprovable: p.policy.selfApprovable,
          expiresAt: p.expiresAt,
          // The work item's current updatedAt is not re-read on this path (E5.4 is shown only
          // when a later context read for the same task saw an edit).
          editedAfterPlanning:
            !!p.contextUpdatedAt &&
            !!context?.issue.updatedAt &&
            Date.parse(context.issue.updatedAt) > Date.parse(p.contextUpdatedAt),
          placement:
            placement && chosen
              ? {
                  mode: placement.mode,
                  region: chosen.region,
                  nodeIds: chosen.nodeIds,
                  notBefore: chosen.notBefore,
                  reasons: placement.reasons,
                  estimates: placement.estimates,
                  carbon: placement.carbon,
                }
              : null,
        }
      : null,
    run: run
      ? {
          runId: run.runId,
          status: panelRunStatus(run),
          queuePosition: run.queuePosition,
          notBefore: run.notBefore,
        }
      : null,
    approvals: [...input.approvals],
    receipts: [...input.receipts],
    context: context
      ? {
          sources: context.sources,
          inaccessible: context.inaccessible,
          truncated: context.issue.descriptionTruncated || context.budget.exhausted,
          readAt: context.readAt,
          origin: context.origin,
        }
      : null,
    statusLines: [...input.statusLines],
    can: permissions(input),
    pollAfterSec: pollAfterSec(task?.state ?? null),
    updatedAt: task?.updatedAt ?? input.receipts[0]?.createdAt ?? input.now.toISOString(),
  };
}
