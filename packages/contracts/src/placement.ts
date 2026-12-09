// C7 EcoRoute and the NodeInfo it places onto (C8).
import { type Static, Type } from "@sinclair/typebox";
import { ActionTypeSchema } from "./actions.js";
import { EnvName, Money, Reason, SiteId, Timestamp } from "./common.js";
import { EcoMode } from "./settings.js";

export const NodeService = Type.Object(
  {
    siteId: Type.Union([Type.String(), Type.Null()]),
    service: Type.String(),
    version: Type.String(),
    /** True when this version takes the service's traffic on the node. */
    active: Type.Boolean(),
  },
  { title: "NodeService" },
);
export type NodeService = Static<typeof NodeService>;

export const NodeCapabilities = Type.Object(
  {
    managers: Type.Array(Type.String()),
    runtimes: Type.Array(Type.String()),
    traffic: Type.String(),
    os: Type.String(),
    arch: Type.String(),
  },
  { title: "NodeCapabilities" },
);
export type NodeCapabilities = Static<typeof NodeCapabilities>;

export const NodeStatus = Type.Union(
  [Type.Literal("online"), Type.Literal("offline"), Type.Literal("draining")],
  { title: "NodeStatus" },
);

export const NodeInfo = Type.Object(
  {
    nodeId: Type.String(),
    name: Type.String(),
    kind: Type.Union([Type.Literal("sandbox"), Type.Literal("enrolled")]),
    /** Null for shared sandbox nodes; the owning site for enrolled nodes. */
    siteId: Type.Union([Type.String(), Type.Null()]),
    region: Type.String(),
    gridZone: Type.String(),
    environments: Type.Array(Type.String()),
    status: NodeStatus,
    lastHeartbeatAt: Type.Union([Timestamp, Type.Null()]),
    load1: Type.Number(),
    running: Type.Integer(),
    power: Type.Object({ idleW: Type.Number(), maxW: Type.Number() }, { title: "NodePower" }),
    costPerHour: Money,
    capabilities: NodeCapabilities,
    agentVersion: Type.String(),
    services: Type.Array(NodeService),
  },
  { title: "NodeInfo" },
);
export type NodeInfo = Static<typeof NodeInfo>;

export const CarbonPoint = Type.Object(
  { at: Timestamp, intensity_gPerKWh: Type.Number({ minimum: 0 }) },
  { title: "CarbonPoint" },
);
export type CarbonPoint = Static<typeof CarbonPoint>;

/** Hourly intensity per grid zone: the first point is "now", the rest a forecast. */
export const CarbonSnapshot = Type.Object(
  {
    source: Type.String(),
    fetchedAt: Timestamp,
    replay: Type.Boolean(),
    zones: Type.Record(Type.String(), Type.Array(CarbonPoint)),
  },
  { title: "CarbonSnapshot" },
);
export type CarbonSnapshot = Static<typeof CarbonSnapshot>;

export const PlacementJob = Type.Object(
  {
    actionIndex: Type.Integer({ minimum: 0 }),
    kind: ActionTypeSchema,
    service: Type.String(),
    environment: EnvName,
    estCpuSeconds: Type.Number({ minimum: 0 }),
  },
  { title: "PlacementJob" },
);
export type PlacementJob = Static<typeof PlacementJob>;

export const PlacementConstraints = Type.Object(
  {
    deadline: Type.Union([Timestamp, Type.Null()]),
    urgent: Type.Boolean(),
    urgencyReason: Type.Union([Type.String(), Type.Null()]),
    flexible: Type.Boolean(),
    allowedRegions: Type.Union([Type.Array(Type.String()), Type.Null()]),
    carbonWeight: Type.Number({ minimum: 0, maximum: 1 }),
    mode: EcoMode,
  },
  { title: "PlacementConstraints" },
);
export type PlacementConstraints = Static<typeof PlacementConstraints>;

export const ExcludeWindow = Type.Object(
  { from: Timestamp, to: Timestamp, reason: Type.String() },
  { title: "ExcludeWindow" },
);

export const PlacementRequest = Type.Object(
  {
    siteId: SiteId,
    jobs: Type.Array(PlacementJob, { minItems: 1 }),
    constraints: PlacementConstraints,
    nodes: Type.Array(NodeInfo),
    now: Timestamp,
    /** Windows EcoRoute must not start in, such as the nightly reset (E6.8). */
    excludeWindows: Type.Array(ExcludeWindow),
    /** The largest snapshot age that still counts as live data (E6.5). */
    maxCarbonAgeSec: Type.Integer({ minimum: 0 }),
  },
  { title: "PlacementRequest" },
);
export type PlacementRequest = Static<typeof PlacementRequest>;

/** The part of a placement that `planHash` covers. Integers and strings only (D27). */
export const PlacementChosen = Type.Object(
  {
    region: Type.String(),
    nodeIds: Type.Array(Type.String(), { minItems: 1 }),
    notBefore: Timestamp,
  },
  { title: "PlacementChosen", additionalProperties: false },
);
export type PlacementChosen = Static<typeof PlacementChosen>;

export const PlacementMode = Type.Union(
  [Type.Literal("now_fastest"), Type.Literal("now_greenest"), Type.Literal("scheduled_greenest")],
  { title: "PlacementMode" },
);
export type PlacementMode = Static<typeof PlacementMode>;

export const RankedOption = Type.Object(
  {
    region: Type.String(),
    nodeIds: Type.Array(Type.String()),
    start: Timestamp,
    finishAt: Timestamp,
    intensity_gPerKWh: Type.Union([Type.Number(), Type.Null()]),
    est_gCO2e: Type.Union([Type.Number(), Type.Null()]),
    cost: Money,
    score: Type.Number(),
    excluded: Type.Union([Type.String(), Type.Null()]),
  },
  { title: "RankedOption" },
);
export type RankedOption = Static<typeof RankedOption>;

export const CarbonProvenance = Type.Object(
  {
    source: Type.String(),
    fetchedAt: Type.Union([Timestamp, Type.Null()]),
    replay: Type.Boolean(),
    stale: Type.Boolean(),
    available: Type.Boolean(),
    horizonEnd: Type.Union([Timestamp, Type.Null()]),
  },
  { title: "CarbonProvenance" },
);
export type CarbonProvenance = Static<typeof CarbonProvenance>;

export const Estimates = Type.Object(
  {
    wallSec: Type.Number(),
    cpuSec: Type.Number(),
    energy_kWh: Type.Number(),
    est_gCO2e: Type.Union([Type.Number(), Type.Null()]),
    cost: Money,
  },
  { title: "Estimates" },
);
export type Estimates = Static<typeof Estimates>;

export const PlacementDecision = Type.Object(
  {
    feasible: Type.Boolean(),
    mode: PlacementMode,
    chosen: Type.Union([PlacementChosen, Type.Null()]),
    ranked: Type.Array(RankedOption),
    reasons: Type.Array(Reason),
    estimates: Type.Union([Estimates, Type.Null()]),
    savingsVsNow: Type.Union([
      Type.Object({ gCO2e: Type.Number(), percent: Type.Number() }, { title: "Savings" }),
      Type.Null(),
    ]),
    carbon: CarbonProvenance,
    /** Which engine decided: the real EcoRoute or the fixed stub (STUB_ECOROUTE=1). */
    engine: Type.Union([Type.Literal("ecoroute"), Type.Literal("stub")]),
  },
  { title: "PlacementDecision" },
);
export type PlacementDecision = Static<typeof PlacementDecision>;
