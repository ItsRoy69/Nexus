// C2 Panel API shapes the Forge UI reads, plus C3 lifecycle and C11 outbox fallback.
import { type Static, Type } from "@sinclair/typebox";
import { Action } from "./actions.js";
import { AccountId, Reason, SourceRef, Timestamp } from "./common.js";
import { RunStatus, StepKindSchema, StepPhase, StepStatus } from "./fleet.js";
import { CarbonProvenance, Estimates, PlacementMode } from "./placement.js";
import { Approval, PlanStatus } from "./plan.js";
import { RuleOutcome, Verdict } from "./policy.js";
import { Outcome, ReceiptSummary } from "./receipt.js";
import { Risk } from "./settings.js";
import { JiraTaskStateSchema, StatusLine, TaskStateSchema } from "./task.js";

export const PanelStep = Type.Object(
  {
    stepId: Type.String(),
    label: Type.String(),
    kind: StepKindSchema,
    phase: StepPhase,
    nodeId: Type.String(),
    status: StepStatus,
    attempts: Type.Integer(),
  },
  { title: "PanelStep" },
);
export type PanelStep = Static<typeof PanelStep>;

export const IssueState = Type.Object(
  {
    issueKey: Type.String(),
    task: Type.Union([
      Type.Object(
        {
          taskId: Type.String(),
          state: TaskStateSchema,
          jiraState: JiraTaskStateSchema,
          statusLine: Type.String(),
          requester: AccountId,
          startedAt: Timestamp,
          updatedAt: Timestamp,
        },
        { title: "PanelTask" },
      ),
      Type.Null(),
    ]),
    plan: Type.Union([
      Type.Object(
        {
          planId: Type.String(),
          planHash: Type.String(),
          status: PlanStatus,
          summary: Type.String(),
          actions: Type.Array(Action),
          steps: Type.Array(PanelStep),
          reasons: Type.Array(Reason),
          verdict: Verdict,
          risk: Risk,
          rules: Type.Array(RuleOutcome),
          approvers: Type.Array(AccountId),
          selfApprovable: Type.Boolean(),
          expiresAt: Timestamp,
          editedAfterPlanning: Type.Boolean(),
          placement: Type.Union([
            Type.Object(
              {
                mode: PlacementMode,
                region: Type.String(),
                nodeIds: Type.Array(Type.String()),
                notBefore: Timestamp,
                reasons: Type.Array(Reason),
                estimates: Type.Union([Estimates, Type.Null()]),
                carbon: CarbonProvenance,
              },
              { title: "PanelPlacement" },
            ),
            Type.Null(),
          ]),
        },
        { title: "PanelPlan" },
      ),
      Type.Null(),
    ]),
    run: Type.Union([
      Type.Object(
        {
          runId: Type.String(),
          status: RunStatus,
          queuePosition: Type.Union([Type.Integer(), Type.Null()]),
          notBefore: Type.Union([Timestamp, Type.Null()]),
        },
        { title: "PanelRun" },
      ),
      Type.Null(),
    ]),
    approvals: Type.Array(Approval),
    receipts: Type.Array(ReceiptSummary),
    context: Type.Union([
      Type.Object(
        {
          sources: Type.Array(SourceRef),
          inaccessible: Type.Array(
            Type.Object({ ref: SourceRef, status: Type.Integer() }, { title: "PanelInaccessible" }),
          ),
          truncated: Type.Boolean(),
          readAt: Timestamp,
          origin: Type.String(),
        },
        { title: "PanelContext" },
      ),
      Type.Null(),
    ]),
    statusLines: Type.Array(StatusLine),
    /** What the calling user may do now, computed from the verified token. */
    can: Type.Object(
      {
        approve: Type.Boolean(),
        reject: Type.Boolean(),
        runNow: Type.Boolean(),
        cancel: Type.Boolean(),
      },
      { title: "PanelPermissions" },
    ),
    /** The panel polls again after this many seconds; longer when nothing changes (E10.1). */
    pollAfterSec: Type.Integer({ minimum: 2, maximum: 60 }),
    updatedAt: Timestamp,
  },
  { title: "IssueState" },
);
export type IssueState = Static<typeof IssueState>;

export const TaskSummary = Type.Object(
  {
    taskId: Type.String(),
    issueKey: Type.Union([Type.String(), Type.Null()]),
    state: TaskStateSchema,
    outcome: Type.Union([Outcome, Type.Null()]),
    action: Type.Union([Type.String(), Type.Null()]),
    service: Type.Union([Type.String(), Type.Null()]),
    environment: Type.Union([Type.String(), Type.Null()]),
    version: Type.Union([Type.String(), Type.Null()]),
    requester: AccountId,
    statusLine: Type.String(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  },
  { title: "TaskSummary" },
);
export type TaskSummary = Static<typeof TaskSummary>;

export const LifecycleEvent = Type.Object(
  {
    event: Type.Union([
      Type.Literal("installed"),
      Type.Literal("upgraded"),
      Type.Literal("uninstalling"),
    ]),
  },
  { title: "LifecycleEvent", additionalProperties: false },
);
export type LifecycleEvent = Static<typeof LifecycleEvent>;

export const DemoAttachRequest = Type.Object(
  { projectKey: Type.String({ pattern: "^[A-Z][A-Z0-9_]{1,9}$" }), approverAccountId: AccountId },
  { title: "DemoAttachRequest" },
);
export type DemoAttachRequest = Static<typeof DemoAttachRequest>;

export const OutboxItem = Type.Object(
  {
    outboxId: Type.String(),
    issueKey: Type.String(),
    issueId: Type.Union([Type.String(), Type.Null()]),
    kind: Type.Union([
      Type.Literal("receipt"),
      Type.Literal("approval_request"),
      Type.Literal("status"),
    ]),
    /** Atlassian Document Format. */
    body: Type.Record(Type.String(), Type.Unknown()),
    dedupeKey: Type.String(),
    attempts: Type.Integer(),
    createdAt: Timestamp,
  },
  { title: "OutboxItem" },
);
export type OutboxItem = Static<typeof OutboxItem>;

export const OutboxAck = Type.Object(
  {
    results: Type.Array(
      Type.Object(
        {
          outboxId: Type.String(),
          ok: Type.Boolean(),
          status: Type.Optional(Type.Integer()),
          retryAfterSec: Type.Optional(Type.Integer()),
          error: Type.Optional(Type.String()),
        },
        { title: "OutboxAckResult" },
      ),
    ),
  },
  { title: "OutboxAck" },
);
export type OutboxAck = Static<typeof OutboxAck>;
