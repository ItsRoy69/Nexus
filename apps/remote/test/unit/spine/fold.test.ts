// Run events fold in seq order: duplicates are ignored, gaps wait, stale results change nothing.
import type { RunEvent, Step } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { cleanupStepIds } from "../../../src/orchestrator/next-action.js";
import { foldRunEvents } from "../../../src/orchestrator/run-events.js";
import type { RunRow, RunStepRow } from "../../../src/orchestrator/types.js";
import { canarySteps, NODE_A, pendingRows, runRow, toolResult } from "./fixtures.js";

const steps = canarySteps();
const byId = new Map(steps.map((s) => [s.stepId, s]));
const step = (id: string) => byId.get(id) as Step;
const NOW = new Date("2026-12-08T10:00:10Z");

const ev = (seq: number, type: RunEvent["type"], extra: Partial<RunEvent> = {}): RunEvent => ({
  runId: "run_1",
  siteId: "site-1",
  taskId: "tsk_1",
  seq,
  type,
  at: `2026-12-08T10:00:0${Math.min(seq, 9)}Z`,
  ...extra,
});

function fold(
  events: RunEvent[],
  run: RunRow = runRow({ fleetStatus: "creating" }),
  rows?: Map<string, RunStepRow>,
) {
  const r = rows ?? pendingRows(steps);
  return foldRunEvents({
    run,
    rows: r,
    steps: byId,
    cleanup: cleanupStepIds(steps),
    events,
    now: NOW,
  });
}

function dispatched(ids: string[], attempt = 1): Map<string, RunStepRow> {
  const rows = pendingRows(steps);
  for (const id of ids)
    rows.set(id, { ...(rows.get(id) as RunStepRow), status: "dispatched", attempts: attempt });
  return rows;
}

describe("foldRunEvents", () => {
  it("tracks the fleet's run status and queue position", () => {
    const out = fold([ev(1, "run.queued", { position: 2 })]);
    expect(out.run).toMatchObject({ fleetStatus: "queued", queuePosition: 2 });
    expect(out.lines[0]?.text).toContain("position 2");
    expect(fold([ev(1, "run.scheduled")]).run.fleetStatus).toBe("scheduled");
    const ready = fold([ev(1, "run.queued", { position: 1 }), ev(2, "run.ready")]);
    expect(ready.run).toMatchObject({ fleetStatus: "ready", queuePosition: null });
    expect(ready.lastSeq).toBe(2);
  });

  it("ignores events already folded, and stops at a gap", () => {
    const run = runRow({ lastSeq: 3 });
    const out = fold([ev(2, "run.scheduled"), ev(3, "run.scheduled"), ev(5, "run.closed")], run);
    expect(out.lastSeq).toBe(3);
    expect(out.run.fleetStatus).toBe("ready");
    const filled = fold([ev(4, "run.canceling"), ev(5, "run.closed")], run);
    expect(filled.lastSeq).toBe(5);
    expect(filled.run.fleetStatus).toBe("closed");
  });

  it("folds step starts and results, with status lines and CPU time", () => {
    const rows = dispatched(["s01", "s02"]);
    const out = fold(
      [
        ev(1, "step.started", { stepId: "s01", nodeId: NODE_A }),
        ev(2, "step.result", { stepId: "s01", result: toolResult(step("s01"), 1, "success") }),
        ev(3, "step.log", { stepId: "s02", lines: ["SECRET=xyz"] }),
        ev(4, "step.result", {
          stepId: "s02",
          result: toolResult(step("s02"), 1, "transient", { code: "PULL_FAILED" }),
        }),
      ],
      runRow(),
      rows,
    );
    expect(out.rows.get("s01")).toMatchObject({ status: "succeeded", final: true });
    expect(out.rows.get("s02")).toMatchObject({ status: "failed", final: false });
    expect(out.run.fleetStatus).toBe("active");
    expect(out.run.cpuMs).toBe(200);
    expect([...out.changed].sort()).toEqual(["s01", "s02"]);
    expect(out.lines.map((l) => l.level)).toEqual(["info", "success", "warning"]);
    expect(JSON.stringify(out.lines)).not.toContain("SECRET");
  });

  it("ignores a repeated result and a result for another run or step", () => {
    const rows = dispatched(["s01"]);
    const good = toolResult(step("s01"), 1, "success");
    const out = fold(
      [
        ev(1, "step.result", {
          stepId: "s01",
          result: { ...good, correlation: { ...good.correlation, runId: "run_other" } },
        }),
        ev(2, "step.result", {
          stepId: "s01",
          result: { ...good, correlation: { ...good.correlation, stepId: "s02" } },
        }),
        ev(3, "step.result", { stepId: "s01", result: good }),
        ev(4, "step.result", { stepId: "s01", result: toolResult(step("s01"), 1, "permanent") }),
      ],
      runRow(),
      rows,
    );
    expect(out.rows.get("s01")?.status).toBe("succeeded");
    expect(out.lines).toHaveLength(1);
    expect(out.lastSeq).toBe(4);
  });

  it("marks nodes offline, so an uncertain step there is not retried", () => {
    const rows = dispatched(["s01"]);
    const out = fold(
      [
        ev(1, "node.offline", { nodeId: NODE_A }),
        ev(2, "step.result", {
          stepId: "s01",
          result: toolResult(step("s01"), 1, "uncertain", { code: "NODE_OFFLINE" }),
        }),
      ],
      runRow(),
      rows,
    );
    expect(out.run.offlineNodes).toEqual([NODE_A]);
    expect(out.rows.get("s01")).toMatchObject({ final: true, applied: "unknown" });
  });

  it("records a failed cleanup stop as a run warning", () => {
    const rows = dispatched(["s09"]);
    const out = fold(
      [
        ev(1, "step.result", {
          stepId: "s09",
          result: toolResult(step("s09"), 1, "permanent", { code: "STOP_FAILED" }),
        }),
      ],
      runRow(),
      rows,
    );
    expect(out.rows.get("s09")).toMatchObject({ warning: true, final: true });
    expect(out.run.warnings).toEqual([expect.stringContaining("STOP_FAILED")]);
  });

  it("does not mutate its input", () => {
    const run = runRow();
    const rows = dispatched(["s01"]);
    const before = JSON.stringify([run, [...rows]]);
    fold(
      [
        ev(1, "node.offline", { nodeId: NODE_A }),
        ev(2, "step.result", { stepId: "s01", result: toolResult(step("s01"), 1, "success") }),
      ],
      run,
      rows,
    );
    expect(JSON.stringify([run, [...rows]])).toBe(before);
  });
});
