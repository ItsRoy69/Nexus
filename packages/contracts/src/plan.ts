// Plans and approvals. An approval binds to `planHash` (D3).
import { type Static, Type } from "@sinclair/typebox";
import { Action } from "./actions.js";
import { AccountId, IssueKey, Reason, Sha256Hex, Timestamp } from "./common.js";
import { Step } from "./fleet.js";
import { PlacementChosen, PlacementDecision } from "./placement.js";
import { PolicyResult } from "./policy.js";

export const PlanStatus = Type.Union(
  [
    Type.Literal("proposed"),
    Type.Literal("approved"),
    Type.Literal("rejected"),
    Type.Literal("expired"),
    Type.Literal("superseded"),
    Type.Literal("executed"),
  ],
  { title: "PlanStatus" },
);
export type PlanStatus = Static<typeof PlanStatus>;

export const Plan = Type.Object(
  {
    planId: Type.String(),
    taskId: Type.String(),
    siteId: Type.String(),
    issueKey: Type.Union([IssueKey, Type.Null()]),
    actions: Type.Array(Action),
    steps: Type.Array(Step),
    chosen: Type.Union([PlacementChosen, Type.Null()]),
    placement: Type.Union([PlacementDecision, Type.Null()]),
    policy: PolicyResult,
    planHash: Sha256Hex,
    summary: Type.String(),
    reasons: Type.Array(Reason),
    status: PlanStatus,
    createdAt: Timestamp,
    /** Approving after this returns 409 "This plan expired" (E1.5). */
    expiresAt: Timestamp,
    /** The work item's updatedAt the plan was built from (E5.4). */
    contextUpdatedAt: Type.Union([Timestamp, Type.Null()]),
    supersedes: Type.Union([Type.String(), Type.Null()]),
  },
  { title: "Plan" },
);
export type Plan = Static<typeof Plan>;

export const ApprovalDecision = Type.Union([Type.Literal("approved"), Type.Literal("rejected")], {
  title: "ApprovalDecision",
});
export type ApprovalDecision = Static<typeof ApprovalDecision>;

export const ApprovalVia = Type.Union(
  [Type.Literal("card"), Type.Literal("panel"), Type.Literal("auto"), Type.Literal("policy")],
  { title: "ApprovalVia" },
);
export type ApprovalVia = Static<typeof ApprovalVia>;

export const Approval = Type.Object(
  {
    approvalId: Type.String(),
    siteId: Type.String(),
    taskId: Type.String(),
    planId: Type.String(),
    planHash: Sha256Hex,
    decision: ApprovalDecision,
    /** The account from the verified token, or "nexus" for auto and policy approvals. */
    by: AccountId,
    via: ApprovalVia,
    note: Type.Union([Type.String({ maxLength: 1000 }), Type.Null()]),
    at: Timestamp,
  },
  { title: "Approval" },
);
export type Approval = Static<typeof Approval>;

/** C2 POST /panel/v1/approvals. The acting account comes from the verified token only. */
export const ApprovalRequest = Type.Object(
  {
    planId: Type.String(),
    planHash: Sha256Hex,
    decision: ApprovalDecision,
    note: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { title: "ApprovalRequest", additionalProperties: false },
);
export type ApprovalRequest = Static<typeof ApprovalRequest>;
