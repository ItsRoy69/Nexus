// The seams between the cloud service's spine (A2A, orchestrator, panel) and its modules
// (C4 context, C5 planner, C6 policy, C7 EcoRoute, C10 ledger, C11 Jira writer).
// Every module is created in src/main.ts, as the real part or its STUB_* stand-in.
import type {
  CarbonSnapshot,
  ChainVerification,
  Freeze,
  OutboxAck,
  OutboxItem,
  PageOf,
  PlacementDecision,
  PlacementRequest,
  PlannerResult,
  PolicyResult,
  Receipt,
  ReceiptSummary,
  Request,
  Rollup,
  SiteSettings,
  WorkContext,
} from "@nexus/contracts";

/** What the ledger knows about a service's past, for policy and EcoRoute. */
export interface ServiceHistory {
  service: string;
  environment: string;
  /** The newest version whose deploy succeeded, for rollbacks and `rollback_ready`. */
  lastGoodVersion: string | null;
  /** Failed or rolled-back receipts in the last 7 days (`recent_failures`). */
  recentFailures: { receiptId: string; outcome: string; at: string }[];
  /** Median CPU seconds of the last five successful runs (E6.9); null with no history. */
  medianCpuSeconds: number | null;
}

// ── C4 ──────────────────────────────────────────────────────────────────────────────
export interface ReadContextInput {
  siteId: string;
  issueKey: string;
  /** From the verified Forge token; null in test mode with the fixture reader. */
  apiBaseUrl: string | null;
  /** x-forge-oauth-user: used for this request only, never stored. */
  userToken: string | null;
  settings: SiteSettings;
  triggerText: string | null;
  now: Date;
}
export interface ContextReader {
  readonly engine: "jira" | "fixture";
  readContext(input: ReadContextInput): Promise<WorkContext>;
  /** Freezes read as the app, for revalidating scheduled runs with no user token (E6.7). */
  readFreezes(input: {
    siteId: string;
    apiBaseUrl: string | null;
    systemToken: string | null;
    settings: SiteSettings;
    now: Date;
  }): Promise<{ freezes: Freeze[]; ok: boolean }>;
}

// ── C5 ──────────────────────────────────────────────────────────────────────────────
export interface PlanInput {
  request: Request;
  context: WorkContext | null;
  settings: SiteSettings;
  /** History for the services the request might name, keyed by service name. */
  history: Record<string, ServiceHistory>;
  now: Date;
}
export interface Planner {
  readonly engine: "llm" | "rules";
  plan(input: PlanInput): Promise<PlannerResult>;
}

// ── C6 ──────────────────────────────────────────────────────────────────────────────
export interface PolicyInput {
  request: Request;
  planner: PlannerResult;
  context: WorkContext | null;
  settings: SiteSettings;
  /** Null when placement was not reached (planner not a plan) or not feasible. */
  placement: PlacementDecision | null;
  history: Record<string, ServiceHistory>;
  /** ISO time the rules are evaluated at; pinned in tests. */
  now: string;
}
/** Pure: no I/O, no model. Ordered rules; the first deny ends the check (D2, D20). */
export type EvaluatePolicy = (input: PolicyInput) => PolicyResult;

// ── C7 ──────────────────────────────────────────────────────────────────────────────
/** Pure and deterministic: the same request and snapshot always give the same decision. */
export type DecidePlacement = (
  request: PlacementRequest,
  snapshot: CarbonSnapshot | null,
) => PlacementDecision;
export interface CarbonSource {
  readonly name: string;
  snapshot(zones: string[], now: Date): Promise<CarbonSnapshot | null>;
}

// ── C10 ─────────────────────────────────────────────────────────────────────────────
/** Everything the ledger needs; it adds the IDs, chain, hash and signature. */
export type ReceiptDraft = Omit<
  Receipt,
  "receiptId" | "auditId" | "chainIndex" | "prevHash" | "hash" | "signature" | "createdAt"
>;
export interface DeploymentFilter {
  projectKey?: string;
  service?: string;
  environment?: string;
  outcome?: string;
  from?: string;
  to?: string;
}
export interface Ledger {
  /**
   * Serialised per site so the chain never forks (E8.1). Idempotent per taskId. `meta` is kept
   * beside the receipt for the release roll-up; it isn't hashed or signed.
   */
  saveReceipt(
    draft: ReceiptDraft,
    now?: Date,
    meta?: { fixVersions?: string[]; savedGCO2e?: number | null },
  ): Promise<Receipt>;
  getReceipt(siteId: string, receiptId: string): Promise<Receipt | null>;
  receiptsForTask(siteId: string, taskId: string): Promise<Receipt[]>;
  receiptsForIssue(siteId: string, issueKey: string): Promise<ReceiptSummary[]>;
  listDeployments(
    siteId: string,
    filter: DeploymentFilter,
    page: { limit: number; cursor: string | null },
  ): Promise<PageOf<ReceiptSummary>>;
  feed(siteId: string, page: { limit: number; cursor: string | null }): Promise<PageOf<Receipt>>;
  rollup(siteId: string, projectKey: string, fixVersion: string | null): Promise<Rollup>;
  verifyChain(siteId: string): Promise<ChainVerification>;
  history(siteId: string, service: string, environment: string, now: Date): Promise<ServiceHistory>;
  deleteSite(siteId: string): Promise<void>;
}

// ── C11 ─────────────────────────────────────────────────────────────────────────────
export interface EnqueueCommentInput {
  siteId: string;
  issueKey: string;
  issueId: string | null;
  kind: OutboxItem["kind"];
  /** Atlassian Document Format. */
  body: Record<string, unknown>;
  /** A repeat with the same key is ignored: each comment posts once (D5). */
  dedupeKey: string;
}
export interface JiraWriter {
  readonly mode: "jira" | "local-sink";
  enqueueComment(input: EnqueueCommentInput): Promise<{ outboxId: string; duplicate: boolean }>;
  /** Posts waiting comments as the app; call whenever a request brings a system token. */
  drainOutbox(input: {
    siteId: string;
    apiBaseUrl: string | null;
    systemToken: string | null;
    limit?: number;
    now?: Date;
  }): Promise<{ posted: number; failed: number; deferred: number }>;
  pending(siteId: string, limit: number): Promise<OutboxItem[]>;
  ack(siteId: string, ack: OutboxAck): Promise<void>;
  /** Local sink only (test mode): what would have been posted, for the harness. */
  localComments(
    siteId: string,
    issueKey: string,
  ): Promise<
    { dedupeKey: string; kind: string; body: Record<string, unknown>; postedAt: string }[]
  >;
  deleteSite(siteId: string): Promise<void>;
}
