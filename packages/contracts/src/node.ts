// C9 node protocol: enrolment, signed jobs, node events and heartbeats. mTLS after enrolment.
import { type Static, Type } from "@sinclair/typebox";
import { Sha256Hex, Timestamp } from "./common.js";
import { StepKindSchema, StepParams } from "./fleet.js";
import { NodeCapabilities, NodeService } from "./placement.js";

/** What a node runs. Signed by the fleet with Ed25519 over the RFC 8785 JSON of this object. */
export const Job = Type.Object(
  {
    jobId: Type.String(),
    executionId: Type.String(),
    runId: Type.String(),
    siteId: Type.String(),
    nodeId: Type.String(),
    stepId: Type.String(),
    attempt: Type.Integer({ minimum: 1 }),
    kind: StepKindSchema,
    service: Type.String(),
    version: Type.String(),
    params: StepParams,
    planHash: Sha256Hex,
    issuedAt: Timestamp,
    notBefore: Timestamp,
    notAfter: Timestamp,
    timeoutSec: Type.Integer({ minimum: 1 }),
    keyId: Type.String(),
  },
  { title: "Job", additionalProperties: false },
);
export type Job = Static<typeof Job>;

export const SignedJob = Type.Object(
  {
    job: Job,
    /** base64url (no padding) Ed25519 signature over canonical JSON of `job`. */
    sig: Type.String({ pattern: "^[A-Za-z0-9_-]{86}$" }),
  },
  { title: "SignedJob" },
);
export type SignedJob = Static<typeof SignedJob>;

export const EnrolRequest = Type.Object(
  {
    token: Type.String({ minLength: 16 }),
    name: Type.String({ minLength: 1, maxLength: 64 }),
    /** PEM (SPKI) of the key the node generated for its mTLS client certificate. */
    publicKeyPem: Type.String(),
    capabilities: NodeCapabilities,
    agentVersion: Type.String(),
  },
  { title: "EnrolRequest" },
);
export type EnrolRequest = Static<typeof EnrolRequest>;

export const SigningKey = Type.Object(
  {
    keyId: Type.String(),
    /** base64url of the raw 32-byte Ed25519 public key. */
    publicKey: Type.String(),
  },
  { title: "SigningKey" },
);

export const EnrolResponse = Type.Object(
  {
    nodeId: Type.String(),
    siteId: Type.Union([Type.String(), Type.Null()]),
    region: Type.String(),
    gridZone: Type.String(),
    environments: Type.Array(Type.String()),
    clientCertPem: Type.String(),
    caCertPem: Type.String(),
    fleetSigningKeys: Type.Array(SigningKey, { minItems: 1 }),
    nodeApiUrl: Type.String(),
  },
  { title: "EnrolResponse" },
);
export type EnrolResponse = Static<typeof EnrolResponse>;

export const NODE_EVENT_TYPES = [
  "accepted",
  "rejected",
  "started",
  "log",
  "succeeded",
  "failed",
  "canceled",
] as const;
export type NodeEventType = (typeof NODE_EVENT_TYPES)[number];

/** Events a node sends for one job, numbered from 1. Terminal events carry the result fields. */
export const NodeEvent = Type.Object(
  {
    seq: Type.Integer({ minimum: 1 }),
    type: Type.Union(NODE_EVENT_TYPES.map((t) => Type.Literal(t))),
    at: Timestamp,
    lines: Type.Optional(Type.Array(Type.String())),
    errorCode: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    output: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    sideEffects: Type.Optional(
      Type.Object(
        {
          applied: Type.Union([Type.Literal("yes"), Type.Literal("no"), Type.Literal("unknown")]),
          reversible: Type.Boolean(),
          resources: Type.Array(
            Type.Object(
              { kind: Type.String(), id: Type.String(), change: Type.String() },
              { title: "NodeSideEffectResource" },
            ),
          ),
        },
        { title: "NodeSideEffects" },
      ),
    ),
    cpuMs: Type.Optional(Type.Integer({ minimum: 0 })),
    wallMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { title: "NodeEvent" },
);
export type NodeEvent = Static<typeof NodeEvent>;

export const NodeEventBatch = Type.Object(
  { events: Type.Array(NodeEvent, { minItems: 1, maxItems: 200 }) },
  { title: "NodeEventBatch" },
);
export type NodeEventBatch = Static<typeof NodeEventBatch>;

export const HeartbeatRequest = Type.Object(
  {
    status: Type.Union([Type.Literal("ready"), Type.Literal("busy"), Type.Literal("draining")]),
    load1: Type.Number({ minimum: 0 }),
    running: Type.Integer({ minimum: 0 }),
    agentVersion: Type.String(),
    time: Timestamp,
    services: Type.Array(NodeService),
    capabilities: NodeCapabilities,
  },
  { title: "HeartbeatRequest" },
);
export type HeartbeatRequest = Static<typeof HeartbeatRequest>;

export const HeartbeatResponse = Type.Object(
  {
    drain: Type.Boolean(),
    /** The fleet's clock, so a node can measure its skew (E7.8). */
    serverTime: Timestamp,
    /** Jobs the node should stop: finish or roll back the current step, then report canceled. */
    cancelJobIds: Type.Array(Type.String()),
  },
  { title: "HeartbeatResponse" },
);
export type HeartbeatResponse = Static<typeof HeartbeatResponse>;

/** The node's local allowlist (/etc/nexus/allow.yaml). A job outside it is refused. */
export const NodeAllowList = Type.Object(
  {
    kinds: Type.Array(StepKindSchema),
    services: Type.Array(Type.String()),
    /** Allowed artifact sources: URL prefixes for tarballs, registry/repository prefixes for images. */
    artifactSources: Type.Array(Type.String()),
    managers: Type.Array(Type.String()),
    runtimes: Type.Array(Type.String()),
    maxTimeoutSec: Type.Integer({ minimum: 1 }),
  },
  { title: "NodeAllowList" },
);
export type NodeAllowList = Static<typeof NodeAllowList>;
