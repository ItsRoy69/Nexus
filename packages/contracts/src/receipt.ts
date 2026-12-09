// C10 ledger: hash-chained, signed receipts (D10, D21). One per finished request, rejected included.
import { type Static, Type } from "@sinclair/typebox";
import { AccountType, Action, Invocation } from "./actions.js";
import { AccountId, Money, Reason, Sha256Hex, SourceRef, Timestamp } from "./common.js";
import { StepKindSchema, StepPhase, StepStatus } from "./fleet.js";
import { CarbonProvenance, PlacementMode } from "./placement.js";
import { Verdict } from "./policy.js";
import { Risk } from "./settings.js";

export const Outcome = Type.Union(
  [
    Type.Literal("succeeded"),
    Type.Literal("failed"),
    Type.Literal("rolled_back"),
    Type.Literal("rejected"),
    Type.Literal("canceled"),
    Type.Literal("expired"),
    Type.Literal("noop"),
  ],
  { title: "Outcome" },
);
export type Outcome = Static<typeof Outcome>;

export const ReceiptStep = Type.Object(
  {
    stepId: Type.String(),
    kind: StepKindSchema,
    phase: StepPhase,
    nodeId: Type.String(),
    label: Type.String(),
    status: StepStatus,
    attempts: Type.Integer(),
    errorCode: Type.Union([Type.String(), Type.Null()]),
  },
  { title: "ReceiptStep" },
);

export const Receipt = Type.Object(
  {
    receiptId: Type.String(),
    /** Short readable ID, like NX-7F3K-2Q. */
    auditId: Type.String({ pattern: "^NX-[0-9A-Z]{4}-[0-9A-Z]{2}$" }),
    siteId: Type.String(),
    taskId: Type.String(),
    issueKey: Type.Union([Type.String(), Type.Null()]),
    issueId: Type.Union([Type.String(), Type.Null()]),
    projectKey: Type.Union([Type.String(), Type.Null()]),
    outcome: Outcome,
    /** False when NEXUS could not confirm what happened, e.g. traffic state unknown (E7.3). */
    outcomeCertain: Type.Boolean(),
    reason: Type.String(),
    requester: Type.Object(
      { accountId: AccountId, accountType: AccountType },
      { title: "ReceiptRequester" },
    ),
    invocation: Invocation,
    plan: Type.Union([
      Type.Object(
        {
          planId: Type.String(),
          planHash: Sha256Hex,
          actions: Type.Array(Action),
          summary: Type.String(),
        },
        { title: "ReceiptPlan" },
      ),
      Type.Null(),
    ]),
    policy: Type.Union([
      Type.Object(
        { verdict: Verdict, rule: Type.String(), risk: Risk, reasons: Type.Array(Reason) },
        { title: "ReceiptPolicy" },
      ),
      Type.Null(),
    ]),
    approvals: Type.Array(
      Type.Object(
        {
          by: Type.String(),
          decision: Type.String(),
          via: Type.String(),
          at: Timestamp,
          note: Type.Union([Type.String(), Type.Null()]),
        },
        { title: "ReceiptApproval" },
      ),
    ),
    placement: Type.Union([
      Type.Object(
        {
          mode: PlacementMode,
          region: Type.String(),
          nodeIds: Type.Array(Type.String()),
          notBefore: Timestamp,
          reasons: Type.Array(Reason),
          carbon: CarbonProvenance,
        },
        { title: "ReceiptPlacement" },
      ),
      Type.Null(),
    ]),
    run: Type.Union([
      Type.Object(
        {
          runId: Type.String(),
          steps: Type.Array(ReceiptStep),
          startedAt: Type.Union([Timestamp, Type.Null()]),
          finishedAt: Type.Union([Timestamp, Type.Null()]),
        },
        { title: "ReceiptRun" },
      ),
      Type.Null(),
    ]),
    estimates: Type.Union([
      Type.Object(
        {
          energy_kWh: Type.Number(),
          est_gCO2e: Type.Union([Type.Number(), Type.Null()]),
          cost: Money,
          wallSec: Type.Number(),
        },
        { title: "ReceiptEstimates" },
      ),
      Type.Null(),
    ]),
    actuals: Type.Union([
      Type.Object(
        {
          cpuSec: Type.Number(),
          wallSec: Type.Number(),
          energy_kWh: Type.Number(),
          gCO2e: Type.Union([Type.Number(), Type.Null()]),
        },
        { title: "ReceiptActuals" },
      ),
      Type.Null(),
    ]),
    sources: Type.Array(SourceRef),
    /** Which engines produced this: labels local implementations honestly (D23). */
    engines: Type.Object(
      { planner: Type.String(), context: Type.String(), carbon: Type.String() },
      { title: "ReceiptEngines" },
    ),
    /** Sample history from the demo pack: labelled, kept out of the chain and totals. */
    sample: Type.Boolean(),
    createdAt: Timestamp,
    chainIndex: Type.Integer({ minimum: 0 }),
    prevHash: Type.Union([Sha256Hex, Type.Null()]),
    /** sha256 of the RFC 8785 JSON of the receipt without `hash` and `signature`. */
    hash: Sha256Hex,
    signature: Type.Union([
      Type.Object(
        { alg: Type.Literal("Ed25519"), keyId: Type.String(), sig: Type.String() },
        { title: "ReceiptSignature" },
      ),
      Type.Null(),
    ]),
  },
  { title: "Receipt" },
);
export type Receipt = Static<typeof Receipt>;

export const ReceiptSummary = Type.Object(
  {
    receiptId: Type.String(),
    auditId: Type.String(),
    taskId: Type.String(),
    issueKey: Type.Union([Type.String(), Type.Null()]),
    projectKey: Type.Union([Type.String(), Type.Null()]),
    action: Type.Union([Type.String(), Type.Null()]),
    service: Type.Union([Type.String(), Type.Null()]),
    environment: Type.Union([Type.String(), Type.Null()]),
    version: Type.Union([Type.String(), Type.Null()]),
    outcome: Outcome,
    approvedBy: Type.Union([Type.String(), Type.Null()]),
    region: Type.Union([Type.String(), Type.Null()]),
    gCO2e: Type.Union([Type.Number(), Type.Null()]),
    createdAt: Timestamp,
    sample: Type.Boolean(),
  },
  { title: "ReceiptSummary" },
);
export type ReceiptSummary = Static<typeof ReceiptSummary>;

export const Rollup = Type.Object(
  {
    projectKey: Type.String(),
    fixVersion: Type.Union([Type.String(), Type.Null()]),
    totals: Type.Object(
      {
        requests: Type.Integer(),
        succeeded: Type.Integer(),
        failed: Type.Integer(),
        rolledBack: Type.Integer(),
        rejected: Type.Integer(),
        canceled: Type.Integer(),
        gCO2e: Type.Number(),
        savedGCO2e: Type.Number(),
      },
      { title: "RollupTotals" },
    ),
    services: Type.Array(
      Type.Object(
        {
          service: Type.String(),
          environment: Type.String(),
          version: Type.String(),
          outcome: Outcome,
          at: Timestamp,
        },
        { title: "RollupService" },
      ),
    ),
  },
  { title: "Rollup" },
);
export type Rollup = Static<typeof Rollup>;

export const ChainVerification = Type.Object(
  {
    siteId: Type.String(),
    ok: Type.Boolean(),
    count: Type.Integer(),
    firstBadIndex: Type.Union([Type.Integer(), Type.Null()]),
    detail: Type.String(),
    verifiedAt: Timestamp,
  },
  { title: "ChainVerification" },
);
export type ChainVerification = Static<typeof ChainVerification>;
