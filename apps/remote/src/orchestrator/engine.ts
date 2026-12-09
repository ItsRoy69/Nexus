// The orchestrator's engine (D16, D20–D22, D26). A task moves only through work items: each step
// reads Postgres, does its slow I/O (Jira, the planner, the fleet) outside a transaction, commits
// its change with a compare-and-set on the state it read, and only then tells listeners (commit
// before emit). Every step is safe to repeat: a crash or a retry picks up from the stored state.
import {
  type Action,
  actionTarget,
  type CarbonSnapshot,
  type CatalogEntry,
  canTransition,
  check,
  DEFAULT_HEALTH_CHECK,
  type HealthCheck,
  isNexusError,
  isTerminal,
  type NexusError,
  type NodeInfo,
  newId,
  type PlacementDecision,
  type PlacementRequest,
  type Plan,
  PlannerResult,
  type Reason,
  type Receipt,
  type Run,
  type ServiceSpec,
  type SiteSettings,
  type StatusLine,
  type Step,
  type TaskState,
  WorkContext,
} from "@nexus/contracts";
import { planHash } from "@nexus/contracts/crypto";
import type { Db, Queryable } from "../db/types.js";
import type { FleetClient } from "../fleet-client/types.js";
import type {
  CarbonSource,
  ContextReader,
  EvaluatePolicy,
  JiraWriter,
  Ledger,
  Planner,
  ServiceHistory,
} from "../ports.js";
import type { TaskEvents } from "./events.js";
import type { TokenLeases } from "./leases.js";
import { cleanupStepIds, decideNext, type RunCommand } from "./next-action.js";
import { buildReceiptDraft } from "./receipts.js";
import { foldRunEvents } from "./run-events.js";
import { readSettings } from "./settings.js";
import {
  addStatusLine,
  approvalsForTask,
  getContext,
  getPlan,
  getRun,
  getTask,
  insertApproval,
  insertPlan,
  insertRun,
  markRunEventsProcessed,
  type PatchOptions,
  patchRun,
  patchTask,
  pendingRunEvents,
  saveContext,
  saveStep,
  setPlanStatus,
  stepRows,
  type TaskPatch,
} from "./store.js";
import type {
  ClarifyState,
  Clock,
  Logger,
  PendingTerminal,
  PlanExtras,
  PlanRow,
  RunRow,
  RunStepRow,
  TaskRow,
} from "./types.js";
import { describeAction, doneSentence, shortHash, siteTime } from "./words.js";
import { buryWork, completeWork, enqueue, retryWork, type WorkItem } from "./work-queue.js";

export interface PlacementBuildInput {
  siteId: string;
  actions: Action[];
  context: WorkContext | null;
  settings: SiteSettings;
  nodes: NodeInfo[];
  history: Record<string, ServiceHistory>;
  now: Date;
}

export interface EngineDeps {
  db: Db;
  fleet: FleetClient;
  context: ContextReader;
  planner: Planner;
  evaluate: EvaluatePolicy;
  decide: (
    request: PlacementRequest,
    snapshot: CarbonSnapshot | null,
    opts?: { timeZone?: string },
  ) => PlacementDecision;
  buildPlacementRequest: (input: PlacementBuildInput) => PlacementRequest;
  carbon: CarbonSource;
  ledger: Ledger;
  jira: JiraWriter;
  /** `timeZone` is the site's IANA zone for the times the comment shows. */
  renderReceiptAdf: (receipt: Receipt, opts?: { timeZone?: string }) => Record<string, unknown>;
  renderApprovalRequestAdf: (input: {
    summary: string;
    planHash: string;
    approvers: string[];
    expiresAt: string;
    timeZone?: string;
  }) => Record<string, unknown>;
  leases: TokenLeases;
  events: TaskEvents;
  clock: Clock;
  log: Logger;
  callbackUrl: string;
  /** How long a task waits in `reading` for a request that brings the user's token. */
  tokenWaitSec?: number;
}

type Next = TaskRow | null;

/** The planner sees the history of at most this many catalog services (one query each). */
const MAX_HISTORY_SERVICES = 25;

/** States in which a cancel ends the task at once: nothing is running yet. */
const CANCEL_NOW: readonly TaskState[] = [
  "received",
  "reading",
  "planning",
  "clarifying",
  "awaiting_card",
  "awaiting_panel",
  "handed_off",
];
const GIVE_UP_SENTENCES: Partial<Record<TaskState, string>> = {
  received: "NEXUS couldn't start on this request, so it stopped. Nothing ran.",
  reading: "NEXUS couldn't read the work item, so it stopped. Nothing ran.",
  planning: "NEXUS couldn't finish planning, so it stopped. Nothing ran.",
  approved: "NEXUS couldn't start the run, so it stopped. Nothing ran.",
};
const WAITING_FOR_DECISION: readonly TaskState[] = [
  "awaiting_card",
  "awaiting_panel",
  "handed_off",
];

const ending = (
  state: PendingTerminal["state"],
  outcome: PendingTerminal["outcome"],
  sentence: string,
  outcomeCertain = true,
): PendingTerminal => ({ state, outcome, reason: sentence, outcomeCertain, statusLine: sentence });

export const failedEnd = (s: string, certain = true) => ending("failed", "failed", s, certain);
export const rejectedEnd = (s: string) => ending("rejected", "rejected", s);
export const expiredEnd = (s: string) => ending("expired", "expired", s);
export const canceledEnd = (s: string) => ending("canceled", "canceled", s);

export function plannerLabel(r: PlannerResult | null, fallback: "llm" | "rules"): string {
  const engine = r?.meta.engine ?? fallback;
  return engine === "llm" ? `llm:${r?.meta.model ?? "unknown"}` : "rule-planner";
}

export function carbonLabel(placement: PlacementDecision | null, fallback: string): string {
  if (!placement) return fallback;
  const c = placement.carbon;
  const base = c.replay ? `replay:${c.source}` : c.source;
  return placement.engine === "stub" ? `${base} (ecoroute stub)` : base;
}

/**
 * What the fleet needs to run a catalog entry, with the version each chosen node runs now in
 * `environment`. A node's inventory doesn't say which environment an instance serves (D28), so a
 * version counts as current only on a node that serves that one environment. On a node shared by
 * several environments it is unknown (null): NEXUS never calls a change "already done" from
 * another environment's instance, and the fleet expands the full rollout instead.
 */
export function serviceSpec(
  entry: CatalogEntry,
  nodes: NodeInfo[],
  siteId: string,
  environment: string | null,
): ServiceSpec {
  return {
    name: entry.name,
    kind: entry.kind,
    runtime: entry.runtime,
    port: entry.port ?? null,
    artifacts: entry.versions.map((v) => ({ version: v.version, artifact: v.artifact })),
    current: nodes.map((n) => ({
      nodeId: n.nodeId,
      version:
        environment !== null && n.environments.length === 1 && n.environments[0] === environment
          ? (n.services.find(
              (s) =>
                s.service === entry.name && s.active && (s.siteId === siteId || s.siteId === null),
            )?.version ?? null)
          : null,
    })),
  };
}

export function healthChecksFor(entry: CatalogEntry, context: WorkContext | null): HealthCheck[] {
  const runbook = context?.runbooks.find((r) => r.service === entry.name);
  return runbook && runbook.healthChecks.length > 0
    ? runbook.healthChecks
    : [DEFAULT_HEALTH_CHECK(entry.healthPath)];
}

const targetVersion = (a: Action): string | null =>
  a.type === "rollback" ? (a.toVersion ?? null) : a.version;

export class Engine {
  /** Set by the service: wakes the workers after something was enqueued. */
  onEnqueue: () => void = () => {};

  constructor(readonly d: EngineDeps) {}

  private now(): Date {
    return this.d.clock();
  }

  private iso(): string {
    return this.d.clock().toISOString();
  }

  // ── work items ────────────────────────────────────────────────────────────────────

  async handle(item: WorkItem): Promise<void> {
    if (item.taskId) {
      const planId = typeof item.payload.planId === "string" ? item.payload.planId : "";
      switch (item.kind) {
        case "advance":
          await this.advance(item.siteId, item.taskId);
          break;
        case "handoff":
          await this.handoff(item.siteId, item.taskId, planId);
          break;
        case "expire_plan":
          await this.expirePlan(item.siteId, item.taskId, planId);
          break;
        case "expire_clarify":
          await this.expireClarify(item.siteId, item.taskId);
          break;
      }
    }
    await completeWork(this.d.db, item.workId);
  }

  /** Retries with backoff while the error may pass; then gives up and fails the task (E1.3). */
  async onError(item: WorkItem, err: unknown): Promise<void> {
    const nexus = isNexusError(err) ? err : null;
    const retryable = nexus ? nexus.retryable : true;
    // Codes only: a module's message may quote ticket text, which never goes into logs.
    const message = errorName(err);
    this.d.log.warn(
      {
        workId: item.workId,
        kind: item.kind,
        taskId: item.taskId,
        attempts: item.attempts,
        error: message,
      },
      "work item failed",
    );
    if (retryable && item.attempts < item.maxAttempts) {
      const delaySec = Math.min(2 ** item.attempts * 2, 60);
      const at = new Date(this.now().getTime() + delaySec * 1000).toISOString();
      await retryWork(this.d.db, item.workId, at, message);
      this.onEnqueue();
      return;
    }
    await buryWork(this.d.db, item.workId, message, this.iso());
    if (item.taskId && item.kind === "advance") await this.giveUp(item.siteId, item.taskId, nexus);
  }

  private async giveUp(siteId: string, taskId: string, err: NexusError | null): Promise<void> {
    const task = await getTask(this.d.db, siteId, taskId);
    if (!task || isTerminal(task.state)) return;
    if (task.pendingTerminal) {
      // The end is decided; only its receipt failed to save. Keep trying, slowly.
      await this.later(task, 300);
      return;
    }
    let certain = true;
    if (task.runId) {
      const run = await getRun(this.d.db, siteId, task.runId);
      if (run && run.phase !== "closed") {
        certain = !run.startedAt;
        await this.closeRun(
          run,
          "failed",
          "The orchestrator stopped this run after an error.",
          false,
        )
          .then(() => undefined)
          .catch(() => undefined);
      }
    }
    const sentence =
      err && !err.retryable
        ? err.message
        : (GIVE_UP_SENTENCES[task.state] ??
          (certain
            ? "Something went wrong, so NEXUS stopped. Nothing ran."
            : "NEXUS lost track of the run and stopped it. Check the service: some steps may have run."));
    const row = await this.commit(task, (q) => this.endTask(q, task, failedEnd(sentence, certain)));
    if (row) await this.later(row, 0);
  }

  // ── advancing a task ──────────────────────────────────────────────────────────────

  async advance(siteId: string, taskId: string): Promise<void> {
    let task = await getTask(this.d.db, siteId, taskId);
    for (let i = 0; task && i < 12; i++) {
      if (isTerminal(task.state)) return;
      task = await this.step(task);
    }
  }

  private async step(task: TaskRow): Promise<Next> {
    if (task.pendingTerminal) {
      await this.finalize(task);
      return null;
    }
    if (task.cancelRequested && CANCEL_NOW.includes(task.state)) {
      return this.end(task, canceledEnd(cancelSentence(task, "Canceled before anything ran.")));
    }
    switch (task.state) {
      case "received":
        return this.onReceived(task);
      case "reading":
        return this.onReading(task);
      case "planning":
        return this.onPlanning(task);
      case "approved":
        return this.onApproved(task);
      case "scheduled":
      case "running":
        return this.onRun(task);
      case "awaiting_panel":
      case "handed_off":
        await this.ensureApprovalComment(task);
        return null;
      case "finalizing":
        this.d.log.error({ taskId: task.taskId }, "finalizing without a pending end");
        return null;
      default:
        return null; // clarifying, awaiting_card: waiting for a person
    }
  }

  private async onReceived(task: TaskRow): Promise<Next> {
    if (!task.issueKey) {
      const settings = await readSettings(this.d.db, task.siteId);
      return this.clarify(
        task,
        {
          question: "Which work item should I work on? Reply with its key, like DEMO-1.",
          missing: ["work_item"],
          options: [],
        },
        settings,
        null,
      );
    }
    return this.commit(task, (q) =>
      this.move(q, task, "reading", { statusLine: `Reading ${task.issueKey}.` }, "info"),
    );
  }

  private async onReading(task: TaskRow): Promise<Next> {
    const settings = await readSettings(this.d.db, task.siteId);
    const ctx = await this.readContext(task, settings);
    if (ctx === "wait") {
      await this.later(task, 5);
      return null;
    }
    if ("failed" in ctx) return this.end(task, failedEnd(ctx.failed));
    return this.commit(task, async (q) => {
      const row = await this.move(q, task, "planning", { statusLine: "Planning." }, "info");
      if (row) await saveContext(q, task.siteId, task.taskId, ctx);
      return row;
    });
  }

  /** Reads the work item as the user (their token, lent by an open request) or from fixtures. */
  private async readContext(
    task: TaskRow,
    settings: SiteSettings,
  ): Promise<WorkContext | "wait" | { failed: string }> {
    const issueKey = task.issueKey;
    if (!issueKey) return { failed: "There is no work item to read." };
    let apiBaseUrl: string | null = null;
    let userToken: string | null = null;
    if (this.d.context.engine === "jira") {
      const t = this.d.leases.forTask(task.siteId, task.taskId);
      if (!t?.userToken || !t.apiBaseUrl) {
        const waited = (this.now().getTime() - Date.parse(task.updatedAt)) / 1000;
        return waited < (this.d.tokenWaitSec ?? 600)
          ? "wait"
          : {
              failed:
                "NEXUS couldn't read the work item because Jira didn't share access in time. Assign it again.",
            };
      }
      apiBaseUrl = t.apiBaseUrl;
      userToken = t.userToken;
    }
    try {
      const ctx = await this.d.context.readContext({
        siteId: task.siteId,
        issueKey,
        apiBaseUrl,
        userToken,
        settings,
        triggerText: task.request.text.length > 0 ? task.request.text : null,
        now: this.now(),
      });
      if (!check(WorkContext, ctx) || ctx.siteId !== task.siteId) {
        return { failed: "NEXUS couldn't read the work item in a form it trusts. Nothing ran." };
      }
      return ctx;
    } catch (err) {
      if (isNexusError(err) && !err.retryable) {
        return {
          failed:
            err.code === "NOT_FOUND" || err.code === "FORBIDDEN"
              ? `NEXUS couldn't open ${issueKey}. Check that it exists and that you can see it.`
              : "NEXUS couldn't read the work item, so it stopped. Nothing ran.",
        };
      }
      throw err;
    }
  }

  private async clarify(
    task: TaskRow,
    c: { question: string; missing: string[]; options: string[] },
    settings: SiteSettings,
    planner: PlannerResult | null,
  ): Promise<Next> {
    const expiresAt = new Date(this.now().getTime() + settings.planTtlSec * 1000).toISOString();
    const clarify: ClarifyState = { ...c, answers: task.clarify?.answers ?? [], expiresAt };
    const text = c.options.length > 0 ? `${c.question} (${c.options.join(", ")})` : c.question;
    await this.commit(task, async (q) => {
      const patch: TaskPatch = { clarify, statusLine: text };
      if (planner) patch.plannerResult = planner;
      const row = await this.move(q, task, "clarifying", patch, "info");
      if (row) {
        await enqueue(
          q,
          {
            siteId: task.siteId,
            taskId: task.taskId,
            kind: "expire_clarify",
            runAt: expiresAt,
            payload: { expiresAt },
          },
          this.iso(),
        );
      }
      return row;
    });
    return null;
  }

  /**
   * What the ledger knows about each catalog service, for the planner (rollbacks to the last
   * good version). The planner doesn't know the environment yet, so each service gets its only
   * environment, else production when it runs there, else its first. A planner that reads
   * history for a different environment asks which version instead of guessing.
   */
  private async plannerHistory(
    siteId: string,
    settings: SiteSettings,
    now: Date,
  ): Promise<Record<string, ServiceHistory>> {
    const out: Record<string, ServiceHistory> = {};
    for (const svc of settings.services.slice(0, MAX_HISTORY_SERVICES)) {
      const envs = svc.environments;
      const env =
        envs.length === 1 ? envs[0] : envs.includes("production") ? "production" : envs[0];
      if (!env) continue;
      try {
        out[svc.name] = await this.d.ledger.history(siteId, svc.name, env, now);
      } catch (err) {
        this.d.log.warn({ service: svc.name, error: errorName(err) }, "history unavailable");
      }
    }
    return out;
  }

  // ── planning: plan → place → expand → hash → policy → approval route ──────────────

  private async onPlanning(task: TaskRow): Promise<Next> {
    const { siteId, taskId } = task;
    const settings = await readSettings(this.d.db, siteId);
    let context = await getContext(this.d.db, siteId, taskId);
    if (!context && task.issueKey) {
      const ctx = await this.readContext(task, settings);
      if (ctx === "wait") {
        await this.later(task, 5);
        return null;
      }
      if ("failed" in ctx) return this.end(task, failedEnd(ctx.failed));
      await saveContext(this.d.db, siteId, taskId, ctx);
      context = ctx;
    }
    const now = this.now();
    const raw: unknown = await this.d.planner.plan({
      request: task.request,
      context,
      settings,
      history: await this.plannerHistory(siteId, settings, now),
      now,
    });
    if (!check(PlannerResult, raw)) {
      return this.end(
        task,
        failedEnd("The planner answered in a form NEXUS can't use. Nothing ran."),
      );
    }
    let result: PlannerResult = raw;
    if (result.kind === "clarify") {
      return this.clarify(
        task,
        { question: result.question, missing: [...result.missing], options: result.options },
        settings,
        result,
      );
    }
    const extrasBase = {
      plannerEngine: plannerLabel(result, this.d.planner.engine),
      contextEngine: context?.origin ?? this.d.context.engine,
    };

    if (result.kind === "unsupported") {
      const policy = this.d.evaluate({
        request: task.request,
        planner: result,
        context,
        settings,
        placement: null,
        history: {},
        now: now.toISOString(),
      });
      const plan = this.makePlan(task, settings, context, now, {
        actions: [],
        steps: [],
        decision: null,
        policy,
        summary: result.reason,
        reasons: [{ text: result.reason }, ...policy.reasons],
        status: "rejected",
      });
      const extras: PlanExtras = {
        ...extrasBase,
        environment: "",
        services: [],
        healthChecks: [],
        nodes: [],
        intensity_gPerKWh: null,
      };
      return this.recordPlan(task, plan, extras, result, { end: rejectedEnd(result.reason) });
    }

    // A plan: one typed action (D1). Fill in a rollback's target from the ledger.
    let action = result.actions[0] as Action;
    const reasons: Reason[] = [...result.reasons];
    const target = actionTarget(action);
    const entry = settings.services.find((s) => s.name === target) ?? null;
    if (action.type === "rollback" && !action.toVersion) {
      const h = await this.d.ledger.history(siteId, target, action.environment, now);
      if (!h.lastGoodVersion) {
        return this.clarify(
          task,
          {
            question: `Which version should ${target} roll back to in ${action.environment}?`,
            missing: ["version"],
            options: entry?.versions.map((v) => v.version) ?? [],
          },
          settings,
          result,
        );
      }
      action = { ...action, toVersion: h.lastGoodVersion };
      reasons.push({
        text: `Rolling back to ${h.lastGoodVersion}, the last version that deployed cleanly.`,
        source: { kind: "history", title: "NEXUS receipts" },
      });
    }
    result = { ...result, actions: [action], reasons };
    const version = targetVersion(action);
    if (entry && version && !entry.versions.some((v) => v.version === version)) {
      return this.clarify(
        task,
        {
          question: `${target} ${version} isn't in the service catalog. Which version should I use?`,
          missing: ["version"],
          options: entry.versions.map((v) => v.version),
        },
        settings,
        result,
      );
    }

    const history: Record<string, ServiceHistory> = {
      [target]: await this.d.ledger.history(siteId, target, action.environment, now),
    };
    let decision: PlacementDecision | null = null;
    let steps: Step[] = [];
    let services: ServiceSpec[] = [];
    let healthChecks: PlanExtras["healthChecks"] = [];
    let chosenNodes: NodeInfo[] = [];
    if (entry) {
      const nodes = await this.d.fleet.getNodes(siteId);
      const request = this.d.buildPlacementRequest({
        siteId,
        actions: [action],
        context,
        settings,
        nodes,
        history,
        now,
      });
      const zones = [...new Set(request.nodes.map((n) => n.gridZone))];
      const snapshot = await this.d.carbon.snapshot(zones, now).catch((err: unknown) => {
        this.d.log.warn({ error: errorName(err) }, "carbon data unavailable");
        return null;
      });
      decision = this.d.decide(request, snapshot, { timeZone: settings.timeZone });
      const chosen = decision.feasible ? decision.chosen : null;
      if (chosen) {
        chosenNodes = nodes.filter((n) => chosen.nodeIds.includes(n.nodeId));
        services = [serviceSpec(entry, chosenNodes, siteId, action.environment)];
        healthChecks = [{ service: target, checks: healthChecksFor(entry, context) }];
        steps = await this.d.fleet.expand({
          siteId,
          actions: [action],
          placement: chosen,
          services,
          healthChecks,
        });
      }
    }
    const policy = this.d.evaluate({
      request: task.request,
      planner: result,
      context,
      settings,
      placement: decision,
      history,
      now: now.toISOString(),
    });
    const chosen = decision?.feasible ? decision.chosen : null;
    const option = chosen
      ? decision?.ranked.find(
          (o) => o.excluded === null && o.region === chosen.region && o.start === chosen.notBefore,
        )
      : undefined;
    const extras: PlanExtras = {
      ...extrasBase,
      environment: action.environment,
      services,
      healthChecks,
      nodes: chosenNodes.map((n) => ({
        nodeId: n.nodeId,
        name: n.name,
        region: n.region,
        idleW: n.power.idleW,
        maxW: n.power.maxW,
      })),
      intensity_gPerKWh: option?.intensity_gPerKWh ?? null,
    };
    const base = {
      actions: [action],
      steps,
      decision,
      policy,
      summary: result.summary,
      reasons: [...reasons, ...policy.reasons],
    };

    if (policy.verdict === "deny") {
      const why = policy.reasons[0]?.text ?? "Policy refused this plan.";
      const plan = this.makePlan(task, settings, context, now, { ...base, status: "rejected" });
      return this.recordPlan(task, plan, extras, result, { end: rejectedEnd(why) });
    }
    if (!chosen || steps.length === 0) {
      // Fail closed: policy did not deny, but there is nowhere safe to run it.
      const why = entry
        ? (decision?.reasons[0]?.text ?? "NEXUS couldn't place this work on any node.")
        : `${target} isn't in the service catalog.`;
      const plan = this.makePlan(task, settings, context, now, { ...base, status: "rejected" });
      return this.recordPlan(task, plan, extras, result, { end: rejectedEnd(why) });
    }
    const current = services[0]?.current ?? [];
    if (
      action.type !== "run_suite" &&
      current.length > 0 &&
      current.every((c) => c.version === version)
    ) {
      const plan = this.makePlan(task, settings, context, now, { ...base, status: "executed" });
      const sentence = `${target} ${version} already runs in ${action.environment}. Nothing to do.`;
      return this.recordPlan(task, plan, extras, result, {
        end: ending("done", "noop", sentence),
      });
    }
    if (policy.verdict === "allow") {
      const plan = this.makePlan(task, settings, context, now, { ...base, status: "approved" });
      return this.recordPlan(task, plan, extras, result, {
        to: "approved",
        line: `Approved by policy: ${policy.reasons[0]?.text ?? "auto-approved."}`,
        autoApprove: true,
      });
    }
    // needs_approval
    const plan = this.makePlan(task, settings, context, now, { ...base, status: "proposed" });
    const person = task.requesterType === "atlassian";
    if (policy.selfApprovable && person) {
      return this.recordPlan(task, plan, extras, result, {
        to: "awaiting_card",
        line: `Ready to ${describeAction(action)}. Reply approve to run plan ${shortHash(plan.planHash)}, or reject with a reason.`,
        timers: settings,
      });
    }
    if (policy.approvers.length > 0) {
      return this.recordPlan(task, plan, extras, result, {
        to: "awaiting_panel",
        line: `Waiting for a named approver to decide in the NEXUS panel${task.issueKey ? ` on ${task.issueKey}` : ""}.`,
        timers: settings,
      });
    }
    plan.status = "rejected";
    return this.recordPlan(task, plan, extras, result, {
      end: rejectedEnd(
        `No one can approve this plan. Add approvers for ${action.environment} in NEXUS settings.`,
      ),
    });
  }

  private makePlan(
    task: TaskRow,
    settings: SiteSettings,
    context: WorkContext | null,
    now: Date,
    p: {
      actions: Action[];
      steps: Step[];
      decision: PlacementDecision | null;
      policy: Plan["policy"];
      summary: string;
      reasons: Reason[];
      status: Plan["status"];
    },
  ): Plan {
    const chosen = p.decision?.feasible ? p.decision.chosen : null;
    return {
      planId: newId("pln"),
      taskId: task.taskId,
      siteId: task.siteId,
      issueKey: task.issueKey,
      actions: p.actions,
      steps: p.steps,
      chosen,
      placement: p.decision,
      policy: p.policy,
      planHash: planHash(p.actions, p.steps, chosen),
      summary: p.summary,
      reasons: p.reasons,
      status: p.status,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + settings.planTtlSec * 1000).toISOString(),
      contextUpdatedAt: context?.issue.updatedAt ?? null,
      supersedes: task.planId,
    };
  }

  /** Stores a new plan (superseding the last) and moves the task on, all in one transaction. */
  private async recordPlan(
    task: TaskRow,
    plan: Plan,
    extras: PlanExtras,
    planner: PlannerResult,
    route:
      | { end: PendingTerminal }
      | {
          to: "approved" | "awaiting_card" | "awaiting_panel";
          line: string;
          autoApprove?: boolean;
          timers?: SiteSettings;
        },
  ): Promise<Next> {
    const iso = this.iso();
    const row = await this.commit(task, async (q) => {
      if (task.planId && task.planId !== plan.planId) {
        await setPlanStatus(q, task.siteId, task.planId, "superseded", iso, [
          "proposed",
          "approved",
        ]);
      }
      await insertPlan(q, plan, extras);
      const patch: TaskPatch = { planId: plan.planId, plannerResult: planner };
      if ("end" in route) return this.endTask(q, task, route.end, patch);
      const moved = await this.move(
        q,
        task,
        route.to,
        { ...patch, statusLine: route.line },
        "info",
      );
      if (!moved) return null;
      if (route.autoApprove) {
        await insertApproval(q, {
          approvalId: newId("apr"),
          siteId: task.siteId,
          taskId: task.taskId,
          planId: plan.planId,
          planHash: plan.planHash,
          decision: "approved",
          by: "nexus",
          via: "auto",
          note: null,
          at: iso,
        });
      }
      if (route.timers) {
        const handoffAt = new Date(
          this.now().getTime() + route.timers.handoffAfterSec * 1000,
        ).toISOString();
        await enqueue(
          q,
          {
            siteId: task.siteId,
            taskId: task.taskId,
            kind: "handoff",
            runAt: handoffAt,
            payload: { planId: plan.planId },
            dedupeKey: `handoff:${plan.planId}`,
          },
          iso,
        );
        await enqueue(
          q,
          {
            siteId: task.siteId,
            taskId: task.taskId,
            kind: "expire_plan",
            runAt: plan.expiresAt,
            payload: { planId: plan.planId },
            dedupeKey: `expire:${plan.planId}`,
          },
          iso,
        );
      }
      return moved;
    });
    if (row?.state === "awaiting_panel") await this.ensureApprovalComment(row);
    return row?.state === "approved" || row?.pendingTerminal ? row : null;
  }

  /** The comment asking named approvers to decide (once per plan, D5). Best effort. */
  private async ensureApprovalComment(task: TaskRow): Promise<void> {
    if (!task.issueKey || !task.planId) return;
    try {
      const p = await getPlan(this.d.db, task.siteId, task.planId);
      if (p?.plan.status !== "proposed" || p.plan.policy.approvers.length === 0) return;
      const settings = await readSettings(this.d.db, task.siteId);
      await this.d.jira.enqueueComment({
        siteId: task.siteId,
        issueKey: task.issueKey,
        issueId: task.issueId,
        kind: "approval_request",
        body: this.d.renderApprovalRequestAdf({
          summary: p.plan.summary,
          planHash: p.plan.planHash,
          approvers: p.plan.policy.approvers,
          expiresAt: p.plan.expiresAt,
          timeZone: settings.timeZone,
        }),
        dedupeKey: `approval:${p.plan.planId}`,
      });
      await this.drain(task.siteId);
    } catch (err) {
      this.d.log.warn(
        { taskId: task.taskId, error: errorName(err) },
        "approval comment not queued",
      );
    }
  }

  // ── approved: revalidate, then create the run ─────────────────────────────────────

  private async onApproved(task: TaskRow): Promise<Next> {
    const { siteId, taskId } = task;
    if (task.cancelRequested && !task.runId) {
      return this.end(task, canceledEnd(cancelSentence(task, "Canceled before anything ran.")));
    }
    const p = task.planId ? await getPlan(this.d.db, siteId, task.planId) : null;
    if (!p?.plan.chosen || p.plan.steps.length === 0) {
      return this.end(task, failedEnd("NEXUS lost the approved plan, so nothing ran."));
    }
    const plan = p.plan;
    const chosen = p.plan.chosen;
    const settings = await readSettings(this.d.db, siteId);
    const now = this.now();
    let current = task;
    if (!current.runId) {
      const refused = await this.revalidate(current, p, settings, now);
      if (refused) return this.end(current, refused);
      const runId = newId("run");
      const row = await this.commit(current, async (q) => {
        const t = await patchTask(q, siteId, taskId, { runId }, now.toISOString(), {
          expect: "approved",
        });
        if (t) {
          await insertRun(
            q,
            {
              runId,
              siteId,
              taskId,
              planId: plan.planId,
              notBefore: null,
              createdAt: now.toISOString(),
            },
            plan.steps.map((s) => s.stepId),
          );
        }
        return t;
      });
      if (!row) return null;
      current = row;
    }
    const runId = current.runId as string;
    const notBefore = Date.parse(chosen.notBefore) > now.getTime() + 1000 ? chosen.notBefore : null;
    let fleetRun: Run;
    try {
      fleetRun = await this.d.fleet.createRun({
        runId,
        siteId,
        taskId,
        issueKey: current.issueKey,
        planHash: plan.planHash,
        actions: plan.actions,
        placement: chosen,
        services: p.extras.services,
        healthChecks: p.extras.healthChecks,
        environment: p.extras.environment,
        notBefore,
        callbackUrl: this.d.callbackUrl,
      });
    } catch (err) {
      if (
        isNexusError(err) &&
        err.code === "CONFLICT" &&
        err.details?.reason === "plan_hash_mismatch"
      ) {
        await patchRun(
          this.d.db,
          siteId,
          runId,
          { phase: "closed", outcome: "failed" },
          this.iso(),
        );
        return this.end(
          current,
          failedEnd("The fleet worked out different steps from the approved plan, so nothing ran."),
        );
      }
      throw err;
    }
    const scheduled = fleetRun.status === "scheduled";
    const line = scheduled
      ? `Scheduled for ${siteTime(fleetRun.notBefore ?? chosen.notBefore, settings.timeZone)}, when the grid is cleaner. Run now in the NEXUS panel skips the wait.`
      : fleetRun.status === "queued"
        ? `Waiting for another run to finish first (position ${fleetRun.queuePosition ?? 1}).`
        : "Starting the run.";
    return this.commit(current, async (q) => {
      await patchRun(
        q,
        siteId,
        runId,
        {
          fleetStatus: fleetRun.status,
          queuePosition: fleetRun.queuePosition,
          notBefore: fleetRun.notBefore,
        },
        this.iso(),
      );
      await setPlanStatus(q, siteId, plan.planId, "executed", this.iso(), ["approved"]);
      return this.move(
        q,
        current,
        scheduled ? "scheduled" : "running",
        { statusLine: line },
        "info",
      );
    });
  }

  /** Fail closed before anything runs: hash, approval, expiry and policy (with fresh freezes). */
  private async revalidate(
    task: TaskRow,
    p: PlanRow,
    settings: SiteSettings,
    now: Date,
  ): Promise<PendingTerminal | null> {
    const plan = p.plan;
    if (planHash(plan.actions, plan.steps, plan.chosen) !== plan.planHash) {
      return failedEnd("The plan changed after it was approved, so nothing ran.");
    }
    const approvals = await approvalsForTask(this.d.db, task.siteId, task.taskId);
    const approved = approvals.some(
      (a) => a.planId === plan.planId && a.decision === "approved" && a.planHash === plan.planHash,
    );
    if (!approved) return failedEnd("No approval matches this plan, so nothing ran.");
    if (now.getTime() >= Date.parse(plan.expiresAt)) {
      return expiredEnd("This plan expired before it could start. Assign the work item again.");
    }
    const check = await this.recheckPolicy(task, p, settings, now);
    return check ? rejectedEnd(check) : null;
  }

  /** Re-runs the policy on the stored plan, with fresh freezes when they can be read (E6.7). */
  private async recheckPolicy(
    task: TaskRow,
    p: PlanRow,
    settings: SiteSettings,
    now: Date,
  ): Promise<string | null> {
    const context = await getContext(this.d.db, task.siteId, task.taskId);
    const env = settings.environments.find((e) => e.name === p.extras.environment);
    let freezes = context?.freezes ?? [];
    const lease = this.d.leases.forSite(task.siteId);
    if (this.d.context.engine === "fixture" || (lease?.systemToken && lease.apiBaseUrl)) {
      const fresh = await this.d.context
        .readFreezes({
          siteId: task.siteId,
          apiBaseUrl: lease?.apiBaseUrl ?? null,
          systemToken: lease?.systemToken ?? null,
          settings,
          now,
        })
        .catch(() => ({ freezes: [], ok: false }));
      if (!fresh.ok && env?.production) {
        return "NEXUS couldn't re-check the change freezes for production, so it stopped. Nothing ran.";
      }
      if (fresh.ok) freezes = fresh.freezes;
    }
    const stored = task.plannerResult;
    if (stored?.kind !== "plan") return "NEXUS lost the planner's proposal, so nothing ran.";
    const action = p.plan.actions[0];
    if (!action) return "The plan has no action, so nothing ran.";
    const target = actionTarget(action);
    const history = {
      [target]: await this.d.ledger.history(task.siteId, target, action.environment, now),
    };
    const policy = this.d.evaluate({
      request: task.request,
      planner: { ...stored, actions: p.plan.actions },
      context: context ? { ...context, freezes } : null,
      settings,
      placement: p.plan.placement,
      history,
      now: now.toISOString(),
    });
    return policy.verdict === "deny"
      ? (policy.reasons[0]?.text ?? "Policy now refuses this plan, so nothing ran.")
      : null;
  }

  // ── running: fold events, then decide and act (D16) ───────────────────────────────

  private async onRun(task: TaskRow): Promise<Next> {
    const { siteId, taskId } = task;
    const p = task.planId ? await getPlan(this.d.db, siteId, task.planId) : null;
    const found = task.runId ? await getRun(this.d.db, siteId, task.runId) : null;
    if (!p || !found)
      return this.end(task, failedEnd("NEXUS lost track of the run, so it stopped."));
    let run: RunRow = found;
    const steps = p.plan.steps;
    const byId = new Map(steps.map((s) => [s.stepId, s]));
    let rows = await stepRows(this.d.db, siteId, run.runId);
    let current = task;

    const events = await pendingRunEvents(this.d.db, siteId, run.runId, run.lastSeq);
    if (events.length > 0) {
      const names = new Map(p.extras.nodes.map((n) => [n.nodeId, n.name]));
      const fold = foldRunEvents({
        run,
        rows,
        steps: byId,
        cleanup: cleanupStepIds(steps),
        events,
        now: this.now(),
        nodeName: (id) => names.get(id) ?? id,
      });
      if (fold.lastSeq > run.lastSeq) {
        const r = fold.run;
        const before: RunRow = run;
        const saved = await this.commit(current, async (q) => {
          for (const id of fold.changed) {
            const row = fold.rows.get(id);
            if (row) await saveStep(q, siteId, row);
          }
          const nextRun = await patchRun(
            q,
            siteId,
            before.runId,
            {
              fleetStatus: r.fleetStatus,
              queuePosition: r.queuePosition,
              warnings: r.warnings,
              offlineNodes: r.offlineNodes,
              lastSeq: fold.lastSeq,
              cpuMs: r.cpuMs,
              startedAt: r.startedAt,
            },
            this.iso(),
          );
          await markRunEventsProcessed(q, siteId, before.runId, fold.lastSeq, this.iso());
          for (const l of fold.lines) await addStatusLine(q, siteId, taskId, l);
          const last = fold.lines.at(-1);
          const t = last
            ? await patchTask(q, siteId, taskId, { statusLine: last.text }, this.iso(), {
                expect: current.state,
                allowPending: true,
              })
            : null;
          return { run: nextRun ?? before, task: t ?? current };
        });
        run = saved.run;
        current = saved.task;
        rows = fold.rows;
      }
    }

    // A scheduled run the fleet now lets start: re-check before anything runs (E6.6, E6.7).
    if (
      current.state === "scheduled" &&
      (run.fleetStatus === "ready" || run.fleetStatus === "active") &&
      !current.cancelRequested
    ) {
      const settings = await readSettings(this.d.db, siteId);
      const nodes = await this.d.fleet.getNodes(siteId).catch(() => null);
      const chosenIds = p.plan.chosen?.nodeIds ?? [];
      const offline = nodes
        ? chosenIds.filter((id) => nodes.find((n) => n.nodeId === id)?.status !== "online")
        : [];
      const applied = [...rows.values()].some((r) => r.applied !== "no");
      if (offline.length > 0 && !applied) return this.replace(current, p, run, offline);
      const refused = await this.recheckPolicy(current, p, settings, this.now());
      if (refused) {
        await this.closeRun(run, "canceled", refused, true);
        return this.end(current, rejectedEnd(refused));
      }
      const moved = await this.commit(current, (q) =>
        this.move(q, current, "running", { statusLine: "Starting the scheduled run." }, "info"),
      );
      if (!moved) return null;
      current = moved;
    }

    for (let i = 0; i < 8; i++) {
      if (run.phase === "closed") return this.end(current, runEnd(run, p));
      if (run.phase === "closing") return this.closeAndEnd(current, run, p);
      if (run.fleetStatus === "closed") {
        // The fleet closed the run on its own (e.g. the site was removed): nothing more can run.
        return this.closeAndEnd(current, run, p, {
          kind: "close",
          outcome: "failed",
          reason: "The fleet closed the run before it finished.",
          outcomeCertain: ![...rows.values()].some((r) => r.applied !== "no"),
          alert: true,
        });
      }
      // A cancel accepted by the fleet but not yet sent, or a cancel the fleet started itself.
      if (
        run.phase === "compensating" &&
        run.compensationReason === "cancel" &&
        run.fleetStatus !== "canceling"
      ) {
        const fr = await this.d.fleet.cancel(run.runId, {
          reason: current.cancelReason ?? "Canceled on request.",
        });
        run =
          (await patchRun(this.d.db, siteId, run.runId, { fleetStatus: fr.status }, this.iso())) ??
          run;
      }
      await this.resendUnsent(run, rows);
      const cmd = decideNext({
        run,
        steps,
        rows,
        cancelRequested: current.cancelRequested || run.fleetStatus === "canceling",
        now: this.now(),
      });
      switch (cmd.kind) {
        case "wait":
          if (cmd.until) {
            const sec = Math.max(0, (Date.parse(cmd.until) - this.now().getTime()) / 1000);
            await this.later(current, sec);
          }
          return null;
        case "dispatch":
          await this.dispatch(run, rows, cmd.groups);
          return null;
        case "begin_compensation": {
          const line =
            cmd.reason === "cancel"
              ? "Canceling: undoing anything already applied."
              : `${cmd.detail} Rolling back.`;
          const before: RunRow = run;
          run = await this.commit(current, async (q): Promise<RunRow> => {
            const r = await patchRun(
              q,
              siteId,
              before.runId,
              { phase: "compensating", compensationReason: cmd.reason, failureReason: cmd.detail },
              this.iso(),
            );
            await this.say(q, current, line, cmd.reason === "cancel" ? "warning" : "error");
            return r ?? before;
          });
          continue;
        }
        case "close":
          return this.closeAndEnd(current, run, p, cmd);
      }
    }
    return null;
  }

  /** Dispatches a group: the intent (dispatch ID, attempt) is stored first, then sent. */
  private async dispatch(
    run: RunRow,
    rows: Map<string, RunStepRow>,
    groups: { stepIds: string[]; attempt: number }[],
  ): Promise<void> {
    for (const g of groups) {
      const dispatchId = newId("dsp");
      await this.d.db.tx(async (q) => {
        for (const id of g.stepIds) {
          const r = rows.get(id);
          if (!r) continue;
          const next: RunStepRow = {
            ...r,
            status: "dispatched",
            attempts: g.attempt,
            dispatchId,
            executionId: null,
            retryAt: null,
            errorCode: null,
            classification: null,
            finishedAt: null,
          };
          rows.set(id, next);
          await saveStep(q, run.siteId, next);
        }
      });
      await this.send(run, rows, dispatchId, g.stepIds, g.attempt);
    }
  }

  /** Re-sends dispatches whose answer never arrived; the fleet dedupes by dispatch ID. */
  private async resendUnsent(run: RunRow, rows: Map<string, RunStepRow>): Promise<void> {
    const unsent = new Map<string, { stepIds: string[]; attempt: number }>();
    for (const r of rows.values()) {
      if (r.status !== "dispatched" || r.executionId || !r.dispatchId) continue;
      const g = unsent.get(r.dispatchId) ?? { stepIds: [], attempt: r.attempts };
      g.stepIds.push(r.stepId);
      unsent.set(r.dispatchId, g);
    }
    for (const [dispatchId, g] of unsent)
      await this.send(run, rows, dispatchId, g.stepIds, g.attempt);
  }

  private async send(
    run: RunRow,
    rows: Map<string, RunStepRow>,
    dispatchId: string,
    stepIds: string[],
    attempt: number,
  ): Promise<void> {
    try {
      const resp = await this.d.fleet.dispatch(run.runId, { dispatchId, stepIds, attempt });
      await this.d.db.tx(async (q) => {
        for (const d of resp.dispatches) {
          const r = rows.get(d.stepId);
          if (!r || r.dispatchId !== dispatchId || r.executionId) continue;
          const next = { ...r, executionId: d.executionId };
          rows.set(d.stepId, next);
          await saveStep(q, run.siteId, next);
        }
      });
    } catch (err) {
      if (!(isNexusError(err) && err.code === "CONFLICT")) throw err;
      // The fleet refused: learn what it knows, and undo our intent for steps it never took.
      const fr = await this.d.fleet.getRun(run.runId);
      await this.d.db.tx(async (q) => {
        for (const id of stepIds) {
          const r = rows.get(id);
          if (r?.status !== "dispatched" || r.dispatchId !== dispatchId) continue;
          const st = fr.stepStates.find((s) => s.stepId === id);
          const next: RunStepRow =
            st && st.attempts >= attempt
              ? { ...r, executionId: st.lastExecutionId ?? `unknown:${dispatchId}` }
              : attempt === 1
                ? { ...r, status: "pending", attempts: 0, dispatchId: null }
                : {
                    ...r,
                    status: "failed",
                    attempts: attempt - 1,
                    final: false,
                    retryAt: this.iso(),
                    dispatchId: null,
                  };
          rows.set(id, next);
          await saveStep(q, run.siteId, next);
        }
      });
      this.d.log.warn(
        { runId: run.runId, dispatchId },
        "dispatch refused by the fleet; reconciled",
      );
    }
  }

  /** Re-place (E6.6): a chosen node went offline before anything applied. */
  private async replace(task: TaskRow, p: PlanRow, run: RunRow, offline: string[]): Promise<Next> {
    await this.closeRun(run, "canceled", "Re-placing: a chosen node went offline.", true);
    const names = offline.map((id) => p.extras.nodes.find((n) => n.nodeId === id)?.name ?? id);
    return this.commit(task, async (q) => {
      await setPlanStatus(q, task.siteId, p.plan.planId, "superseded", this.iso());
      return this.move(
        q,
        task,
        "planning",
        {
          runId: null,
          statusLine: `Node ${names.join(", ")} went offline before anything ran, so NEXUS is placing the work again.`,
        },
        "warning",
      );
    });
  }

  /** Records the decided outcome, closes the run at the fleet (idempotent) and marks it closed. */
  private async closeRun(
    run: RunRow,
    outcome: NonNullable<RunRow["outcome"]>,
    reason: string,
    certain: boolean,
  ): Promise<RunRow> {
    if (run.phase === "closed") return run;
    let r =
      (await patchRun(
        this.d.db,
        run.siteId,
        run.runId,
        { phase: "closing", outcome, closeReason: reason, outcomeCertain: certain },
        this.iso(),
      )) ?? run;
    if (run.fleetStatus !== "creating") {
      await this.d.fleet.close(run.runId, { outcome, reason });
    }
    r =
      (await patchRun(
        this.d.db,
        run.siteId,
        run.runId,
        { phase: "closed", fleetStatus: "closed", finishedAt: run.finishedAt ?? this.iso() },
        this.iso(),
      )) ?? r;
    return r;
  }

  private async closeAndEnd(
    task: TaskRow,
    run: RunRow,
    p: PlanRow,
    cmd?: Extract<RunCommand, { kind: "close" }>,
  ): Promise<Next> {
    const c = cmd ?? {
      kind: "close" as const,
      outcome: run.outcome ?? "failed",
      reason: run.closeReason ?? "The run was closed.",
      outcomeCertain: run.outcomeCertain,
      alert: false,
    };
    if (c.alert) {
      this.d.log.error(
        { taskId: task.taskId, runId: run.runId, outcome: c.outcome, certain: c.outcomeCertain },
        "run needs a person to check it",
      );
    }
    const closed = await this.closeRun(run, c.outcome, c.reason, c.outcomeCertain);
    return this.end(task, runEnd(closed, p));
  }

  // ── timers ────────────────────────────────────────────────────────────────────────

  /** Hand-off: after handoffAfterSec the agent panel's task completes and the issue panel decides. */
  private async handoff(siteId: string, taskId: string, planId: string): Promise<void> {
    const task = await getTask(this.d.db, siteId, taskId);
    if (
      !task ||
      task.planId !== planId ||
      task.pendingTerminal ||
      task.cancelRequested ||
      (task.state !== "awaiting_card" && task.state !== "awaiting_panel")
    ) {
      return;
    }
    const p = await getPlan(this.d.db, siteId, planId);
    if (p?.plan.status !== "proposed") return;
    const settings = await readSettings(this.d.db, siteId);
    const line = `Still waiting for approval. ${task.issueKey ? `Approvers can decide in the NEXUS panel on ${task.issueKey}` : "Approvers can decide in the NEXUS panel"} until ${siteTime(p.plan.expiresAt, settings.timeZone)}.`;
    const row = await this.commit(task, (q) =>
      this.move(q, task, "handed_off", { statusLine: line }, "info"),
    );
    if (row) await this.ensureApprovalComment(row);
  }

  private async expirePlan(siteId: string, taskId: string, planId: string): Promise<void> {
    const task = await getTask(this.d.db, siteId, taskId);
    if (!task || task.planId !== planId || !WAITING_FOR_DECISION.includes(task.state)) return;
    const p = await getPlan(this.d.db, siteId, planId);
    if (p?.plan.status !== "proposed") return;
    if (this.now().getTime() < Date.parse(p.plan.expiresAt)) {
      await this.commit(task, (q) =>
        enqueue(
          q,
          { siteId, taskId, kind: "expire_plan", runAt: p.plan.expiresAt, payload: { planId } },
          this.iso(),
        ),
      );
      return;
    }
    const row = await this.commit(task, async (q) => {
      await setPlanStatus(q, siteId, planId, "expired", this.iso(), ["proposed"]);
      return this.endTask(
        q,
        task,
        expiredEnd("This plan expired before anyone approved it. Assign the work item again."),
      );
    });
    if (row) await this.advance(siteId, taskId);
  }

  private async expireClarify(siteId: string, taskId: string): Promise<void> {
    const task = await getTask(this.d.db, siteId, taskId);
    if (task?.state !== "clarifying" || !task.clarify || task.pendingTerminal) return;
    if (this.now().getTime() < Date.parse(task.clarify.expiresAt)) return;
    const row = await this.commit(task, (q) =>
      this.endTask(q, task, expiredEnd("No answer came, so this request expired.")),
    );
    if (row) await this.advance(siteId, taskId);
  }

  // ── ending: pending end → receipt → comment → terminal state ──────────────────────

  private async end(task: TaskRow, pt: PendingTerminal, patch: TaskPatch = {}): Promise<Next> {
    return this.commit(task, (q) => this.endTask(q, task, pt, patch));
  }

  /** Saves the end the task is moving to. A running task waits in `finalizing` meanwhile. */
  private async endTask(
    q: Queryable,
    task: TaskRow,
    pt: PendingTerminal,
    patch: TaskPatch = {},
  ): Promise<TaskRow | null> {
    const next: TaskPatch = { ...patch, pendingTerminal: pt, statusLine: pt.statusLine };
    if (task.state === "running") next.state = "finalizing";
    return patchTask(q, task.siteId, task.taskId, next, this.iso(), { expect: task.state });
  }

  /** Receipt first (idempotent per task), then the comment (deduped), then the end state. */
  async finalize(task: TaskRow): Promise<void> {
    const pt = task.pendingTerminal;
    if (!pt) return;
    const { siteId, taskId } = task;
    const p = task.planId ? await getPlan(this.d.db, siteId, task.planId) : null;
    const run = task.runId ? await getRun(this.d.db, siteId, task.runId) : null;
    let receipt = task.receiptId ? await this.d.ledger.getReceipt(siteId, task.receiptId) : null;
    const settings = await readSettings(this.d.db, siteId);
    if (!receipt) {
      const context = await getContext(this.d.db, siteId, taskId);
      const draft = buildReceiptDraft({
        task,
        pending: pt,
        plan: p,
        approvals: await approvalsForTask(this.d.db, siteId, taskId),
        run,
        rows: run ? await stepRows(this.d.db, siteId, run.runId) : new Map(),
        context,
        engines: {
          planner:
            p?.extras.plannerEngine ?? plannerLabel(task.plannerResult, this.d.planner.engine),
          context: p?.extras.contextEngine ?? context?.origin ?? this.d.context.engine,
          carbon: carbonLabel(p?.plan.placement ?? null, this.d.carbon.name),
        },
      });
      receipt = await this.d.ledger.saveReceipt(draft, this.now(), {
        fixVersions: context?.issue.fixVersions.map((v) => v.name) ?? [],
        // The roll-up counts these grams only for receipts that succeeded.
        savedGCO2e: p?.plan.placement?.savingsVsNow?.gCO2e ?? null,
      });
      const rid = receipt.receiptId;
      await this.d.db.tx((q) =>
        patchTask(q, siteId, taskId, { receiptId: rid }, this.iso(), {
          expect: task.state,
          allowPending: true,
        }),
      );
    }
    if (task.issueKey) {
      await this.d.jira.enqueueComment({
        siteId,
        issueKey: task.issueKey,
        issueId: task.issueId ?? receipt.issueId,
        kind: "receipt",
        body: this.d.renderReceiptAdf(receipt, { timeZone: settings.timeZone }),
        dedupeKey: `receipt:${receipt.receiptId}`,
      });
      await this.drain(siteId);
    }
    const to: TaskState = canTransition(task.state, pt.state) ? pt.state : "failed";
    if (to !== pt.state) {
      this.d.log.error(
        { taskId, from: task.state, to: pt.state },
        "end state not allowed; failing",
      );
    }
    const audit = receipt.auditId;
    const line = `${pt.statusLine} Audit ID ${audit}.`;
    await this.commit(task, async (q) => {
      const opts: PatchOptions = { expect: task.state, allowPending: true };
      const row = await patchTask(
        q,
        siteId,
        taskId,
        {
          state: to,
          outcome: pt.outcome,
          statusLine: line,
          pendingTerminal: null,
          receiptId: receipt.receiptId,
        },
        this.iso(),
        opts,
      );
      if (!row) return null;
      if (p && (to === "rejected" || to === "expired")) {
        await setPlanStatus(q, siteId, p.plan.planId, to, this.iso(), ["proposed", "approved"]);
      }
      await addStatusLine(q, siteId, taskId, {
        at: this.iso(),
        text: line,
        level: to === "done" ? "success" : to === "failed" ? "error" : "info",
      });
      return row;
    });
  }

  /** Posts waiting comments: as the app with a lent system token, or into the local sink. */
  async drain(siteId: string): Promise<void> {
    try {
      if (this.d.jira.mode === "local-sink") {
        await this.d.jira.drainOutbox({
          siteId,
          apiBaseUrl: null,
          systemToken: null,
          now: this.now(),
        });
        return;
      }
      const t = this.d.leases.forSite(siteId);
      if (t?.systemToken && t.apiBaseUrl) {
        await this.d.jira.drainOutbox({
          siteId,
          apiBaseUrl: t.apiBaseUrl,
          systemToken: t.systemToken,
          limit: 10,
          now: this.now(),
        });
      }
    } catch (err) {
      this.d.log.warn({ error: errorName(err) }, "outbox drain failed; it will be retried");
    }
  }

  // ── helpers ───────────────────────────────────────────────────────────────────────

  private async commit<T>(task: { taskId: string }, fn: (q: Queryable) => Promise<T>): Promise<T> {
    const out = await this.d.db.tx(fn);
    this.d.events.publish(task.taskId);
    this.onEnqueue();
    return out;
  }

  /** A checked transition (TRANSITIONS), compare-and-set on the state the caller read. */
  private async move(
    q: Queryable,
    task: TaskRow,
    to: TaskState,
    patch: TaskPatch,
    level: StatusLine["level"],
  ): Promise<TaskRow | null> {
    if (to !== task.state && !canTransition(task.state, to)) {
      throw new Error(`transition ${task.state} → ${to} is not allowed`);
    }
    const row = await patchTask(q, task.siteId, task.taskId, { ...patch, state: to }, this.iso(), {
      expect: task.state,
    });
    if (row && patch.statusLine) {
      await addStatusLine(q, task.siteId, task.taskId, {
        at: this.iso(),
        text: patch.statusLine,
        level,
      });
    }
    return row;
  }

  private async say(
    q: Queryable,
    task: TaskRow,
    text: string,
    level: StatusLine["level"],
  ): Promise<void> {
    await patchTask(q, task.siteId, task.taskId, { statusLine: text }, this.iso(), {
      expect: task.state,
      allowPending: true,
    });
    await addStatusLine(q, task.siteId, task.taskId, { at: this.iso(), text, level });
  }

  /** Comes back to this task after `sec` seconds (coalesced with any advance due by then). */
  async later(task: { siteId: string; taskId: string }, sec: number): Promise<void> {
    const runAt = new Date(this.now().getTime() + Math.ceil(sec * 1000)).toISOString();
    await enqueue(
      this.d.db,
      { siteId: task.siteId, taskId: task.taskId, kind: "advance", runAt, coalesce: true },
      this.iso(),
    );
    this.onEnqueue();
  }
}

/** The task's end from a closed run's outcome. */
export function runEnd(run: RunRow, p: PlanRow): PendingTerminal {
  const reason = run.closeReason ?? "The run finished.";
  const certain = run.outcomeCertain;
  const action = p.plan.actions[0];
  switch (run.outcome) {
    case "succeeded": {
      const done = action ? doneSentence(action, p.plan.chosen?.region ?? null) : "Done.";
      const warn = run.warnings.length > 0 ? ` Cleanup warning: ${run.warnings.join("; ")}.` : "";
      return { ...ending("done", "succeeded", `${done}${warn}`), reason };
    }
    case "rolled_back":
      return ending("failed", "rolled_back", reason, certain);
    case "canceled":
      return ending("canceled", "canceled", reason, certain);
    default:
      return ending(
        "failed",
        "failed",
        certain ? reason : `${reason} The outcome is uncertain.`,
        certain,
      );
  }
}

function cancelSentence(task: TaskRow, fallback: string): string {
  return task.cancelReason ? `Canceled: ${task.cancelReason.slice(0, 200)}` : fallback;
}

/** A loggable name for an error. Messages are left out: they can quote ticket text or upstream
 * bodies, which never go into logs. */
export function errorName(err: unknown): string {
  if (isNexusError(err)) return `NexusError ${err.code}`;
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? `${err.name} (${code.slice(0, 40)})` : err.name;
  }
  return "unknown error";
}
