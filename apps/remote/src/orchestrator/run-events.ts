// Folds the fleet's run events (C8 webhook) into the run and its steps, in seq order. Pure: the
// engine persists the result in one transaction. Events past a gap wait for the missing one.
import type { RunEvent, StatusLine, Step } from "@nexus/contracts";
import { applyResult } from "./next-action.js";
import type { RunRow, RunStepRow } from "./types.js";

export interface FoldInput {
  run: RunRow;
  rows: ReadonlyMap<string, RunStepRow>;
  steps: ReadonlyMap<string, Step>;
  cleanup: ReadonlySet<string>;
  events: readonly RunEvent[];
  now: Date;
  nodeName?: (nodeId: string) => string;
}

export interface FoldOutput {
  run: RunRow;
  rows: Map<string, RunStepRow>;
  /** Step IDs whose rows changed. */
  changed: Set<string>;
  lines: StatusLine[];
  lastSeq: number;
}

const strip = (s: string) => s.replace(/\.$/, "");

export function foldRunEvents(input: FoldInput): FoldOutput {
  const run: RunRow = {
    ...input.run,
    warnings: [...input.run.warnings],
    offlineNodes: [...input.run.offlineNodes],
  };
  const rows = new Map(input.rows);
  const changed = new Set<string>();
  const lines: StatusLine[] = [];
  const name = input.nodeName ?? ((id: string) => id);
  let lastSeq = run.lastSeq;

  for (const ev of input.events) {
    if (ev.seq <= lastSeq) continue;
    if (ev.seq !== lastSeq + 1) break; // a gap: wait for the missing event
    lastSeq = ev.seq;
    const at = ev.at;
    const step = ev.stepId ? input.steps.get(ev.stepId) : undefined;
    const row = ev.stepId ? rows.get(ev.stepId) : undefined;
    switch (ev.type) {
      case "run.queued": {
        const position = ev.position ?? null;
        if (run.fleetStatus !== "queued" || run.queuePosition !== position) {
          lines.push({
            at,
            level: "info",
            text:
              position === null
                ? "Waiting for the fleet to start the run."
                : `Waiting for another run to finish first (position ${position}).`,
          });
        }
        run.fleetStatus = "queued";
        run.queuePosition = position;
        break;
      }
      case "run.scheduled":
        run.fleetStatus = "scheduled";
        run.queuePosition = null;
        break;
      case "run.ready":
        if (run.fleetStatus !== "active") run.fleetStatus = "ready";
        run.queuePosition = null;
        break;
      case "step.dispatched":
        break;
      case "step.started":
        if (step && row && row.status === "dispatched" && !row.final) {
          rows.set(step.stepId, { ...row, status: "running", startedAt: row.startedAt ?? at });
          changed.add(step.stepId);
          lines.push({ at, level: "info", text: step.label, stepId: step.stepId });
        }
        if (run.fleetStatus === "ready") run.fleetStatus = "active";
        run.startedAt = run.startedAt ?? at;
        break;
      case "step.log":
        break; // logs stay on the fleet; receipts and status lines never carry them (E8.3)
      case "step.result": {
        const result = ev.result;
        if (!step || !row || !result) break;
        if (result.correlation.runId !== run.runId || result.correlation.stepId !== step.stepId) {
          break;
        }
        const { row: next, effect } = applyResult(step, row, result, {
          now: input.now,
          nodeOnline: !run.offlineNodes.includes(step.nodeId),
          cleanup: input.cleanup.has(step.stepId),
        });
        if (effect === "stale") break;
        rows.set(step.stepId, next);
        changed.add(step.stepId);
        run.cpuMs += result.metrics.cpuMs;
        run.startedAt = run.startedAt ?? result.startedAt ?? at;
        const l = strip(step.label);
        const code = result.error?.code ?? next.errorCode ?? next.status;
        switch (effect) {
          case "succeeded":
            lines.push({ at, level: "success", text: `Done: ${l}.`, stepId: step.stepId });
            break;
          case "retry":
            lines.push({
              at,
              level: "warning",
              text: `${l} failed (${code}); trying again.`,
              stepId: step.stepId,
            });
            break;
          case "warning":
            run.warnings.push(`${l} (${code})`);
            lines.push({
              at,
              level: "warning",
              text: `Cleanup step "${l}" failed (${code}); the change itself stands.`,
              stepId: step.stepId,
            });
            break;
          case "uncertain":
            lines.push({
              at,
              level: "warning",
              text: `Couldn't confirm "${l}" (${code}).`,
              stepId: step.stepId,
            });
            break;
          case "canceled":
            lines.push({ at, level: "info", text: `Stopped: ${l}.`, stepId: step.stepId });
            break;
          case "policy_violation":
            lines.push({
              at,
              level: "error",
              text: `A node refused the job for "${l}" (${code}).`,
              stepId: step.stepId,
            });
            break;
          default:
            lines.push({
              at,
              level: "error",
              text: `${l} failed (${code}).`,
              stepId: step.stepId,
            });
        }
        break;
      }
      case "node.offline":
        if (ev.nodeId && !run.offlineNodes.includes(ev.nodeId)) {
          run.offlineNodes.push(ev.nodeId);
          lines.push({ at, level: "warning", text: `Node ${name(ev.nodeId)} went offline.` });
        }
        break;
      case "run.canceling":
        if (run.fleetStatus !== "closed") run.fleetStatus = "canceling";
        break;
      case "run.closed":
        run.fleetStatus = "closed";
        break;
    }
  }
  return { run, rows, changed, lines, lastSeq };
}
