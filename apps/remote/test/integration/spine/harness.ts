// The spine's integration harness: the real orchestrator on Postgres, the labelled stub fleet, and
// small in-memory fakes for the modules owned by other parts (context, planner, policy, EcoRoute,
// ledger, Jira writer). The fakes follow the ports in src/ports.ts and validate what they return
// against the contracts, so a flow that reaches a receipt has produced a valid one.
import {
  type Action,
  actionTarget,
  auditIdFromHash,
  type CatalogEntry,
  check,
  errors,
  newId,
  type OutboxItem,
  type PlacementDecision,
  type PlacementRequest,
  type PlannerResult,
  type PolicyResult,
  Receipt,
  type ReceiptSummary,
  type SiteSettings,
  type WorkContext,
} from "@nexus/contracts";
import { receiptHash } from "@nexus/contracts/crypto";
import { DEMO_FAILURES, type FailureRule, FakeFleet } from "../../../src/fleet-client/fake.js";
import { TaskEvents } from "../../../src/orchestrator/events.js";
import { TokenLeases } from "../../../src/orchestrator/leases.js";
import { OrchestratorService } from "../../../src/orchestrator/service.js";
import { defaultSettings } from "../../../src/orchestrator/settings.js";
import { silentLogger, type TaskRow } from "../../../src/orchestrator/types.js";
import type {
  ContextReader,
  EnqueueCommentInput,
  EvaluatePolicy,
  JiraWriter,
  Ledger,
  Planner,
  ReceiptDraft,
  ServiceHistory,
} from "../../../src/ports.js";
import type { TestDb } from "../../helpers/db.js";

export const SITE = "site-int-1";
export const OTHER_SITE = "site-int-2";
export const REQUESTER = { accountId: "acc-requester", accountType: "atlassian" as const };
export const APPROVER = { accountId: "acc-approver", accountType: "atlassian" as const };
export const STRANGER = { accountId: "acc-stranger", accountType: "atlassian" as const };

const artifact = (v: string) => ({
  type: "tarball" as const,
  ref: `http://artifacts.test/checkout-${v}.tgz`,
  sha256: "b".repeat(64),
});

export const CHECKOUT: CatalogEntry = {
  name: "checkout",
  kind: "service",
  runtime: { type: "node", manager: "supervised" },
  port: 8080,
  healthPath: "/healthz",
  environments: ["staging", "production"],
  tier: "critical",
  dependencies: [],
  configurationItems: [],
  versions: ["2.2", "2.3", "2.4"].map((version) => ({ version, artifact: artifact(version) })),
};

export function testSettings(over: Partial<SiteSettings> = {}): SiteSettings {
  const s = defaultSettings();
  return {
    ...s,
    environments: s.environments.map((e) =>
      e.production ? { ...e, approvers: [APPROVER.accountId] } : e,
    ),
    regions: [
      { name: "eu-1", gridZone: "DE", residencyLabels: [] },
      { name: "in-1", gridZone: "IN-SO", residencyLabels: [] },
    ],
    services: [CHECKOUT],
    planTtlSec: 3600,
    handoffAfterSec: 2700,
    ...over,
  };
}

// ── C4: context, from a fixed work item ────────────────────────────────────────────────

export function workContext(
  siteId: string,
  issueKey: string,
  triggerText: string | null,
  now: Date,
): WorkContext {
  const ctx: WorkContext = {
    contextId: newId("ctx"),
    siteId,
    issue: {
      key: issueKey,
      id: "10001",
      projectKey: issueKey.split("-")[0] as string,
      summary: "Release work item",
      descriptionText: "Please ship it.",
      descriptionTruncated: false,
      issueType: "Task",
      status: "To Do",
      statusCategory: "new",
      priority: null,
      labels: [],
      components: [],
      fixVersions: [],
      dueDate: null,
      updatedAt: now.toISOString(),
      url: `https://example.atlassian.net/browse/${issueKey}`,
      reporterAccountId: REQUESTER.accountId,
      componentLeads: [],
    },
    triggerText,
    links: [],
    freezes: [],
    freezeErrors: [],
    runbooks: [],
    residency: { allowedRegions: null, matchedLabels: [] },
    goals: [],
    sources: [
      { kind: "issue", title: issueKey, url: `https://example.atlassian.net/browse/${issueKey}` },
    ],
    inaccessible: [],
    unread: [],
    budget: { calls: 1, elapsedMs: 1, exhausted: false },
    readAt: now.toISOString(),
    origin: "fixture",
  };
  return ctx;
}

export interface Knobs {
  /** Policy: "auto" allows staging without approval; "deny" refuses everything. */
  policy: "normal" | "auto" | "deny";
  /** Policy at revalidation only (after an approval). */
  denyOnRecheck: boolean;
  freezesReadable: boolean;
  /** Seconds from now that placement chooses to start (0: now). */
  startInSec: number;
  plannerCalls: number;
}

function fakeContext(knobs: Knobs): ContextReader {
  return {
    engine: "fixture",
    async readContext(input) {
      return workContext(input.siteId, input.issueKey, input.triggerText, input.now);
    },
    async readFreezes() {
      return { freezes: [], ok: knobs.freezesReadable };
    },
  };
}

// ── C5: a regex planner standing in for the rule-based one ─────────────────────────────

const META = { engine: "rules" as const, attempts: 0 };

function fakePlanner(knobs: Knobs): Planner {
  return {
    engine: "rules",
    async plan({ request }): Promise<PlannerResult> {
      knobs.plannerCalls += 1;
      const t = request.text;
      const deploy = /deploy (\w[\w-]*) ([0-9][0-9.]*) to (staging|production)/i.exec(t);
      if (deploy) {
        const action: Action = {
          type: "deploy",
          service: (deploy[1] as string).toLowerCase(),
          version: deploy[2] as string,
          environment: (deploy[3] as string).toLowerCase(),
          strategy: "canary",
        };
        return {
          kind: "plan",
          actions: [action],
          summary: `Deploy ${action.service} ${action.version} to ${action.environment}.`,
          reasons: [{ text: "The work item asks for this deploy." }],
          aliases: [],
          meta: META,
        };
      }
      if (/drop the database/i.test(t)) {
        return {
          kind: "unsupported",
          reason: "NEXUS only deploys, runs suites and rolls back.",
          meta: META,
        };
      }
      return {
        kind: "clarify",
        question: "Which service and version should I deploy?",
        missing: ["service"],
        options: ["checkout"],
        meta: META,
      };
    },
  };
}

// ── C6: a small policy with the same shape as the real one ─────────────────────────────

function fakeEvaluate(knobs: Knobs): EvaluatePolicy {
  return (input) => {
    const plan = input.planner.kind === "plan" ? input.planner : null;
    const action = plan?.actions[0] ?? null;
    const env = input.settings.environments.find((e) => e.name === action?.environment);
    const base: Omit<
      PolicyResult,
      "verdict" | "rule" | "approvers" | "selfApprovable" | "reasons"
    > = {
      minApprovals: 1,
      risk: env?.production ? "high" : "low",
      riskFactors: [],
      blastRadius: {
        nodes: input.placement?.chosen?.nodeIds.length ?? 0,
        services: action ? [actionTarget(action)] : [],
        dependents: [],
        configurationItems: [],
      },
      rules: [],
      policyVersion: "fake-1",
    };
    if (!action || knobs.policy === "deny") {
      return {
        ...base,
        verdict: "deny",
        rule: "fake-deny",
        approvers: [],
        selfApprovable: false,
        reasons: [
          {
            text: action
              ? "A change freeze covers this service now."
              : "Only typed actions can run.",
          },
        ],
      };
    }
    if (knobs.policy === "auto" && !env?.production) {
      return {
        ...base,
        verdict: "allow",
        rule: "fake-auto",
        approvers: [],
        selfApprovable: false,
        reasons: [{ text: "Staging changes are auto-approved." }],
      };
    }
    if (env?.production) {
      return {
        ...base,
        verdict: "needs_approval",
        rule: "production-named-approver",
        approvers: env.approvers,
        selfApprovable: false,
        reasons: [{ text: "Production needs a named approver who is not the requester." }],
      };
    }
    return {
      ...base,
      verdict: "needs_approval",
      rule: "staging-requester",
      approvers: [],
      selfApprovable: true,
      reasons: [{ text: "Staging: the requester may approve." }],
    };
  };
}

// ── C7: placement on the eu-1 sandbox nodes ────────────────────────────────────────────

function fakeBuildPlacementRequest(input: {
  siteId: string;
  actions: Action[];
  nodes: PlacementRequest["nodes"];
  now: Date;
}): PlacementRequest {
  const action = input.actions[0] as Action;
  return {
    siteId: input.siteId,
    jobs: [
      {
        actionIndex: 0,
        kind: action.type,
        service: actionTarget(action),
        environment: action.environment,
        estCpuSeconds: 30,
      },
    ],
    constraints: {
      deadline: null,
      urgent: false,
      urgencyReason: null,
      flexible: true,
      allowedRegions: null,
      carbonWeight: 0.5,
      mode: "balanced",
    },
    nodes: input.nodes.filter((n) => n.environments.includes(action.environment)),
    now: input.now.toISOString(),
    excludeWindows: [],
    maxCarbonAgeSec: 3600,
  };
}

function fakeDecide(knobs: Knobs) {
  return (request: PlacementRequest): PlacementDecision => {
    const nodes = request.nodes.filter((n) => n.region === "eu-1" && n.status === "online");
    const carbon = {
      source: "fake",
      fetchedAt: null,
      replay: true,
      stale: false,
      available: false,
      horizonEnd: null,
    };
    const cost = { amount: 0.01, currency: "USD" as const };
    if (nodes.length === 0) {
      return {
        feasible: false,
        mode: "now_fastest",
        chosen: null,
        ranked: [],
        reasons: [{ text: "No online node can run this." }],
        estimates: null,
        savingsVsNow: null,
        carbon,
        engine: "stub",
      };
    }
    const start = new Date(Date.parse(request.now) + knobs.startInSec * 1000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z");
    const chosen = { region: "eu-1", nodeIds: nodes.map((n) => n.nodeId).sort(), notBefore: start };
    return {
      feasible: true,
      mode: knobs.startInSec > 0 ? "scheduled_greenest" : "now_fastest",
      chosen,
      ranked: [
        {
          region: "eu-1",
          nodeIds: chosen.nodeIds,
          start,
          finishAt: new Date(Date.parse(start) + 60_000).toISOString(),
          intensity_gPerKWh: 300,
          est_gCO2e: 0.3,
          cost,
          score: 1,
          excluded: null,
        },
      ],
      reasons: [{ text: "eu-1 has online nodes for this environment." }],
      estimates: { wallSec: 60, cpuSec: 30, energy_kWh: 0.001, est_gCO2e: 0.3, cost },
      savingsVsNow: null,
      carbon,
      engine: "stub",
    };
  };
}

// ── C10: an in-memory ledger that validates every receipt ──────────────────────────────

export class MemoryLedger implements Ledger {
  readonly receipts: Receipt[] = [];

  async saveReceipt(draft: ReceiptDraft, now: Date = new Date()): Promise<Receipt> {
    const existing = this.receipts.find(
      (r) => r.siteId === draft.siteId && r.taskId === draft.taskId,
    );
    if (existing) return existing;
    const chain = this.receipts.filter((r) => r.siteId === draft.siteId && !r.sample);
    const base = {
      ...draft,
      receiptId: newId("rcp"),
      auditId: "NX-0000-00",
      createdAt: now.toISOString(),
      chainIndex: chain.length,
      prevHash: chain.at(-1)?.hash ?? null,
      hash: "",
      signature: null,
    };
    const auditId = auditIdFromHash(receiptHash(base));
    const withId = { ...base, auditId };
    const receipt = { ...withId, hash: receiptHash(withId) } as Receipt;
    if (!check(Receipt, receipt)) {
      throw new Error(`invalid receipt: ${JSON.stringify(errors(Receipt, receipt).slice(0, 3))}`);
    }
    this.receipts.push(receipt);
    return receipt;
  }
  async getReceipt(siteId: string, receiptId: string) {
    return this.receipts.find((r) => r.siteId === siteId && r.receiptId === receiptId) ?? null;
  }
  async receiptsForTask(siteId: string, taskId: string) {
    return this.receipts.filter((r) => r.siteId === siteId && r.taskId === taskId);
  }
  async receiptsForIssue(siteId: string, issueKey: string): Promise<ReceiptSummary[]> {
    return this.receipts
      .filter((r) => r.siteId === siteId && r.issueKey === issueKey)
      .map((r) => {
        const a = r.plan?.actions[0] ?? null;
        return {
          receiptId: r.receiptId,
          auditId: r.auditId,
          taskId: r.taskId,
          issueKey: r.issueKey,
          projectKey: r.projectKey,
          action: a?.type ?? null,
          service: a ? actionTarget(a) : null,
          environment: a?.environment ?? null,
          version: a ? (a.type === "rollback" ? (a.toVersion ?? null) : a.version) : null,
          outcome: r.outcome,
          approvedBy: r.approvals.find((x) => x.decision === "approved")?.by ?? null,
          region: r.placement?.region ?? null,
          gCO2e: r.actuals?.gCO2e ?? null,
          createdAt: r.createdAt,
          sample: r.sample,
        };
      });
  }
  async listDeployments() {
    return { items: [], nextCursor: null };
  }
  async feed() {
    return { items: [], nextCursor: null };
  }
  async rollup(_siteId: string, projectKey: string, fixVersion: string | null) {
    return {
      projectKey,
      fixVersion,
      totals: {
        requests: 0,
        succeeded: 0,
        failed: 0,
        rolledBack: 0,
        rejected: 0,
        canceled: 0,
        gCO2e: 0,
        savedGCO2e: 0,
      },
      services: [],
      receipts: [],
    } as unknown as Awaited<ReturnType<Ledger["rollup"]>>;
  }
  async verifyChain(siteId: string) {
    return {
      siteId,
      ok: true,
      count: 0,
      firstBadIndex: null,
      detail: "fake",
      verifiedAt: new Date().toISOString(),
    };
  }
  async history(_siteId: string, service: string, environment: string): Promise<ServiceHistory> {
    return {
      service,
      environment,
      lastGoodVersion: null,
      recentFailures: [],
      medianCpuSeconds: null,
    };
  }
  async deleteSite(siteId: string) {
    for (let i = this.receipts.length - 1; i >= 0; i--)
      if (this.receipts[i]?.siteId === siteId) this.receipts.splice(i, 1);
  }
}

// ── C11: a local sink for Jira comments ────────────────────────────────────────────────

interface SinkItem extends EnqueueCommentInput {
  outboxId: string;
  postedAt: string | null;
  createdAt: string;
}

export class MemoryJira implements JiraWriter {
  readonly mode = "local-sink" as const;
  readonly items: SinkItem[] = [];

  async enqueueComment(input: EnqueueCommentInput) {
    const seen = this.items.find(
      (i) => i.siteId === input.siteId && i.dedupeKey === input.dedupeKey,
    );
    if (seen) return { outboxId: seen.outboxId, duplicate: true };
    const item = {
      ...input,
      outboxId: newId("obx"),
      postedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.items.push(item);
    return { outboxId: item.outboxId, duplicate: false };
  }
  async drainOutbox(input: { siteId: string; now?: Date }) {
    let posted = 0;
    for (const i of this.items) {
      if (i.siteId === input.siteId && !i.postedAt) {
        i.postedAt = (input.now ?? new Date()).toISOString();
        posted++;
      }
    }
    return { posted, failed: 0, deferred: 0 };
  }
  async pending(siteId: string, limit: number): Promise<OutboxItem[]> {
    return this.items
      .filter((i) => i.siteId === siteId && !i.postedAt)
      .slice(0, limit)
      .map((i) => ({
        outboxId: i.outboxId,
        issueKey: i.issueKey,
        issueId: i.issueId,
        kind: i.kind,
        body: i.body,
        dedupeKey: i.dedupeKey,
        attempts: 0,
        createdAt: i.createdAt,
      }));
  }
  async ack() {}
  async localComments(siteId: string, issueKey: string) {
    return this.items
      .filter((i) => i.siteId === siteId && i.issueKey === issueKey && i.postedAt)
      .map((i) => ({
        dedupeKey: i.dedupeKey,
        kind: i.kind,
        body: i.body,
        postedAt: i.postedAt as string,
      }));
  }
  async deleteSite(siteId: string) {
    for (let i = this.items.length - 1; i >= 0; i--)
      if (this.items[i]?.siteId === siteId) this.items.splice(i, 1);
  }
}

const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

// ── the harness ────────────────────────────────────────────────────────────────────────

export interface Harness {
  db: TestDb;
  service: OrchestratorService;
  fleet: FakeFleet;
  ledger: MemoryLedger;
  jira: MemoryJira;
  events: TaskEvents;
  leases: TokenLeases;
  knobs: Knobs;
  /** Moves the shared clock forward. */
  advance(sec: number): void;
  now(): Date;
  /** Waits until the task matches, with background workers running. */
  until(
    taskId: string,
    pred: (t: TaskRow) => boolean,
    ms?: number,
    siteId?: string,
  ): Promise<TaskRow>;
  /** Waits until a comment of this kind is in the local sink (queued after the state commit). */
  comment(issueKey: string, kind: string, ms?: number): Promise<void>;
  close(): Promise<void>;
}

export function createHarness(
  db: TestDb,
  opts: {
    failures?: FailureRule[];
    stepDelayMs?: number;
    workers?: boolean;
    knobs?: Partial<Knobs>;
  } = {},
): Harness {
  let offsetMs = 0;
  const clock = () => new Date(Date.now() + offsetMs);
  const knobs: Knobs = {
    policy: "normal",
    denyOnRecheck: false,
    freezesReadable: true,
    startInSec: 0,
    plannerCalls: 0,
    ...opts.knobs,
  };
  const events = new TaskEvents();
  const leases = new TokenLeases();
  const ledger = new MemoryLedger();
  const jira = new MemoryJira();
  let service: OrchestratorService | null = null;
  const fleet = new FakeFleet({
    emit: (e) => service?.ingestRunEvent(e).catch(() => undefined),
    clock,
    stepDelayMs: opts.stepDelayMs ?? 2,
    failures: opts.failures ?? DEMO_FAILURES,
  });
  // The first evaluation of a task is planning; any later one is revalidation (denyOnRecheck).
  const evaluate = fakeEvaluate(knobs);
  const planned = new Set<string>();
  service = new OrchestratorService({
    db,
    fleet,
    context: fakeContext(knobs),
    planner: fakePlanner(knobs),
    evaluate: (input) => {
      const result = evaluate(input);
      if (knobs.denyOnRecheck && planned.has(input.request.taskId)) {
        return {
          ...result,
          verdict: "deny",
          rule: "fake-freeze",
          approvers: [],
          selfApprovable: false,
          reasons: [{ text: "A change freeze covers this service now." }],
        };
      }
      planned.add(input.request.taskId);
      return result;
    },
    decide: fakeDecide(knobs),
    buildPlacementRequest: fakeBuildPlacementRequest,
    carbon: { name: "fake-carbon", snapshot: async () => null },
    ledger,
    jira,
    renderReceiptAdf: (r) => adf(`NEXUS receipt ${r.auditId}: ${r.outcome}.`),
    renderApprovalRequestAdf: (i) => adf(`Approval needed for plan ${i.planHash.slice(0, 8)}.`),
    leases,
    events,
    clock,
    log: silentLogger,
    callbackUrl: "http://cloud.test/internal/v1/run-events",
    workers: { concurrency: 4, pollMs: 15 },
    workerId: `w-${newId("evt").slice(-6)}`,
  });
  const svc = service;
  if (opts.workers !== false) svc.startWorkers();

  return {
    db,
    service: svc,
    fleet,
    ledger,
    jira,
    events,
    leases,
    knobs,
    advance(sec) {
      offsetMs += sec * 1000;
      svc.pool.nudge();
    },
    now: clock,
    async until(taskId, pred, ms = 10_000, siteId = SITE) {
      const row = await svc.waitFor(siteId, taskId, pred, ms);
      if (!row || !pred(row)) {
        throw new Error(
          `task ${taskId} did not reach the expected state; it is ${row?.state ?? "missing"}: ${row?.statusLine ?? ""}`,
        );
      }
      return row;
    },
    async comment(issueKey, kind, ms = 5_000) {
      const end = Date.now() + ms;
      while (!jira.items.some((i) => i.issueKey === issueKey && i.kind === kind && i.postedAt)) {
        if (Date.now() > end) throw new Error(`no ${kind} comment on ${issueKey}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    async close() {
      fleet.shutdown();
      await svc.stopWorkers();
    },
  };
}
