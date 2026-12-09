// C2 settings and the service catalog, including runtimes (D18) and approval policies (D20).
import { type Static, Type } from "@sinclair/typebox";
import { ActionTypeSchema } from "./actions.js";
import { AccountId, EnvName, ServiceName, Sha256Hex, Timestamp, Version } from "./common.js";

/** How a node starts and supervises a workload (D18). Commands come from here and the node's
 * own runtime profiles, never from a ticket or the model. */
export const RuntimeType = Type.Union(
  [
    Type.Literal("auto"),
    Type.Literal("node"),
    Type.Literal("python"),
    Type.Literal("java"),
    Type.Literal("go"),
    Type.Literal("binary"),
    Type.Literal("container"),
  ],
  { title: "RuntimeType" },
);
export const ProcessManager = Type.Union(
  [
    Type.Literal("systemd"),
    Type.Literal("cron"),
    Type.Literal("container"),
    Type.Literal("supervised"),
  ],
  { title: "ProcessManager" },
);
export const RuntimeLauncher = Type.Union(
  [Type.Literal("none"), Type.Literal("pm2"), Type.Literal("uvicorn"), Type.Literal("gunicorn")],
  { title: "RuntimeLauncher" },
);

export const RuntimeSpec = Type.Object(
  {
    type: RuntimeType,
    manager: ProcessManager,
    launcher: Type.Optional(RuntimeLauncher),
    /** argv, no shell. Tokens {port}, {version}, {releaseDir} are filled in by the node. */
    entrypoint: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }))),
    /** Non-secret environment only. Secrets come from the node's own secret files. */
    env: Type.Optional(
      Type.Record(Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,63}$" }), Type.String()),
    ),
    /** Five-field cron expression, only for manager "cron". */
    schedule: Type.Optional(Type.String({ maxLength: 100 })),
  },
  { title: "RuntimeSpec", additionalProperties: false },
);
export type RuntimeSpec = Static<typeof RuntimeSpec>;

export const Artifact = Type.Object(
  {
    type: Type.Union([Type.Literal("tarball"), Type.Literal("container")]),
    /** A URL for a tarball, or an image reference for a container. */
    ref: Type.String({ minLength: 1, maxLength: 1024 }),
    sha256: Sha256Hex,
  },
  { title: "Artifact", additionalProperties: false },
);
export type Artifact = Static<typeof Artifact>;

export const ServiceVersion = Type.Object(
  { version: Version, artifact: Artifact, releasedAt: Type.Optional(Timestamp) },
  { title: "ServiceVersion" },
);
export type ServiceVersion = Static<typeof ServiceVersion>;

export const ServiceTier = Type.Union(
  [Type.Literal("critical"), Type.Literal("standard"), Type.Literal("low")],
  { title: "ServiceTier" },
);
export type ServiceTier = Static<typeof ServiceTier>;

export const CatalogEntry = Type.Object(
  {
    name: ServiceName,
    kind: Type.Union([Type.Literal("service"), Type.Literal("suite"), Type.Literal("scheduled")]),
    displayName: Type.Optional(Type.String()),
    runtime: RuntimeSpec,
    /** The public port a service listens on behind the node's proxy. */
    port: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65535 })),
    healthPath: Type.String({ pattern: "^/[A-Za-z0-9._~/-]*$", default: "/healthz" }),
    environments: Type.Array(EnvName),
    tier: ServiceTier,
    dependencies: Type.Array(ServiceName),
    configurationItems: Type.Array(Type.String({ maxLength: 128 })),
    versions: Type.Array(ServiceVersion),
    owner: Type.Optional(AccountId),
  },
  { title: "CatalogEntry" },
);
export type CatalogEntry = Static<typeof CatalogEntry>;

export const EnvironmentSettings = Type.Object(
  {
    name: EnvName,
    aliases: Type.Array(Type.String({ minLength: 1, maxLength: 32 })),
    production: Type.Boolean(),
    approvers: Type.Array(AccountId),
    /** Production defaults to true: a named approver who is not the requester. */
    requireNamedApprover: Type.Boolean(),
    allowSelfApproval: Type.Boolean(),
  },
  { title: "EnvironmentSettings" },
);
export type EnvironmentSettings = Static<typeof EnvironmentSettings>;

export const RegionSettings = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 32 }),
    gridZone: Type.String({ minLength: 1, maxLength: 32 }),
    residencyLabels: Type.Array(Type.String()),
  },
  { title: "RegionSettings" },
);
export type RegionSettings = Static<typeof RegionSettings>;

export const Risk = Type.Union(
  [Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")],
  {
    title: "Risk",
  },
);
export type Risk = Static<typeof Risk>;

/** One configurable approval rule (D20). Rules run in order after the mandatory guardrails. */
export const ApprovalPolicyRule = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" }),
    description: Type.String(),
    match: Type.Object(
      {
        environments: Type.Optional(Type.Array(EnvName)),
        actionTypes: Type.Optional(Type.Array(ActionTypeSchema)),
        serviceTiers: Type.Optional(Type.Array(ServiceTier)),
        services: Type.Optional(Type.Array(ServiceName)),
        configurationItems: Type.Optional(Type.Array(Type.String())),
        minBlastRadius: Type.Optional(Type.Integer({ minimum: 0 })),
        minRisk: Type.Optional(Risk),
        dependencyImpact: Type.Optional(
          Type.Union([Type.Literal("none"), Type.Literal("some"), Type.Literal("critical")]),
        ),
      },
      { title: "ApprovalPolicyMatch" },
    ),
    effect: Type.Union([
      Type.Literal("auto_approve"),
      Type.Literal("requester"),
      Type.Literal("named"),
      Type.Literal("deny"),
    ]),
    approvers: Type.Optional(Type.Array(AccountId)),
    reason: Type.String({ minLength: 1 }),
  },
  { title: "ApprovalPolicyRule" },
);
export type ApprovalPolicyRule = Static<typeof ApprovalPolicyRule>;

export const SettingsGoal = Type.Object(
  { name: Type.String(), carbonFocus: Type.Boolean() },
  { title: "SettingsGoal" },
);

export const EcoMode = Type.Union(
  [Type.Literal("green"), Type.Literal("balanced"), Type.Literal("fast")],
  { title: "EcoMode" },
);
export type EcoMode = Static<typeof EcoMode>;
/** Proposed EcoRoute presets (build.md 8.1). */
export const ECO_MODE_WEIGHTS: Record<EcoMode, number> = {
  green: 0.75,
  balanced: 0.5,
  fast: 0.125,
};

export const SiteSettings = Type.Object(
  {
    /** Optimistic concurrency: PUT must send the version it read. */
    version: Type.Integer({ minimum: 0 }),
    timeZone: Type.String({ minLength: 1, maxLength: 64 }),
    environments: Type.Array(EnvironmentSettings),
    regions: Type.Array(RegionSettings),
    services: Type.Array(CatalogEntry),
    approvalPolicies: Type.Array(ApprovalPolicyRule),
    autoApprove: Type.Object(
      { actionTypes: Type.Array(ActionTypeSchema), environments: Type.Array(EnvName) },
      { title: "AutoApproveSettings" },
    ),
    ecoMode: EcoMode,
    carbonWeight: Type.Number({ minimum: 0, maximum: 1 }),
    goals: Type.Array(SettingsGoal),
    sources: Type.Object(
      {
        freezeLabel: Type.String(),
        runbookLabel: Type.String(),
        confluenceSpaces: Type.Array(Type.String()),
      },
      { title: "SourceSettings" },
    ),
    /** The status that triggers NEXUS on a transition; null keeps that trigger off (E2.6). */
    transitionStatus: Type.Union([Type.String(), Type.Null()]),
    planTtlSec: Type.Integer({ minimum: 300, maximum: 604800 }),
    handoffAfterSec: Type.Integer({ minimum: 60, maximum: 3300 }),
    limits: Type.Object(
      {
        runsConcurrent: Type.Integer({ minimum: 1, maximum: 20 }),
        runsPerHour: Type.Integer({ minimum: 1, maximum: 500 }),
        queueCap: Type.Integer({ minimum: 0, maximum: 200 }),
      },
      { title: "SiteLimits" },
    ),
    sandbox: Type.Object(
      {
        attached: Type.Boolean(),
        attachedAt: Type.Union([Timestamp, Type.Null()]),
        lastError: Type.Union([Type.String(), Type.Null()]),
      },
      { title: "SandboxStatus" },
    ),
    demo: Type.Object(
      {
        projectKey: Type.Union([Type.String(), Type.Null()]),
        approverAccountId: Type.Union([AccountId, Type.Null()]),
      },
      { title: "DemoSettings" },
    ),
  },
  { title: "SiteSettings" },
);
export type SiteSettings = Static<typeof SiteSettings>;
