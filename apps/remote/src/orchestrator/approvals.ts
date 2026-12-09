// Who may decide a plan, and when (D3, D20, E1.5, E1.7, E1.8, E2.3, E5.2, E5.3, E12.3). Pure.
// An approval binds to the exact plan hash; any one listed approver decides; the requester may
// decide only where policy allows self-approval, and never as an app or automation account.
import type {
  AccountType,
  Approval,
  ApprovalRequest,
  PolicyResult,
  TaskState,
} from "@nexus/contracts";

export const DECIDABLE_STATES: readonly TaskState[] = [
  "awaiting_card",
  "awaiting_panel",
  "handed_off",
];

export interface DecisionCheckInput {
  actor: { accountId: string; accountType: AccountType };
  requester: { accountId: string; accountType: AccountType };
  policy: PolicyResult;
  plan: { planId: string; planHash: string; status: string; expiresAt: string };
  taskState: TaskState;
  existing: readonly Approval[];
  request: Pick<ApprovalRequest, "planId" | "planHash" | "decision">;
  now: Date;
}

export type DecisionCheck =
  | { ok: true; repeat: Approval | null }
  | {
      ok: false;
      code: "FORBIDDEN" | "CONFLICT";
      reason:
        | "plan_changed"
        | "plan_expired"
        | "already_decided"
        | "not_waiting"
        | "not_approver"
        | "self_approval";
      message: string;
    };

/** Whether this account may approve or reject this plan: the requester (when self-approvable and
 * a person) or a listed approver. */
export function mayDecide(input: Pick<DecisionCheckInput, "actor" | "requester" | "policy">): {
  ok: boolean;
  reason: "not_approver" | "self_approval" | null;
} {
  const { actor, requester, policy } = input;
  if (actor.accountId === requester.accountId) {
    const person = requester.accountType === "atlassian" && actor.accountType !== "app";
    return policy.selfApprovable && person
      ? { ok: true, reason: null }
      : { ok: false, reason: "self_approval" };
  }
  if (actor.accountType === "app") return { ok: false, reason: "not_approver" };
  return policy.approvers.includes(actor.accountId)
    ? { ok: true, reason: null }
    : { ok: false, reason: "not_approver" };
}

export function checkDecision(input: DecisionCheckInput): DecisionCheck {
  const { plan, request, existing, now } = input;
  if (request.planHash !== plan.planHash) {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "plan_changed",
      message: "This plan changed. Review the new plan before deciding.",
    };
  }
  const mine = existing.find(
    (a) => a.planId === plan.planId && a.by === input.actor.accountId && a.via !== "auto",
  );
  if (mine) {
    return mine.decision === request.decision
      ? { ok: true, repeat: mine }
      : {
          ok: false,
          code: "CONFLICT",
          reason: "already_decided",
          message: `You already ${mine.decision} this plan.`,
        };
  }
  if (plan.status === "expired" || now.getTime() >= Date.parse(plan.expiresAt)) {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "plan_expired",
      message: "This plan expired. Assign the work item again.",
    };
  }
  if (plan.status === "superseded") {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "plan_changed",
      message: "This plan was replaced. Review the new plan before deciding.",
    };
  }
  if (plan.status !== "proposed") {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "already_decided",
      message:
        plan.status === "executed"
          ? "This plan already ran."
          : `This plan was already ${plan.status}.`,
    };
  }
  if (!DECIDABLE_STATES.includes(input.taskState)) {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "not_waiting",
      message: "This task is no longer waiting for a decision.",
    };
  }
  const may = mayDecide(input);
  if (!may.ok) {
    return may.reason === "self_approval"
      ? {
          ok: false,
          code: "FORBIDDEN",
          reason: "self_approval",
          message: "You can't decide your own change here. A named approver must decide.",
        }
      : {
          ok: false,
          code: "FORBIDDEN",
          reason: "not_approver",
          message: "You're not an approver for this plan.",
        };
  }
  return { ok: true, repeat: null };
}

/** Text replies in the agent panel: "approve [hash]" or "reject <reason>" (docs/a2a-notes.md).
 * Markdown bold copied from the prompt ("**approve**") is tolerated. */
export function parseDecisionText(
  text: string,
): { decision: "approved" | "rejected"; hashPrefix: string | null; note: string | null } | null {
  const t = text.trim().replace(/^\*+|\*+$/g, "");
  const approve =
    /^approve(?:d)?\**(?![a-z])[\s:,-]*(?:plan\s+)?`?([a-f0-9]{8,64})?`?[\s.!]*$/i.exec(t);
  if (approve)
    return { decision: "approved", hashPrefix: approve[1]?.toLowerCase() ?? null, note: null };
  const reject = /^reject(?:ed)?\**(?![a-z])[\s:,-]*([\s\S]*)$/i.exec(t);
  if (reject) {
    const note = (reject[1] ?? "").trim().slice(0, 1000);
    return { decision: "rejected", hashPrefix: null, note: note.length > 0 ? note : null };
  }
  return null;
}
