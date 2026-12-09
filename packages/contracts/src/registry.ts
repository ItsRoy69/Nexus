// Every schema published as JSON Schema, and the subset generated into Go (go/types_gen.go).
import type { TSchema } from "@sinclair/typebox";
import * as A from "./actions.js";
import * as C from "./common.js";
import * as X from "./context.js";
import * as F from "./fleet.js";
import * as N from "./node.js";
import * as P from "./panel.js";
import * as L from "./placement.js";
import * as Pl from "./plan.js";
import * as Po from "./policy.js";
import * as R from "./receipt.js";
import * as S from "./settings.js";
import * as T from "./task.js";

export const PUBLISHED: Record<string, TSchema> = {
  ErrorBody: C.ErrorBody,
  Action: A.Action,
  Request: A.Request,
  PlannerResult: A.PlannerResult,
  WorkContext: X.WorkContext,
  HealthCheck: X.HealthCheck,
  RuntimeSpec: S.RuntimeSpec,
  Artifact: S.Artifact,
  CatalogEntry: S.CatalogEntry,
  ApprovalPolicyRule: S.ApprovalPolicyRule,
  SiteSettings: S.SiteSettings,
  PolicyResult: Po.PolicyResult,
  NodeInfo: L.NodeInfo,
  CarbonSnapshot: L.CarbonSnapshot,
  PlacementRequest: L.PlacementRequest,
  PlacementChosen: L.PlacementChosen,
  PlacementDecision: L.PlacementDecision,
  Step: F.Step,
  ServiceSpec: F.ServiceSpec,
  ExpandRequest: F.ExpandRequest,
  ExpandResponse: F.ExpandResponse,
  CreateRunRequest: F.CreateRunRequest,
  Run: F.Run,
  DispatchRequest: F.DispatchRequest,
  DispatchResponse: F.DispatchResponse,
  CloseRunRequest: F.CloseRunRequest,
  CancelRunRequest: F.CancelRunRequest,
  ToolResult: F.ToolResult,
  RunEvent: F.RunEvent,
  SandboxRequest: F.SandboxRequest,
  EnrolmentTokenRequest: F.EnrolmentTokenRequest,
  EnrolmentTokenResponse: F.EnrolmentTokenResponse,
  Job: N.Job,
  SignedJob: N.SignedJob,
  EnrolRequest: N.EnrolRequest,
  EnrolResponse: N.EnrolResponse,
  NodeEvent: N.NodeEvent,
  NodeEventBatch: N.NodeEventBatch,
  HeartbeatRequest: N.HeartbeatRequest,
  HeartbeatResponse: N.HeartbeatResponse,
  NodeAllowList: N.NodeAllowList,
  Plan: Pl.Plan,
  Approval: Pl.Approval,
  ApprovalRequest: Pl.ApprovalRequest,
  Receipt: R.Receipt,
  ReceiptSummary: R.ReceiptSummary,
  Rollup: R.Rollup,
  ChainVerification: R.ChainVerification,
  IssueState: P.IssueState,
  TaskSummary: P.TaskSummary,
  LifecycleEvent: P.LifecycleEvent,
  DemoAttachRequest: P.DemoAttachRequest,
  OutboxItem: P.OutboxItem,
  OutboxAck: P.OutboxAck,
  TaskState: T.TaskStateSchema,
};

/** The fleet and node agent's view of the contracts: C8 and C9 only. */
export const GO_TYPES: string[] = [
  "ErrorBody",
  "Action",
  "HealthCheck",
  "RuntimeSpec",
  "Artifact",
  "NodeInfo",
  "PlacementChosen",
  "Step",
  "ServiceSpec",
  "ExpandRequest",
  "ExpandResponse",
  "CreateRunRequest",
  "Run",
  "DispatchRequest",
  "DispatchResponse",
  "CloseRunRequest",
  "CancelRunRequest",
  "ToolResult",
  "RunEvent",
  "SandboxRequest",
  "EnrolmentTokenRequest",
  "EnrolmentTokenResponse",
  "Job",
  "SignedJob",
  "EnrolRequest",
  "EnrolResponse",
  "NodeEvent",
  "NodeEventBatch",
  "HeartbeatRequest",
  "HeartbeatResponse",
  "NodeAllowList",
];
