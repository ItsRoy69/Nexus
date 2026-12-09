// IssueState (C2) → what the issue panel shows. Pure: the clock, zone and locale come in.
// The cloud computes `can` from the verified token; the panel only hides what it may not do.
import { type IssueState, isTerminal, type RuleOutcome } from "@nexus/contracts";
import { describeAction, type ReasonView, reasonView, safeUrl } from "./common";
import {
  formatCarbon,
  formatDateTime,
  formatDuration,
  formatEnergy,
  formatMoney,
  formatRelative,
  joinParts,
  plural,
  shortHash,
  type TimeOptions,
} from "./format";
import {
  type Appearance,
  type Label,
  outcomeLabel,
  placementModeText,
  planStatusLabel,
  riskLabel,
  runStatusLabel,
  statusLineAppearance,
  stepKindText,
  stepStatusLabel,
  taskStateLabel,
  verdictLabel,
} from "./labels";

export interface PanelViewOptions extends TimeOptions {
  nowMs: number;
}

export interface StepRow {
  stepId: string;
  label: string;
  kind: string;
  nodeId: string;
  status: Label;
  attempts: string;
}

export interface RuleRow {
  rule: string;
  outcome: Label;
  detail: string;
}

export interface PlacementView {
  mode: string;
  region: string;
  nodes: string;
  start: string;
  startRelative: string;
  reasons: ReasonView[];
  estimates: Array<{ label: string; value: string }>;
  carbon: string;
}

export interface PlanView {
  planId: string;
  planHash: string;
  hashShort: string;
  summary: string;
  actions: string[];
  status: Label;
  verdict: Label;
  risk: Label;
  rules: RuleRow[];
  reasons: ReasonView[];
  approvers: string[];
  approverText: string;
  expires: string;
  expired: boolean;
  editedAfterPlanning: boolean;
  blastRadius: { nodes: number; services: string[]; text: string };
  steps: StepRow[];
  rollbackSteps: StepRow[];
  /** Rollback steps run only if something fails; shown once any of them ran. */
  rollbackRan: boolean;
  progress: { done: number; total: number; value: number; text: string } | null;
  placement: PlacementView | null;
}

export interface Notice {
  appearance: "information" | "warning" | "success" | "error";
  title: string;
  message: string;
}

export interface IssuePanelView {
  issueKey: string;
  task: {
    taskId: string;
    state: Label;
    statusLine: string;
    requester: string;
    started: string;
    updated: string;
    terminal: boolean;
  } | null;
  plan: PlanView | null;
  run: {
    runId: string;
    status: Label;
    queue: string | null;
    notBefore: string | null;
    notBeforeRelative: string | null;
  } | null;
  approvals: Array<{
    approvalId: string;
    by: string;
    decision: Label;
    via: string;
    at: string;
    note: string | null;
  }>;
  receipts: Array<{
    receiptId: string;
    auditId: string;
    outcome: Label;
    when: string;
    summary: string;
    sample: boolean;
  }>;
  context: {
    sources: ReasonView[];
    inaccessible: string[];
    truncated: boolean;
    readAt: string;
    origin: string;
  } | null;
  /** `key` is stable across polls (the line's own time and text), for React lists. */
  statusLines: Array<{ key: string; at: string; text: string; appearance: Appearance }>;
  can: { approve: boolean; reject: boolean; runNow: boolean; cancel: boolean };
  notices: Notice[];
  /** Local implementations or degraded data behind this plan, labelled honestly (D23). */
  dataLabels: Label[];
  pollAfterMs: number;
}

const RULE_OUTCOME: Record<RuleOutcome["outcome"], Label> = {
  pass: { text: "Passed", appearance: "success" },
  deny: { text: "Denied", appearance: "removed" },
  applied: { text: "Applied", appearance: "new" },
  skipped: { text: "Skipped", appearance: "default" },
  warn: { text: "Warning", appearance: "moved" },
};

const VIA: Record<string, string> = {
  card: "in the agent panel",
  panel: "in the issue panel",
  auto: "automatically by policy",
  policy: "by policy",
};

const MAX_STATUS_LINES = 8;

/** How often to look again when NEXUS has never seen the work item (404). */
export const NOT_SEEN_POLL_MS = 30_000;

/** Waits 5, 10, 20, 40 then 60 s between failed loads. */
export function backoffMs(failures: number): number {
  const n = Math.max(1, Math.floor(failures));
  return Math.min(60_000, 5_000 * 2 ** (n - 1));
}

export const NOTE_MAX = 1000;

/** A reason is required to reject; any note is at most 1000 characters (ApprovalRequest). */
export function decisionNoteProblem(note: string, required: boolean): string | null {
  const trimmed = note.trim();
  if (required && trimmed.length === 0) return "Say why, so the requester knows what to change.";
  if (trimmed.length > NOTE_MAX) return `Keep it under ${NOTE_MAX} characters.`;
  return null;
}

export function clampPollMs(pollAfterSec: number | undefined): number {
  const sec = typeof pollAfterSec === "number" && Number.isFinite(pollAfterSec) ? pollAfterSec : 5;
  return Math.min(60, Math.max(2, Math.round(sec))) * 1000;
}

function approverText(approvers: string[], selfApprovable: boolean): string {
  if (approvers.length === 0) {
    return selfApprovable ? "The person who asked may approve." : "No approver is needed.";
  }
  const who =
    approvers.length === 1 ? "The named approver" : `Any one of ${approvers.length} approvers`;
  return selfApprovable ? `${who} or the person who asked may approve.` : `${who} must approve.`;
}

function buildPlan(plan: NonNullable<IssueState["plan"]>, opts: PanelViewOptions): PlanView {
  const toRow = (s: (typeof plan.steps)[number]): StepRow => ({
    stepId: s.stepId,
    label: s.label,
    kind: stepKindText(s.kind),
    nodeId: s.nodeId,
    status: stepStatusLabel(s.status),
    attempts: s.attempts > 1 ? plural(s.attempts, "attempt") : "",
  });
  const forward = plan.steps.filter((s) => s.phase === "forward");
  const compensate = plan.steps.filter((s) => s.phase === "compensate");
  const done = forward.filter((s) => s.status === "succeeded" || s.status === "skipped").length;
  const anyStarted = plan.steps.some((s) => s.status !== "pending");
  const services = [
    ...new Set(plan.actions.map((a) => (a.type === "run_suite" ? a.suite : a.service))),
  ];
  const nodes = plan.placement?.nodeIds.length ?? 0;
  const expired = Date.parse(plan.expiresAt) <= opts.nowMs && plan.status === "proposed";

  let placement: PlacementView | null = null;
  if (plan.placement) {
    const p = plan.placement;
    const est = p.estimates;
    placement = {
      mode: placementModeText(p.mode),
      region: p.region,
      nodes: plural(p.nodeIds.length, "node"),
      start: formatDateTime(p.notBefore, opts),
      startRelative: formatRelative(p.notBefore, opts.nowMs),
      reasons: p.reasons.map(reasonView),
      estimates: est
        ? [
            { label: "Duration", value: formatDuration(est.wallSec) },
            { label: "Energy", value: formatEnergy(est.energy_kWh) },
            { label: "Carbon", value: formatCarbon(est.est_gCO2e) },
            { label: "Cost", value: formatMoney(est.cost) },
          ]
        : [],
      carbon: p.carbon.available
        ? joinParts([
            p.carbon.source,
            p.carbon.replay ? "replayed" : "live",
            p.carbon.stale ? "stale" : null,
            p.carbon.fetchedAt ? `as of ${formatDateTime(p.carbon.fetchedAt, opts)}` : null,
          ])
        : "No carbon data was available, so NEXUS placed for speed.",
    };
  }

  return {
    planId: plan.planId,
    planHash: plan.planHash,
    hashShort: shortHash(plan.planHash),
    summary: plan.summary,
    actions: plan.actions.map(describeAction),
    status: planStatusLabel(plan.status),
    verdict: verdictLabel(plan.verdict),
    risk: riskLabel(plan.risk),
    rules: plan.rules.map((r) => ({
      rule: r.rule,
      outcome: RULE_OUTCOME[r.outcome] ?? { text: r.outcome, appearance: "default" },
      detail: r.detail,
    })),
    reasons: plan.reasons.map(reasonView),
    approvers: plan.approvers,
    approverText: approverText(plan.approvers, plan.selfApprovable),
    expires: formatDateTime(plan.expiresAt, opts),
    expired,
    editedAfterPlanning: plan.editedAfterPlanning,
    blastRadius: {
      nodes,
      services,
      text: joinParts([plural(nodes, "node"), plural(services.length, "service")]),
    },
    steps: forward.map(toRow),
    rollbackSteps: compensate.map(toRow),
    rollbackRan: compensate.some((s) => s.status !== "pending" && s.status !== "skipped"),
    progress:
      forward.length > 0 && anyStarted
        ? {
            done,
            total: forward.length,
            value: done / forward.length,
            text: `${done} of ${plural(forward.length, "step")} done`,
          }
        : null,
    placement,
  };
}

export function buildIssuePanelView(
  issueKey: string,
  state: IssueState | null,
  opts: PanelViewOptions,
): IssuePanelView {
  if (!state) {
    return {
      issueKey,
      task: null,
      plan: null,
      run: null,
      approvals: [],
      receipts: [],
      context: null,
      statusLines: [],
      can: { approve: false, reject: false, runNow: false, cancel: false },
      notices: [],
      dataLabels: [],
      pollAfterMs: NOT_SEEN_POLL_MS,
    };
  }

  const plan = state.plan ? buildPlan(state.plan, opts) : null;
  const notices: Notice[] = [];
  const dataLabels: Label[] = [];

  if (state.context?.origin === "fixture") {
    dataLabels.push({ text: "Fixture context (local)", appearance: "new" });
  }
  if (state.plan?.placement) {
    const c = state.plan.placement.carbon;
    if (c.replay) dataLabels.push({ text: "Replayed carbon data", appearance: "new" });
    if (c.stale) dataLabels.push({ text: "Stale carbon data", appearance: "moved" });
    if (!c.available) dataLabels.push({ text: "No carbon data", appearance: "moved" });
  }

  if (plan?.editedAfterPlanning) {
    notices.push({
      appearance: "warning",
      title: "The work item changed",
      message: "The work item changed after NEXUS planned. Check that the plan still matches it.",
    });
  }
  if (plan?.expired) {
    notices.push({
      appearance: "warning",
      title: "This plan expired",
      message: "This plan expired without a decision. Ask NEXUS to plan the work again.",
    });
  }
  const taskState = state.task?.state;
  if (taskState === "handed_off") {
    notices.push({
      appearance: "information",
      title: "Waiting for approval",
      message:
        "The agent conversation has ended, but the plan is still waiting. An approver can decide here.",
    });
  }
  if ((taskState === "awaiting_panel" || taskState === "handed_off") && state.can.approve) {
    notices.push({
      appearance: "information",
      title: "Your decision is needed",
      message: "You are an approver for this plan. Review it, then approve or reject.",
    });
  }
  if (state.run?.status === "scheduled" && state.run.notBefore) {
    notices.push({
      appearance: "information",
      title: "Scheduled",
      message: `Scheduled for ${formatDateTime(state.run.notBefore, opts)}${
        plan?.placement ? ` on ${plan.placement.region}` : ""
      }.${state.can.runNow ? " Run now skips the wait." : ""}`,
    });
  }
  if (state.run?.status === "queued") {
    notices.push({
      appearance: "information",
      title: "Queued",
      message:
        state.run.queuePosition !== null
          ? `Another run holds this service and environment. This run is number ${state.run.queuePosition} in the queue.`
          : "Another run holds this service and environment. This run starts when it finishes.",
    });
  }
  if (state.context && state.context.inaccessible.length > 0) {
    notices.push({
      appearance: "information",
      title: "Some context was hidden",
      message: `${plural(state.context.inaccessible.length, "source")} couldn't be read with the requester's permissions, so NEXUS planned without them.`,
    });
  }
  if (state.context?.truncated) {
    notices.push({
      appearance: "information",
      title: "Context was shortened",
      message: "Some of the work item's text was too long and was cut before planning.",
    });
  }

  const seen = new Map<string, number>();
  const lines = state.statusLines.slice(-MAX_STATUS_LINES).map((l) => {
    const base = `${l.at}|${l.text}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return {
      key: n > 1 ? `${base}#${n}` : base,
      at: formatRelative(l.at, opts.nowMs),
      text: l.text,
      appearance: statusLineAppearance(l.level),
    };
  });

  return {
    issueKey: state.issueKey,
    task: state.task
      ? {
          taskId: state.task.taskId,
          state: taskStateLabel(state.task.state),
          statusLine: state.task.statusLine,
          requester: state.task.requester,
          started: formatDateTime(state.task.startedAt, opts),
          updated: formatRelative(state.task.updatedAt, opts.nowMs),
          terminal: isTerminal(state.task.state),
        }
      : null,
    plan,
    run: state.run
      ? {
          runId: state.run.runId,
          status: runStatusLabel(state.run.status),
          queue: state.run.queuePosition !== null ? `#${state.run.queuePosition}` : null,
          notBefore: state.run.notBefore ? formatDateTime(state.run.notBefore, opts) : null,
          notBeforeRelative: state.run.notBefore
            ? formatRelative(state.run.notBefore, opts.nowMs)
            : null,
        }
      : null,
    approvals: state.approvals.map((a) => ({
      approvalId: a.approvalId,
      by: a.by,
      decision:
        a.decision === "approved"
          ? { text: "Approved", appearance: "success" }
          : { text: "Rejected", appearance: "removed" },
      via: VIA[a.via] ?? a.via,
      at: formatDateTime(a.at, opts),
      note: a.note,
    })),
    receipts: state.receipts.map((r) => ({
      receiptId: r.receiptId,
      auditId: r.auditId,
      outcome: outcomeLabel(r.outcome),
      when: formatDateTime(r.createdAt, opts),
      summary: joinParts([r.action, r.service, r.version, r.environment, r.region]),
      sample: r.sample,
    })),
    context: state.context
      ? {
          sources: state.context.sources.map((s) => ({
            text: s.title,
            sourceTitle: s.title,
            sourceUrl: safeUrl(s.url),
          })),
          inaccessible: state.context.inaccessible.map((i) => i.ref.title),
          truncated: state.context.truncated,
          readAt: formatDateTime(state.context.readAt, opts),
          origin: state.context.origin,
        }
      : null,
    statusLines: lines,
    can: { ...state.can },
    notices,
    dataLabels,
    pollAfterMs: clampPollMs(state.pollAfterSec),
  };
}
