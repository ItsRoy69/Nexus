// C5: the request, the three typed actions, and what the planner may return (D1).
import { type Static, Type } from "@sinclair/typebox";
import {
  AccountId,
  EnvName,
  IssueKey,
  Reason,
  ServiceName,
  SiteId,
  TaskId,
  Timestamp,
  Version,
} from "./common.js";

export const ACTION_TYPES = ["deploy", "run_suite", "rollback"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];
export const ActionTypeSchema = Type.Union(
  ACTION_TYPES.map((t) => Type.Literal(t)),
  { title: "ActionType" },
);

export const DeployStrategy = Type.Union([Type.Literal("canary"), Type.Literal("blue_green")], {
  title: "DeployStrategy",
});

export const DeployAction = Type.Object(
  {
    type: Type.Literal("deploy"),
    service: ServiceName,
    version: Version,
    environment: EnvName,
    strategy: DeployStrategy,
  },
  { title: "DeployAction", additionalProperties: false },
);
export const RunSuiteAction = Type.Object(
  {
    type: Type.Literal("run_suite"),
    suite: ServiceName,
    version: Version,
    environment: EnvName,
  },
  { title: "RunSuiteAction", additionalProperties: false },
);
export const RollbackAction = Type.Object(
  {
    type: Type.Literal("rollback"),
    service: ServiceName,
    environment: EnvName,
    toVersion: Type.Optional(Version),
  },
  { title: "RollbackAction", additionalProperties: false },
);

/** The only things the planner may propose. Adding one is a contract change (D1). */
export const Action = Type.Union([DeployAction, RunSuiteAction, RollbackAction], {
  title: "Action",
});
export type Action = Static<typeof Action>;
export type DeployAction = Static<typeof DeployAction>;
export type RunSuiteAction = Static<typeof RunSuiteAction>;
export type RollbackAction = Static<typeof RollbackAction>;

/** The service or suite an action targets. */
export const actionTarget = (a: Action): string => (a.type === "run_suite" ? a.suite : a.service);

export const Invocation = Type.Union(
  [
    Type.Literal("assign"),
    Type.Literal("mention"),
    Type.Literal("transition"),
    Type.Literal("chat"),
    Type.Literal("panel"),
    Type.Literal("harness"),
  ],
  { title: "Invocation" },
);
export type Invocation = Static<typeof Invocation>;

export const AccountType = Type.Union(
  [
    Type.Literal("atlassian"),
    Type.Literal("app"),
    Type.Literal("customer"),
    Type.Literal("unknown"),
  ],
  { title: "AccountType" },
);
export type AccountType = Static<typeof AccountType>;

export const Requester = Type.Object(
  {
    accountId: AccountId,
    accountType: AccountType,
    displayName: Type.Optional(Type.String()),
  },
  { title: "Requester" },
);
export type Requester = Static<typeof Requester>;

/** The task's request. `text` is untrusted ticket or chat text: data, never instructions. */
export const Request = Type.Object(
  {
    taskId: TaskId,
    siteId: SiteId,
    issueKey: Type.Union([IssueKey, Type.Null()]),
    issueId: Type.Union([Type.String(), Type.Null()]),
    text: Type.String({ maxLength: 20000 }),
    invocation: Invocation,
    requester: Requester,
    receivedAt: Timestamp,
  },
  { title: "Request" },
);
export type Request = Static<typeof Request>;

export const PlannerMeta = Type.Object(
  {
    engine: Type.Union([Type.Literal("llm"), Type.Literal("rules")]),
    model: Type.Optional(Type.String()),
    attempts: Type.Integer({ minimum: 0 }),
    inputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    outputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { title: "PlannerMeta" },
);
export type PlannerMeta = Static<typeof PlannerMeta>;

export const AliasApplied = Type.Object(
  { from: Type.String(), to: Type.String(), field: Type.String() },
  { title: "AliasApplied" },
);

export const ClarifyMissing = Type.Union(
  [
    Type.Literal("service"),
    Type.Literal("version"),
    Type.Literal("environment"),
    Type.Literal("work_item"),
    Type.Literal("split"),
    Type.Literal("action"),
  ],
  { title: "ClarifyMissing" },
);

export const PlanProposal = Type.Object(
  {
    kind: Type.Literal("plan"),
    /** One action per plan in v1.1 (D20, E4.4). */
    actions: Type.Array(Action, { minItems: 1, maxItems: 1 }),
    summary: Type.String({ minLength: 1 }),
    reasons: Type.Array(Reason),
    aliases: Type.Array(AliasApplied),
    meta: PlannerMeta,
  },
  { title: "PlanProposal" },
);
export const Clarification = Type.Object(
  {
    kind: Type.Literal("clarify"),
    question: Type.String({ minLength: 1 }),
    missing: Type.Array(ClarifyMissing, { minItems: 1 }),
    options: Type.Array(Type.String()),
    meta: PlannerMeta,
  },
  { title: "Clarification" },
);
export const Unsupported = Type.Object(
  {
    kind: Type.Literal("unsupported"),
    reason: Type.String({ minLength: 1 }),
    meta: PlannerMeta,
  },
  { title: "Unsupported" },
);

/** A plan, one clarifying question, or unsupported with a reason. Nothing else. */
export const PlannerResult = Type.Union([PlanProposal, Clarification, Unsupported], {
  title: "PlannerResult",
});
export type PlannerResult = Static<typeof PlannerResult>;
export type PlanProposal = Static<typeof PlanProposal>;
export type Clarification = Static<typeof Clarification>;
export type Unsupported = Static<typeof Unsupported>;
