// STUB_FLEET=1: an in-process stand-in for the C8 fleet, labelled "stub" (D23). It keeps runs in
// memory, follows the same run lifecycle and expansion table, and reports every step attempt as a
// ToolResult through run events, so the orchestrator is exercised exactly as with the real fleet.
// No job is signed and nothing is executed: it only simulates outcomes, with failure injection.
import {
  type CancelRunRequest,
  type CloseRunRequest,
  type CreateRunRequest,
  type DispatchRequest,
  type DispatchResponse,
  type EnrolmentTokenRequest,
  type EnrolmentTokenResponse,
  type ExpandRequest,
  NexusError,
  type NodeInfo,
  newId,
  type Run,
  type RunEvent,
  type SandboxRequest,
  type Step,
  type StepErrorCode,
  type StepKind,
  type ToolResult,
} from "@nexus/contracts";
import { planHash } from "@nexus/contracts/crypto";
import { expandSteps } from "./expand.js";
import type { FleetClient } from "./types.js";

export type FakeOutcome =
  | "success"
  | "permanent"
  | "transient"
  | "uncertain"
  | "timeout"
  | "policy_violation"
  | "offline";

export interface FailureRule {
  kind?: StepKind;
  service?: string;
  version?: string;
  stepId?: string;
  phase?: "forward" | "compensate";
  outcome: FakeOutcome;
  errorCode?: StepErrorCode;
  /** How many matching attempts fail; then they succeed. Default: every one. */
  times?: number;
}

export interface FakeFleetOptions {
  /** Where run events go: the orchestrator's ingestRunEvent, in process. */
  emit: (event: RunEvent) => Promise<unknown> | unknown;
  nodes?: NodeInfo[];
  clock?: () => Date;
  stepDelayMs?: number;
  failures?: FailureRule[];
}

/** The demo's scripted failure: checkout 2.4 fails its health check (design.md, C14). */
export const DEMO_FAILURES: FailureRule[] = [
  {
    kind: "health_check",
    service: "checkout",
    version: "2.4",
    outcome: "permanent",
    errorCode: "HEALTH_CHECK_FAILED",
  },
];

const node = (nodeId: string, name: string, region: string, gridZone: string): NodeInfo => ({
  nodeId,
  name,
  kind: "sandbox",
  siteId: null,
  region,
  gridZone,
  environments: ["staging", "production"],
  status: "online",
  lastHeartbeatAt: null,
  load1: 0,
  running: 0,
  power: { idleW: 40, maxW: 120 },
  costPerHour: { amount: 0.05, currency: "USD" },
  capabilities: {
    managers: ["supervised"],
    runtimes: ["node", "python", "binary"],
    traffic: "embedded",
    os: "linux",
    arch: "amd64",
  },
  agentVersion: "stub",
  services: [],
});

/** The compose sandbox nodes (docs/build-interfaces.md), as the stub knows them. */
export const STUB_NODES: NodeInfo[] = [
  node("nod_01JZ0000000000000000000EU1", "eu-1-a", "eu-1", "DE"),
  node("nod_01JZ0000000000000000000EU2", "eu-1-b", "eu-1", "DE"),
  node("nod_01JZ0000000000000000000IN1", "in-1-a", "in-1", "IN-SO"),
];

interface FakeRun {
  run: Run;
  req: CreateRunRequest;
  seq: number;
  chain: Promise<void>;
  dispatches: Map<string, DispatchResponse>;
  timers: Set<NodeJS.Timeout>;
}

export class FakeFleet implements FleetClient {
  readonly engine = "stub" as const;
  private readonly runs = new Map<string, FakeRun>();
  private readonly nodes: NodeInfo[];
  private readonly failures: (FailureRule & { used: number })[];
  private readonly clock: () => Date;
  private readonly delay: number;
  private closed = false;

  constructor(private readonly opts: FakeFleetOptions) {
    this.nodes = structuredClone(opts.nodes ?? STUB_NODES);
    this.failures = (opts.failures ?? DEMO_FAILURES).map((f) => ({ ...f, used: 0 }));
    this.clock = opts.clock ?? (() => new Date());
    this.delay = opts.stepDelayMs ?? 50;
  }

  /** Test hook: add failure rules after construction. */
  inject(rule: FailureRule): void {
    this.failures.unshift({ ...rule, used: 0 });
  }

  setNodeStatus(nodeId: string, status: NodeInfo["status"]): void {
    const n = this.nodes.find((x) => x.nodeId === nodeId);
    if (n) n.status = status;
  }

  shutdown(): void {
    this.closed = true;
    for (const r of this.runs.values()) for (const t of r.timers) clearTimeout(t);
  }

  async getNodes(siteId: string): Promise<NodeInfo[]> {
    return structuredClone(this.nodes.filter((n) => n.siteId === null || n.siteId === siteId));
  }

  async expand(req: ExpandRequest): Promise<Step[]> {
    return expandSteps(req, (id) => this.nodes.find((n) => n.nodeId === id)?.name ?? id);
  }

  async createRun(req: CreateRunRequest): Promise<Run> {
    const existing = this.runs.get(req.runId);
    if (existing) return structuredClone(existing.run);
    const steps = await this.expand({
      siteId: req.siteId,
      actions: req.actions,
      placement: req.placement,
      services: req.services,
      healthChecks: req.healthChecks,
    });
    if (planHash(req.actions, steps, req.placement) !== req.planHash) {
      throw new NexusError("CONFLICT", "The plan hash does not match the fleet's expansion", {
        details: { reason: "plan_hash_mismatch" },
      });
    }
    const now = this.clock();
    const target =
      req.actions[0]?.type === "run_suite"
        ? req.actions[0].suite
        : (req.actions[0] as { service: string }).service;
    const lockKey = `${req.siteId}/${target}/${req.environment}`;
    const blocked = [...this.runs.values()].some(
      (r) => r.run.lockKey === lockKey && r.run.status !== "closed",
    );
    const future = req.notBefore !== null && Date.parse(req.notBefore) > now.getTime();
    const run: Run = {
      runId: req.runId,
      siteId: req.siteId,
      taskId: req.taskId,
      issueKey: req.issueKey,
      planHash: req.planHash,
      status: future ? "scheduled" : blocked ? "queued" : "ready",
      queuePosition: blocked && !future ? 1 : null,
      lockKey,
      notBefore: req.notBefore,
      steps,
      stepStates: steps.map((s) => ({
        stepId: s.stepId,
        status: "pending",
        attempts: 0,
        lastExecutionId: null,
        startedAt: null,
        finishedAt: null,
      })),
      outcome: null,
      cpuMs: 0,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      closedAt: null,
    };
    const fr: FakeRun = {
      run,
      req,
      seq: 0,
      chain: Promise.resolve(),
      dispatches: new Map(),
      timers: new Set(),
    };
    this.runs.set(run.runId, fr);
    if (run.status === "scheduled") {
      this.event(fr, { type: "run.scheduled", message: `Waiting until ${req.notBefore}` });
      const wait = Date.parse(req.notBefore as string) - now.getTime();
      if (wait < 2 ** 31 - 1) this.later(fr, wait, () => this.makeReady(fr));
    } else if (run.status === "queued") {
      this.event(fr, { type: "run.queued", position: 1 });
    } else {
      this.event(fr, { type: "run.ready" });
    }
    return structuredClone(run);
  }

  async getRun(runId: string): Promise<Run> {
    return structuredClone(this.get(runId).run);
  }

  async dispatch(runId: string, req: DispatchRequest): Promise<DispatchResponse> {
    const fr = this.get(runId);
    const repeat = fr.dispatches.get(req.dispatchId);
    if (repeat) return structuredClone(repeat);
    const { run } = fr;
    if (!["ready", "active", "canceling"].includes(run.status)) {
      throw new NexusError("CONFLICT", `The run is ${run.status}; it can't take dispatches`);
    }
    const steps = req.stepIds.map((id) => {
      const step = run.steps.find((s) => s.stepId === id);
      const state = run.stepStates.find((s) => s.stepId === id);
      if (!step || !state) throw new NexusError("CONFLICT", `Unknown step ${id}`);
      if (state.status === "dispatched" || state.status === "running") {
        throw new NexusError("CONFLICT", `Step ${id} is already running`);
      }
      if (state.attempts + 1 !== req.attempt) {
        throw new NexusError("CONFLICT", `Attempt ${req.attempt} is not the next one for ${id}`);
      }
      if (run.status === "canceling" && step.phase !== "compensate") {
        throw new NexusError("CONFLICT", "Only compensations run while canceling");
      }
      return { step, state };
    });
    if (run.status === "ready") run.status = "active";
    const res: DispatchResponse = { dispatchId: req.dispatchId, dispatches: [] };
    for (const { step, state } of steps) {
      const executionId = newId("exe");
      state.status = "dispatched";
      state.attempts = req.attempt;
      state.lastExecutionId = executionId;
      res.dispatches.push({
        stepId: step.stepId,
        executionId,
        jobId: newId("job"),
        nodeId: step.nodeId,
        attempt: req.attempt,
      });
      this.event(fr, { type: "step.dispatched", stepId: step.stepId, nodeId: step.nodeId });
      this.later(fr, this.delay, () => {
        if (state.status !== "dispatched") return;
        state.status = "running";
        state.startedAt = this.clock().toISOString();
        this.event(fr, { type: "step.started", stepId: step.stepId, nodeId: step.nodeId });
        this.later(fr, this.delay, () => this.finish(fr, step, req, executionId));
      });
    }
    fr.dispatches.set(req.dispatchId, res);
    return structuredClone(res);
  }

  async startNow(runId: string): Promise<Run> {
    const fr = this.get(runId);
    if (fr.run.status !== "scheduled") throw new NexusError("CONFLICT", "The run is not scheduled");
    fr.run.notBefore = this.clock().toISOString();
    this.makeReady(fr);
    return structuredClone(fr.run);
  }

  async cancel(runId: string, _req: CancelRunRequest): Promise<Run> {
    const fr = this.get(runId);
    if (fr.run.status === "closed") return structuredClone(fr.run);
    if (fr.run.status !== "canceling") {
      fr.run.status = "canceling";
      this.event(fr, { type: "run.canceling", message: "Cancel accepted" });
    }
    return structuredClone(fr.run);
  }

  async close(runId: string, req: CloseRunRequest): Promise<Run> {
    const fr = this.get(runId);
    if (fr.run.status === "closed") return structuredClone(fr.run);
    fr.run.status = "closed";
    fr.run.outcome = req.outcome;
    fr.run.closedAt = this.clock().toISOString();
    this.event(fr, { type: "run.closed", message: req.reason });
    for (const other of this.runs.values()) {
      if (other.run.status === "queued" && other.run.lockKey === fr.run.lockKey) {
        other.run.queuePosition = null;
        this.makeReady(other);
        break;
      }
    }
    return structuredClone(fr.run);
  }

  async attachSandbox(siteId: string, _req: SandboxRequest): Promise<NodeInfo[]> {
    return this.getNodes(siteId);
  }

  async createEnrolmentToken(
    _siteId: string,
    req: EnrolmentTokenRequest,
  ): Promise<EnrolmentTokenResponse> {
    return {
      token: `stub-enrolment-${newId("enr")}`,
      expiresAt: new Date(this.clock().getTime() + req.ttlSec * 1000).toISOString(),
      fleetUrl: "stub://fleet",
      caFingerprint: `sha256:${"0".repeat(64)}`,
      installCommand: "echo 'Stub fleet (STUB_FLEET=1): no real node can enrol.'",
    };
  }

  async deleteSite(siteId: string): Promise<void> {
    for (const [id, r] of this.runs) {
      if (r.run.siteId === siteId) {
        for (const t of r.timers) clearTimeout(t);
        this.runs.delete(id);
      }
    }
  }

  // ── simulation ─────────────────────────────────────────────────────────────────────

  private get(runId: string): FakeRun {
    const fr = this.runs.get(runId);
    if (!fr) throw new NexusError("NOT_FOUND", "No such run");
    return fr;
  }

  private later(fr: FakeRun, ms: number, fn: () => void): void {
    if (this.closed) return;
    const t = setTimeout(
      () => {
        fr.timers.delete(t);
        if (!this.closed) fn();
      },
      Math.max(0, ms),
    );
    fr.timers.add(t);
  }

  private makeReady(fr: FakeRun): void {
    if (fr.run.status !== "scheduled" && fr.run.status !== "queued") return;
    fr.run.status = "ready";
    this.event(fr, { type: "run.ready" });
  }

  private outcomeFor(step: Step): FailureRule | null {
    for (const f of this.failures) {
      if (f.kind && f.kind !== step.kind) continue;
      if (f.service && f.service !== step.service) continue;
      if (f.version && f.version !== step.version) continue;
      if (f.stepId && f.stepId !== step.stepId) continue;
      if (f.phase && f.phase !== step.phase) continue;
      if (f.times !== undefined && f.used >= f.times) continue;
      f.used += 1;
      return f;
    }
    return null;
  }

  private finish(fr: FakeRun, step: Step, req: DispatchRequest, executionId: string): void {
    const state = fr.run.stepStates.find((s) => s.stepId === step.stepId);
    if (state?.status !== "running") return;
    const now = this.clock().toISOString();
    const rule = this.outcomeFor(step);
    let outcome: FakeOutcome = rule?.outcome ?? "success";
    if (fr.run.status === "canceling" && step.phase === "forward" && outcome === "success") {
      outcome = "success"; // the node finishes the step it began, then reports (README: cancel)
    }
    const base = {
      executionId,
      correlation: {
        siteId: fr.run.siteId,
        taskId: fr.run.taskId,
        runId: fr.run.runId,
        stepId: step.stepId,
        attempt: req.attempt,
        dispatchId: req.dispatchId,
      },
      tool: "fleet.step" as const,
      action: step.kind,
      nodeId: step.nodeId,
      metrics: { cpuMs: step.kind === "run_suite" ? 1500 : 40, wallMs: this.delay * 2 },
      startedAt: state.startedAt,
      finishedAt: now,
    };
    const resources = [
      { kind: "instance", id: `${step.service}@${step.version}`, change: "modified" as const },
    ];
    let result: ToolResult;
    switch (outcome) {
      case "success":
        result = {
          ...base,
          status: "succeeded",
          classification: "success",
          retryable: false,
          output: this.output(step),
          error: null,
          sideEffects: { applied: "yes", reversible: step.kind !== "run_suite", resources },
        };
        this.applyToNode(fr.run.siteId, step);
        break;
      case "transient":
        result = this.failure(
          base,
          "failed",
          "transient_failure",
          true,
          rule?.errorCode ?? "START_FAILED",
          "no",
        );
        break;
      case "permanent":
        result = this.failure(
          base,
          "failed",
          "permanent_failure",
          false,
          rule?.errorCode ?? "HEALTH_CHECK_FAILED",
          "no",
        );
        break;
      case "uncertain":
        result = this.failure(
          base,
          "unknown",
          "uncertain",
          false,
          rule?.errorCode ?? "TRAFFIC_STATE_UNKNOWN",
          "unknown",
        );
        break;
      case "timeout":
        result = this.failure(
          base,
          "timed_out",
          "uncertain",
          step.idempotent,
          "TIMEOUT",
          "unknown",
        );
        break;
      case "offline":
        result = this.failure(base, "unknown", "uncertain", false, "NODE_OFFLINE", "unknown");
        this.event(fr, { type: "node.offline", nodeId: step.nodeId });
        break;
      case "policy_violation":
        result = this.failure(
          base,
          "rejected",
          "policy_violation",
          false,
          rule?.errorCode ?? "NOT_ALLOWED",
          "no",
        );
        break;
    }
    state.status = result.status;
    state.finishedAt = now;
    fr.run.cpuMs += result.metrics.cpuMs;
    this.event(fr, { type: "step.result", stepId: step.stepId, nodeId: step.nodeId, result });
  }

  private failure(
    base: Omit<
      ToolResult,
      "status" | "classification" | "retryable" | "output" | "error" | "sideEffects"
    >,
    status: ToolResult["status"],
    classification: ToolResult["classification"],
    retryable: boolean,
    code: StepErrorCode,
    applied: "yes" | "no" | "unknown",
  ): ToolResult {
    return {
      ...base,
      status,
      classification,
      retryable,
      output: {},
      error: { code, message: `Simulated ${code} (stub fleet)` },
      sideEffects: { applied, reversible: true, resources: [] },
    };
  }

  private output(step: Step): Record<string, unknown> {
    switch (step.kind) {
      case "pull":
        return { cached: false, bytes: 1024, digest: step.params.artifact?.sha256 ?? null };
      case "start":
        return {
          instance: `${step.service}@${step.version}`,
          internalPort: 20000,
          runtime: step.params.runtime?.type ?? "auto",
          manager: "supervised",
        };
      case "health_check":
        return {
          probes: Array.from({ length: step.params.probes ?? 1 }, () => ({
            status: 200,
            latencyMs: 3,
          })),
          passed: true,
        };
      case "switch_traffic":
        return {
          from: step.params.fromVersion ?? null,
          to: step.params.toVersion ?? null,
          adapter: "embedded",
        };
      case "stop":
        return { stopped: true };
      case "run_suite":
        return { exitCode: 0, outputTail: "All checks passed (stub fleet)." };
      default:
        return {};
    }
  }

  /** Keeps NodeInfo.services current so plans see what each node runs. */
  private applyToNode(siteId: string, step: Step): void {
    const n = this.nodes.find((x) => x.nodeId === step.nodeId);
    if (!n) return;
    if (step.kind === "switch_traffic" && step.params.toVersion) {
      for (const s of n.services)
        if (s.service === step.service && s.siteId === siteId) s.active = false;
      const found = n.services.find(
        (s) =>
          s.service === step.service && s.siteId === siteId && s.version === step.params.toVersion,
      );
      if (found) found.active = true;
      else
        n.services.push({
          siteId,
          service: step.service,
          version: step.params.toVersion,
          active: true,
        });
    } else if (step.kind === "stop" && step.params.stopVersion) {
      n.services = n.services.filter(
        (s) =>
          !(
            s.service === step.service &&
            s.siteId === siteId &&
            s.version === step.params.stopVersion &&
            !s.active
          ),
      );
    }
  }

  private event(
    fr: FakeRun,
    e: Omit<RunEvent, "runId" | "siteId" | "taskId" | "seq" | "at">,
  ): void {
    fr.seq += 1;
    const event = {
      runId: fr.run.runId,
      siteId: fr.run.siteId,
      taskId: fr.run.taskId,
      seq: fr.seq,
      at: this.clock().toISOString(),
      ...e,
    } as RunEvent;
    fr.run.updatedAt = event.at;
    fr.chain = fr.chain
      .then(async () => {
        if (!this.closed) await this.opts.emit(event);
      })
      .catch(() => {
        // the real fleet retries delivery; the stub logs nothing and moves on
      });
  }
}
