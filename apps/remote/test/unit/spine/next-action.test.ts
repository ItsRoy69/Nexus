// D16: the full "what the orchestrator does with each ToolResult" table, on a real canary expansion.
import type { Step } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  applyResult,
  backoffSec,
  cleanupStepIds,
  decideNext,
  type RunCommand,
} from "../../../src/orchestrator/next-action.js";
import type { RunRow, RunStepRow } from "../../../src/orchestrator/types.js";
import { canarySteps, type Kind, pendingRows, runRow, toolResult } from "./fixtures.js";

class Sim {
  readonly steps: Step[];
  readonly rows: Map<string, RunStepRow>;
  run: RunRow;
  cancelRequested = false;
  nodeOnline = true;
  now = new Date("2026-12-08T10:00:00Z");

  constructor(steps = canarySteps()) {
    this.steps = steps;
    this.rows = pendingRows(steps);
    this.run = runRow();
  }

  tick(sec = 1): void {
    this.now = new Date(this.now.getTime() + sec * 1000);
  }

  step(id: string): Step {
    const s = this.steps.find((x) => x.stepId === id);
    if (!s) throw new Error(id);
    return s;
  }

  row(id: string): RunStepRow {
    const r = this.rows.get(id);
    if (!r) throw new Error(id);
    return r;
  }

  next(): RunCommand {
    return decideNext({
      run: this.run,
      steps: this.steps,
      rows: this.rows,
      cancelRequested: this.cancelRequested,
      now: this.now,
    });
  }

  /** What the engine does with a dispatch command: mark the steps sent with their attempt. */
  dispatch(cmd: RunCommand): string[] {
    if (cmd.kind !== "dispatch") throw new Error(`expected dispatch, got ${JSON.stringify(cmd)}`);
    const ids: string[] = [];
    for (const g of cmd.groups) {
      for (const id of g.stepIds) {
        this.rows.set(id, { ...this.row(id), status: "dispatched", attempts: g.attempt });
        ids.push(id);
      }
    }
    return ids;
  }

  result(id: string, kind: Kind, opts: Parameters<typeof toolResult>[3] = {}) {
    this.tick();
    const step = this.step(id);
    const out = applyResult(
      step,
      this.row(id),
      toolResult(step, this.row(id).attempts, kind, opts),
      {
        now: this.now,
        nodeOnline: this.nodeOnline,
        cleanup: cleanupStepIds(this.steps).has(id),
      },
    );
    this.rows.set(id, out.row);
    return out.effect;
  }

  /** What the engine does with begin_compensation. */
  compensate(cmd: RunCommand): void {
    if (cmd.kind !== "begin_compensation")
      throw new Error(`expected compensation, got ${cmd.kind}`);
    this.run = {
      ...this.run,
      phase: "compensating",
      compensationReason: cmd.reason,
      failureReason: cmd.reason === "rollback" ? cmd.detail : null,
    };
  }

  /** Dispatch and succeed everything until the command is not a dispatch. */
  succeedAll(except: ReadonlySet<string> = new Set()): RunCommand {
    for (let i = 0; i < 40; i++) {
      const cmd = this.next();
      if (cmd.kind !== "dispatch") return cmd;
      for (const id of this.dispatch(cmd)) if (!except.has(id)) this.result(id, "success");
    }
    throw new Error("no progress");
  }
}

describe("backoff and cleanup", () => {
  it("backs off 2^attempt seconds, at most 30", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(backoffSec)).toEqual([2, 2, 4, 8, 16, 30, 30]);
  });

  it("treats only the old-version stops after the last switch as cleanup", () => {
    expect([...cleanupStepIds(canarySteps())].sort()).toEqual(["s09", "s10"]);
    expect([...cleanupStepIds(canarySteps("blue_green"))].length).toBeGreaterThan(0);
  });
});

describe("decideNext: forward", () => {
  it("dispatches the steps without dependencies first, as attempt 1", () => {
    const sim = new Sim();
    expect(sim.next()).toEqual({
      kind: "dispatch",
      groups: [{ stepIds: ["s01", "s02"], attempt: 1 }],
    });
  });

  it.each(["creating", "queued", "scheduled"] as const)(
    "waits for the fleet's go-ahead while the run is %s",
    (fleetStatus) => {
      const sim = new Sim();
      sim.run = { ...sim.run, fleetStatus };
      expect(sim.next()).toMatchObject({ kind: "wait", reason: "waiting for the fleet" });
    },
  );

  it("waits while steps are in flight and runs dependents once their deps succeed", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    expect(sim.next()).toMatchObject({ kind: "wait", reason: "steps in flight", until: null });
    expect(sim.result("s01", "success")).toBe("succeeded");
    expect(sim.next()).toMatchObject({ kind: "wait" });
    expect(sim.result("s02", "success")).toBe("succeeded");
    expect(sim.next()).toEqual({ kind: "dispatch", groups: [{ stepIds: ["s03"], attempt: 1 }] });
  });

  it("closes succeeded when every forward step succeeded, never running compensations", () => {
    const sim = new Sim();
    expect(sim.succeedAll()).toEqual({
      kind: "close",
      outcome: "succeeded",
      reason: "Every step succeeded.",
      outcomeCertain: true,
      alert: false,
    });
    for (const s of sim.steps.filter((x) => x.phase === "compensate")) {
      expect(sim.row(s.stepId).status).toBe("pending");
    }
  });

  it("retries a transient failure after a bounded backoff, with the next attempt number", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    expect(sim.result("s01", "transient", { code: "PULL_FAILED" })).toBe("retry");
    const r = sim.row("s01");
    expect(r).toMatchObject({ status: "failed", final: false, attempts: 1 });
    expect(Date.parse(r.retryAt ?? "") - sim.now.getTime()).toBe(2000);
    sim.result("s02", "success");
    expect(sim.next()).toEqual({ kind: "wait", reason: "retry pending", until: r.retryAt });
    sim.tick(2);
    expect(sim.next()).toEqual({ kind: "dispatch", groups: [{ stepIds: ["s01"], attempt: 2 }] });
  });

  it("ignores stale and repeated results", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    sim.result("s01", "transient");
    const before = sim.row("s01");
    // A late copy of attempt 1 after the retry was sent as attempt 2.
    sim.rows.set("s01", { ...before, status: "dispatched", attempts: 2 });
    const step = sim.step("s01");
    const late = applyResult(step, sim.row("s01"), toolResult(step, 1, "success"), {
      now: sim.now,
      nodeOnline: true,
      cleanup: false,
    });
    expect(late.effect).toBe("stale");
    expect(sim.result("s01", "success")).toBe("succeeded");
    const again = applyResult(step, sim.row("s01"), toolResult(step, 2, "permanent"), {
      now: sim.now,
      nodeOnline: true,
      cleanup: false,
    });
    expect(again).toEqual({ row: sim.row("s01"), effect: "stale" });
    // A result for a step that was never sent is stale too.
    const never = applyResult(
      sim.step("s05"),
      sim.row("s05"),
      toolResult(sim.step("s05"), 0 + 1, "success"),
      {
        now: sim.now,
        nodeOnline: true,
        cleanup: false,
      },
    );
    expect(never.effect).toBe("stale");
  });

  it("rolls back once retries are used up", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s03"]));
    expect(sim.row("s03").status).toBe("dispatched");
    expect(sim.result("s03", "transient", { code: "START_FAILED" })).toBe("retry");
    sim.tick(10);
    expect(sim.dispatch(sim.next())).toEqual(["s03"]);
    expect(sim.row("s03").attempts).toBe(2);
    expect(sim.result("s03", "transient", { code: "START_FAILED" })).toBe("failed");
    expect(sim.next()).toEqual({
      kind: "begin_compensation",
      reason: "rollback",
      detail: expect.stringContaining("it failed with START_FAILED"),
    });
  });

  it("starts the rollback on a permanent failure", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    expect(sim.result("s01", "permanent", { code: "DIGEST_MISMATCH" })).toBe("failed");
    expect(sim.next()).toMatchObject({ kind: "begin_compensation", reason: "rollback" });
  });

  it("retries an uncertain idempotent step once when its node is online", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s03"]));
    expect(sim.result("s03", "uncertain")).toBe("retry");
    expect(sim.row("s03")).toMatchObject({ uncertainRetries: 1, applied: "unknown", final: false });
    sim.tick(10);
    sim.dispatch(sim.next());
    // The second uncertain result is final: roll back, treating the step as applied.
    expect(sim.result("s03", "uncertain")).toBe("uncertain");
    expect(sim.next()).toMatchObject({
      kind: "begin_compensation",
      reason: "rollback",
      detail: expect.stringContaining("its result is unknown"),
    });
  });

  it("does not retry an uncertain step whose node is offline", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s03"]));
    sim.nodeOnline = false;
    expect(sim.result("s03", "uncertain", { code: "NODE_OFFLINE" })).toBe("uncertain");
    expect(sim.row("s03")).toMatchObject({ final: true, applied: "unknown" });
  });

  it("stops at once and alerts on a policy violation, running nothing more", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    expect(sim.result("s01", "policy", { code: "NOT_ALLOWED" })).toBe("policy_violation");
    expect(sim.next()).toEqual({
      kind: "close",
      outcome: "failed",
      reason: expect.stringContaining("NOT_ALLOWED"),
      outcomeCertain: true,
      alert: true,
    });
  });

  it("keeps a failed cleanup stop as a warning and still succeeds", () => {
    const sim = new Sim();
    const cmd = sim.succeedAll(new Set(["s09"]));
    expect(cmd.kind).toBe("wait");
    expect(sim.result("s09", "permanent", { code: "STOP_FAILED" })).toBe("warning");
    expect(sim.next()).toEqual({
      kind: "close",
      outcome: "succeeded",
      reason: expect.stringContaining("cleanup warning"),
      outcomeCertain: true,
      alert: false,
    });
  });

  it("begins cancel compensation when a cancel is requested", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    sim.cancelRequested = true;
    expect(sim.next()).toEqual({
      kind: "begin_compensation",
      reason: "cancel",
      detail: "Canceled on request.",
    });
  });
});

describe("decideNext: compensating", () => {
  it("undoes applied steps newest first, one at a time, then closes rolled_back", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s06"]));
    expect(sim.row("s05").status).toBe("succeeded");
    expect(sim.result("s06", "permanent", { code: "START_FAILED" })).toBe("failed");
    sim.compensate(sim.next());
    // s05 (switch A) finished after s03 (start A): its undo c05 goes first.
    expect(sim.next()).toEqual({ kind: "dispatch", groups: [{ stepIds: ["c05"], attempt: 1 }] });
    sim.dispatch(sim.next());
    expect(sim.next()).toMatchObject({ kind: "wait", reason: "compensation in flight" });
    sim.result("c05", "success");
    expect(sim.next()).toEqual({ kind: "dispatch", groups: [{ stepIds: ["c03"], attempt: 1 }] });
    sim.dispatch(sim.next());
    sim.result("c03", "success");
    expect(sim.row("c06").status).toBe("pending");
    expect(sim.next()).toEqual({
      kind: "close",
      outcome: "rolled_back",
      reason: expect.stringMatching(/START_FAILED.*Rolled back\.$/),
      outcomeCertain: true,
      alert: false,
    });
  });

  it("waits for in-flight forward steps before undoing anything", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    sim.result("s01", "permanent", { code: "PULL_FAILED" });
    sim.compensate(sim.next());
    expect(sim.next()).toMatchObject({ kind: "wait", reason: "forward steps still in flight" });
    sim.result("s02", "success");
    // Only a pull applied; pulls have nothing to undo, so the service never changed.
    expect(sim.next()).toEqual({
      kind: "close",
      outcome: "failed",
      reason: expect.stringContaining("PULL_FAILED"),
      outcomeCertain: true,
      alert: false,
    });
  });

  it("closes failed with the reason when nothing applied", () => {
    const sim = new Sim();
    sim.dispatch(sim.next());
    sim.result("s01", "permanent", { code: "PULL_FAILED" });
    sim.result("s02", "permanent", { code: "PULL_FAILED" });
    sim.compensate(sim.next());
    expect(sim.next()).toMatchObject({ kind: "close", outcome: "failed", outcomeCertain: true });
  });

  it("retries a transient compensation failure with backoff", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s04"]));
    sim.result("s04", "permanent", { code: "HEALTH_CHECK_FAILED" });
    sim.compensate(sim.next());
    sim.dispatch(sim.next());
    expect(sim.result("c03", "transient", { code: "STOP_FAILED" })).toBe("retry");
    expect(sim.next()).toMatchObject({ kind: "wait", reason: "compensation retry pending" });
    sim.tick(5);
    expect(sim.next()).toEqual({ kind: "dispatch", groups: [{ stepIds: ["c03"], attempt: 2 }] });
  });

  it("closes failed with outcome uncertain when a compensation's result is unknown", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s06"]));
    sim.result("s06", "permanent");
    sim.compensate(sim.next());
    sim.dispatch(sim.next());
    sim.nodeOnline = false;
    expect(sim.result("c05", "uncertain", { code: "TRAFFIC_STATE_UNKNOWN" })).toBe("uncertain");
    expect(sim.next()).toEqual({
      kind: "close",
      outcome: "failed",
      reason: expect.stringContaining("traffic state unknown"),
      outcomeCertain: false,
      alert: true,
    });
  });

  it("closes failed and alerts when a compensation fails for good", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s04"]));
    sim.result("s04", "permanent", { code: "HEALTH_CHECK_FAILED" });
    sim.compensate(sim.next());
    sim.dispatch(sim.next());
    sim.result("c03", "permanent", { code: "STOP_FAILED" });
    expect(sim.next()).toMatchObject({
      kind: "close",
      outcome: "failed",
      reason: expect.stringContaining("manual check"),
      outcomeCertain: false,
      alert: true,
    });
  });

  it("undoes what applied and closes canceled after a cancel", () => {
    const sim = new Sim();
    sim.succeedAll(new Set(["s04"]));
    sim.cancelRequested = true;
    sim.compensate(sim.next());
    expect(sim.next()).toMatchObject({ kind: "wait", reason: "forward steps still in flight" });
    sim.result("s04", "canceled", { code: "CANCELED" });
    sim.dispatch(sim.next());
    sim.result("c03", "success");
    expect(sim.next()).toEqual({
      kind: "close",
      outcome: "canceled",
      reason: "Canceled on request; 1 step undone.",
      outcomeCertain: true,
      alert: false,
    });
  });

  it("closes canceled straight away when nothing applied", () => {
    const sim = new Sim();
    sim.cancelRequested = true;
    sim.compensate(sim.next());
    expect(sim.next()).toMatchObject({
      kind: "close",
      outcome: "canceled",
      reason: "Canceled on request.",
    });
  });

  it("waits while closing or closed", () => {
    const sim = new Sim();
    sim.run = { ...sim.run, phase: "closing" };
    expect(sim.next()).toEqual({ kind: "wait", reason: "closing", until: null });
    sim.run = { ...sim.run, phase: "closed" };
    expect(sim.next().kind).toBe("wait");
  });
});
