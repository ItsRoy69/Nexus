// C8 Fleet API: expansion, runs, step dispatch (D16), tool results and run events.
// Everything here that is hashed or signed carries integers and strings only (D27).
import { type Static, Type } from "@sinclair/typebox";
import { Action } from "./actions.js";
import { EnvName, IssueKey, Sha256Hex, SiteId, Timestamp } from "./common.js";
import { HealthCheck } from "./context.js";
import { PlacementChosen } from "./placement.js";
import { Artifact, RuntimeSpec } from "./settings.js";

export const STEP_KINDS = [
  "pull",
  "start",
  "health_check",
  "switch_traffic",
  "stop",
  "run_suite",
  "bake",
] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export const StepKindSchema = Type.Union(
  STEP_KINDS.map((k) => Type.Literal(k)),
  { title: "StepKind" },
);

/** Per-kind parameters, flattened. Which fields a kind uses is listed in packages/contracts/README.md. */
export const StepParams = Type.Object(
  {
    artifact: Type.Optional(Artifact),
    runtime: Type.Optional(RuntimeSpec),
    port: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65535 })),
    path: Type.Optional(Type.String({ pattern: "^/[A-Za-z0-9._~/-]{0,200}$" })),
    expectStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
    probes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    intervalSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
    probeTimeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
    toVersion: Type.Optional(Type.String()),
    fromVersion: Type.Optional(Type.String()),
    stopVersion: Type.Optional(Type.String()),
    durationSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
    args: Type.Optional(Type.Array(Type.String({ maxLength: 256 }))),
  },
  { title: "StepParams", additionalProperties: false },
);
export type StepParams = Static<typeof StepParams>;

export const StepPhase = Type.Union([Type.Literal("forward"), Type.Literal("compensate")], {
  title: "StepPhase",
});
export type StepPhase = Static<typeof StepPhase>;

export const Step = Type.Object(
  {
    stepId: Type.String({ pattern: "^[sc][0-9]{2,3}$" }),
    actionIndex: Type.Integer({ minimum: 0 }),
    phase: StepPhase,
    /** For a compensate step: the forward step it undoes (D17). */
    compensates: Type.Optional(Type.String()),
    kind: StepKindSchema,
    nodeId: Type.String(),
    service: Type.String(),
    version: Type.String(),
    params: StepParams,
    timeoutSec: Type.Integer({ minimum: 1, maximum: 7200 }),
    maxAttempts: Type.Integer({ minimum: 1, maximum: 5 }),
    /** Forward steps run once all of these succeeded. Steps with the same deps may run together. */
    dependsOn: Type.Array(Type.String()),
    idempotent: Type.Boolean(),
    /** One short sentence for the status line, e.g. "Start checkout 2.3 beside 2.2 on eu-1a". */
    label: Type.String(),
  },
  { title: "Step", additionalProperties: false },
);
export type Step = Static<typeof Step>;

export const ServiceSpec = Type.Object(
  {
    name: Type.String(),
    kind: Type.Union([Type.Literal("service"), Type.Literal("suite"), Type.Literal("scheduled")]),
    runtime: RuntimeSpec,
    port: Type.Union([Type.Integer(), Type.Null()]),
    artifacts: Type.Array(
      Type.Object({ version: Type.String(), artifact: Artifact }, { title: "VersionArtifact" }),
    ),
    /** The version each chosen node runs now (null when none), read when the plan was built. */
    current: Type.Array(
      Type.Object(
        { nodeId: Type.String(), version: Type.Union([Type.String(), Type.Null()]) },
        { title: "NodeCurrentVersion" },
      ),
    ),
  },
  { title: "ServiceSpec" },
);
export type ServiceSpec = Static<typeof ServiceSpec>;

export const ServiceHealthChecks = Type.Object(
  { service: Type.String(), checks: Type.Array(HealthCheck) },
  { title: "ServiceHealthChecks" },
);

export const ExpandRequest = Type.Object(
  {
    siteId: SiteId,
    actions: Type.Array(Action, { minItems: 1 }),
    placement: PlacementChosen,
    services: Type.Array(ServiceSpec),
    healthChecks: Type.Array(ServiceHealthChecks),
  },
  { title: "ExpandRequest" },
);
export type ExpandRequest = Static<typeof ExpandRequest>;

export const ExpandResponse = Type.Object({ steps: Type.Array(Step) }, { title: "ExpandResponse" });
export type ExpandResponse = Static<typeof ExpandResponse>;

export const CreateRunRequest = Type.Object(
  {
    runId: Type.String(),
    siteId: SiteId,
    taskId: Type.String(),
    issueKey: Type.Union([IssueKey, Type.Null()]),
    planHash: Sha256Hex,
    actions: Type.Array(Action, { minItems: 1 }),
    placement: PlacementChosen,
    services: Type.Array(ServiceSpec),
    healthChecks: Type.Array(ServiceHealthChecks),
    environment: EnvName,
    notBefore: Type.Union([Timestamp, Type.Null()]),
    callbackUrl: Type.String(),
  },
  { title: "CreateRunRequest" },
);
export type CreateRunRequest = Static<typeof CreateRunRequest>;

export const StepStatus = Type.Union(
  [
    Type.Literal("pending"),
    Type.Literal("dispatched"),
    Type.Literal("running"),
    Type.Literal("succeeded"),
    Type.Literal("failed"),
    Type.Literal("timed_out"),
    Type.Literal("unknown"),
    Type.Literal("canceled"),
    Type.Literal("rejected"),
    Type.Literal("skipped"),
  ],
  { title: "StepStatus" },
);
export type StepStatus = Static<typeof StepStatus>;

export const RunStepState = Type.Object(
  {
    stepId: Type.String(),
    status: StepStatus,
    attempts: Type.Integer({ minimum: 0 }),
    lastExecutionId: Type.Union([Type.String(), Type.Null()]),
    startedAt: Type.Union([Timestamp, Type.Null()]),
    finishedAt: Type.Union([Timestamp, Type.Null()]),
  },
  { title: "RunStepState" },
);
export type RunStepState = Static<typeof RunStepState>;

/** Execution facts only. The business outcome is the orchestrator's, set on close (D16). */
export const RunStatus = Type.Union(
  [
    Type.Literal("queued"),
    Type.Literal("scheduled"),
    Type.Literal("ready"),
    Type.Literal("active"),
    Type.Literal("canceling"),
    Type.Literal("closed"),
  ],
  { title: "RunStatus" },
);
export type RunStatus = Static<typeof RunStatus>;

export const RunOutcome = Type.Union(
  [
    Type.Literal("succeeded"),
    Type.Literal("failed"),
    Type.Literal("rolled_back"),
    Type.Literal("canceled"),
  ],
  { title: "RunOutcome" },
);
export type RunOutcome = Static<typeof RunOutcome>;

export const Run = Type.Object(
  {
    runId: Type.String(),
    siteId: Type.String(),
    taskId: Type.String(),
    issueKey: Type.Union([Type.String(), Type.Null()]),
    planHash: Sha256Hex,
    status: RunStatus,
    /** Position in the site or fleet queue while queued (E2.2, E7.6); null otherwise. */
    queuePosition: Type.Union([Type.Integer(), Type.Null()]),
    /** One run at a time per site, service and environment (E7.2). */
    lockKey: Type.String(),
    notBefore: Type.Union([Timestamp, Type.Null()]),
    steps: Type.Array(Step),
    stepStates: Type.Array(RunStepState),
    outcome: Type.Union([RunOutcome, Type.Null()]),
    cpuMs: Type.Integer({ minimum: 0 }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    closedAt: Type.Union([Timestamp, Type.Null()]),
  },
  { title: "Run" },
);
export type Run = Static<typeof Run>;

export const DispatchRequest = Type.Object(
  {
    /** Idempotency key: a repeat with the same ID returns the first result. */
    dispatchId: Type.String(),
    stepIds: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }),
    attempt: Type.Integer({ minimum: 1, maximum: 5 }),
  },
  { title: "DispatchRequest" },
);
export type DispatchRequest = Static<typeof DispatchRequest>;

export const Dispatched = Type.Object(
  {
    stepId: Type.String(),
    executionId: Type.String(),
    jobId: Type.String(),
    nodeId: Type.String(),
    attempt: Type.Integer(),
  },
  { title: "Dispatched" },
);
export const DispatchResponse = Type.Object(
  { dispatchId: Type.String(), dispatches: Type.Array(Dispatched) },
  { title: "DispatchResponse" },
);
export type DispatchResponse = Static<typeof DispatchResponse>;

export const CloseRunRequest = Type.Object(
  { outcome: RunOutcome, reason: Type.String() },
  { title: "CloseRunRequest" },
);
export type CloseRunRequest = Static<typeof CloseRunRequest>;

export const CancelRunRequest = Type.Object(
  { reason: Type.String() },
  { title: "CancelRunRequest" },
);
export type CancelRunRequest = Static<typeof CancelRunRequest>;

export const STEP_ERROR_CODES = [
  "HEALTH_CHECK_FAILED",
  "PULL_FAILED",
  "DIGEST_MISMATCH",
  "START_FAILED",
  "STOP_FAILED",
  "SWITCH_FAILED",
  "TRAFFIC_STATE_UNKNOWN",
  "SUITE_FAILED",
  "TIMEOUT",
  "NODE_OFFLINE",
  "SIGNATURE_INVALID",
  "WRONG_NODE",
  "JOB_EXPIRED",
  "REPLAYED",
  "NOT_ALLOWED",
  "UNSUPPORTED_RUNTIME",
  "CANCELED",
  "INTERNAL",
] as const;
export type StepErrorCode = (typeof STEP_ERROR_CODES)[number];
export const StepErrorCodeSchema = Type.Union(
  STEP_ERROR_CODES.map((c) => Type.Literal(c)),
  { title: "StepErrorCode" },
);

export const ToolStatus = Type.Union(
  [
    Type.Literal("succeeded"),
    Type.Literal("failed"),
    Type.Literal("timed_out"),
    Type.Literal("unknown"),
    Type.Literal("canceled"),
    Type.Literal("rejected"),
  ],
  { title: "ToolStatus" },
);
export type ToolStatus = Static<typeof ToolStatus>;

export const ToolClassification = Type.Union(
  [
    Type.Literal("success"),
    Type.Literal("transient_failure"),
    Type.Literal("permanent_failure"),
    Type.Literal("uncertain"),
    Type.Literal("policy_violation"),
  ],
  { title: "ToolClassification" },
);
export type ToolClassification = Static<typeof ToolClassification>;

export const SideEffectResource = Type.Object(
  {
    kind: Type.String(),
    id: Type.String(),
    change: Type.Union([
      Type.Literal("created"),
      Type.Literal("modified"),
      Type.Literal("deleted"),
      Type.Literal("none"),
    ]),
  },
  { title: "SideEffectResource" },
);

/**
 * The structured result of one tool call (one step attempt), sent to the orchestrator after
 * every execution. The orchestrator alone decides what happens next (D16).
 */
export const ToolResult = Type.Object(
  {
    executionId: Type.String(),
    correlation: Type.Object(
      {
        siteId: Type.String(),
        taskId: Type.String(),
        runId: Type.String(),
        stepId: Type.String(),
        attempt: Type.Integer({ minimum: 1 }),
        dispatchId: Type.String(),
      },
      { title: "ToolCorrelation" },
    ),
    tool: Type.Literal("fleet.step"),
    action: StepKindSchema,
    nodeId: Type.String(),
    status: ToolStatus,
    classification: ToolClassification,
    retryable: Type.Boolean(),
    output: Type.Record(Type.String(), Type.Unknown()),
    error: Type.Union([
      Type.Object(
        {
          code: StepErrorCodeSchema,
          message: Type.String(),
          details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        },
        { title: "ToolError" },
      ),
      Type.Null(),
    ]),
    sideEffects: Type.Object(
      {
        applied: Type.Union([Type.Literal("yes"), Type.Literal("no"), Type.Literal("unknown")]),
        reversible: Type.Boolean(),
        resources: Type.Array(SideEffectResource),
      },
      { title: "SideEffects" },
    ),
    metrics: Type.Object(
      { cpuMs: Type.Integer({ minimum: 0 }), wallMs: Type.Integer({ minimum: 0 }) },
      { title: "ToolMetrics" },
    ),
    startedAt: Type.Union([Timestamp, Type.Null()]),
    finishedAt: Timestamp,
  },
  { title: "ToolResult" },
);
export type ToolResult = Static<typeof ToolResult>;

export const RUN_EVENT_TYPES = [
  "run.queued",
  "run.scheduled",
  "run.ready",
  "step.dispatched",
  "step.started",
  "step.log",
  "step.result",
  "node.offline",
  "run.canceling",
  "run.closed",
] as const;
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];
export const RunEventTypeSchema = Type.Union(
  RUN_EVENT_TYPES.map((t) => Type.Literal(t)),
  { title: "RunEventType" },
);

/** One fleet → cloud webhook event. At least once, in `seq` order; dedupe by (runId, seq). */
export const RunEvent = Type.Object(
  {
    runId: Type.String(),
    siteId: Type.String(),
    taskId: Type.String(),
    seq: Type.Integer({ minimum: 1 }),
    type: RunEventTypeSchema,
    at: Timestamp,
    stepId: Type.Optional(Type.String()),
    nodeId: Type.Optional(Type.String()),
    position: Type.Optional(Type.Integer({ minimum: 0 })),
    lines: Type.Optional(Type.Array(Type.String())),
    message: Type.Optional(Type.String()),
    result: Type.Optional(ToolResult),
  },
  { title: "RunEvent" },
);
export type RunEvent = Static<typeof RunEvent>;

export const SandboxRequest = Type.Object(
  {
    baseline: Type.Array(
      Type.Object(
        { service: Type.String(), version: Type.String(), environment: Type.String() },
        { title: "BaselineEntry" },
      ),
    ),
    services: Type.Array(ServiceSpec),
  },
  { title: "SandboxRequest" },
);
export type SandboxRequest = Static<typeof SandboxRequest>;

export const EnrolmentTokenRequest = Type.Object(
  {
    ttlSec: Type.Integer({ minimum: 60, maximum: 86400 }),
    name: Type.Optional(Type.String()),
    region: Type.String(),
    gridZone: Type.String(),
    /**
     * Exactly one (v1.2, D28): a node's inventory doesn't say which environment an instance
     * serves, so environments are kept on separate nodes. Enrol one node per environment.
     */
    environments: Type.Array(EnvName, { minItems: 1, maxItems: 1 }),
  },
  { title: "EnrolmentTokenRequest" },
);
export type EnrolmentTokenRequest = Static<typeof EnrolmentTokenRequest>;

export const EnrolmentTokenResponse = Type.Object(
  {
    token: Type.String(),
    expiresAt: Timestamp,
    fleetUrl: Type.String(),
    caFingerprint: Type.String({ pattern: "^sha256:[a-f0-9]{64}$" }),
    installCommand: Type.String(),
  },
  { title: "EnrolmentTokenResponse" },
);
export type EnrolmentTokenResponse = Static<typeof EnrolmentTokenResponse>;
