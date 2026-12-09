// D16: the orchestrator alone decides what happens after every step attempt. The fleet reports
// facts (ToolResult); these two pure functions turn them into the next command, following the
// table "What the orchestrator does with each ToolResult" in packages/contracts/README.md:
//   success → next steps; transient → bounded retry; permanent → roll back; uncertain → one retry
//   when idempotent and the node is online, else roll back treating it as applied;
//   policy_violation → stop; canceled → compensate and close canceled; cleanup stop → warning.
import type { Step, ToolResult } from "@nexus/contracts";
import type { RunRow, RunStepRow } from "./types.js";

export const MAX_BACKOFF_SEC = 30;

/** Wait before the next attempt after `attempt` failed: 2^attempt seconds, at most 30. */
export const backoffSec = (attempt: number): number =>
  Math.min(2 ** Math.max(1, attempt), MAX_BACKOFF_SEC);

/** Forward stop steps after the last switch_traffic: their failure is a warning, not a rollback. */
export function cleanupStepIds(steps: readonly Step[]): Set<string> {
  const forward = steps.filter((s) => s.phase === "forward");
  const lastSwitch = forward.reduce(
    (max, s, i) => (s.kind === "switch_traffic" ? Math.max(max, i) : max),
    -1,
  );
  const out = new Set<string>();
  if (lastSwitch < 0) return out;
  forward.forEach((s, i) => {
    if (s.kind === "stop" && i > lastSwitch) out.add(s.stepId);
  });
  return out;
}

export type ResultEffect =
  | "succeeded"
  | "retry"
  | "failed"
  | "warning"
  | "uncertain"
  | "policy_violation"
  | "canceled"
  | "stale";

const IN_FLIGHT = new Set(["dispatched", "running"]);
export const isInFlight = (r: RunStepRow): boolean => IN_FLIGHT.has(r.status);

function mergeApplied(
  prior: RunStepRow["applied"],
  next: ToolResult["sideEffects"]["applied"],
): RunStepRow["applied"] {
  if (prior === "yes" || next === "yes") return "yes";
  if (prior === "unknown" || next === "unknown") return "unknown";
  return "no";
}

export interface ApplyContext {
  now: Date;
  /** False when the step's node is known to be offline (node.offline or NODE_OFFLINE). */
  nodeOnline: boolean;
  cleanup: boolean;
}

/** Folds one ToolResult into its step's row. Pure; a stale or repeated result changes nothing. */
export function applyResult(
  step: Step,
  row: RunStepRow,
  result: ToolResult,
  ctx: ApplyContext,
): { row: RunStepRow; effect: ResultEffect } {
  if (row.final || result.correlation.attempt !== row.attempts || row.status === "pending") {
    return { row, effect: "stale" };
  }
  const at = ctx.now.toISOString();
  const base: RunStepRow = {
    ...row,
    executionId: result.executionId,
    errorCode: result.error?.code ?? null,
    classification: result.classification,
    startedAt: row.startedAt ?? result.startedAt,
    retryAt: null,
  };
  const retry = (extra: Partial<RunStepRow> = {}): { row: RunStepRow; effect: ResultEffect } => ({
    row: {
      ...base,
      ...extra,
      status:
        result.status === "timed_out"
          ? "timed_out"
          : result.status === "unknown"
            ? "unknown"
            : "failed",
      final: false,
      retryAt: new Date(ctx.now.getTime() + backoffSec(row.attempts) * 1000).toISOString(),
    },
    effect: "retry",
  });
  const final = (
    status: RunStepRow["status"],
    effect: ResultEffect,
    applied: RunStepRow["applied"],
  ) => ({
    row: { ...base, status, applied, final: true, finishedAt: at, warning: effect === "warning" },
    effect,
  });

  switch (result.classification) {
    case "success":
      return final("succeeded", "succeeded", "yes");
    case "transient_failure": {
      const applied = mergeApplied(row.applied, result.sideEffects.applied);
      if (result.retryable && row.attempts < step.maxAttempts) return retry({ applied });
      return final(
        result.status === "rejected" ? "rejected" : "failed",
        ctx.cleanup ? "warning" : "failed",
        applied,
      );
    }
    case "permanent_failure": {
      const applied = mergeApplied(row.applied, result.sideEffects.applied);
      if (result.status === "canceled") return final("canceled", "canceled", applied);
      return final("failed", ctx.cleanup ? "warning" : "failed", applied);
    }
    case "uncertain": {
      // Unknown side effects count as applied (README: applied is unknown for every uncertain result).
      const applied = mergeApplied(row.applied, "unknown");
      if (
        step.idempotent &&
        ctx.nodeOnline &&
        row.uncertainRetries === 0 &&
        row.attempts < step.maxAttempts
      ) {
        return retry({ applied, uncertainRetries: row.uncertainRetries + 1 });
      }
      const status = result.status === "timed_out" ? "timed_out" : "unknown";
      return final(status, ctx.cleanup ? "warning" : "uncertain", applied);
    }
    case "policy_violation":
      return final(
        "rejected",
        "policy_violation",
        mergeApplied(row.applied, result.sideEffects.applied),
      );
  }
}

export type RunCommand =
  | { kind: "wait"; reason: string; until: string | null }
  | { kind: "dispatch"; groups: { stepIds: string[]; attempt: number }[] }
  | { kind: "begin_compensation"; reason: "rollback" | "cancel"; detail: string }
  | {
      kind: "close";
      outcome: "succeeded" | "failed" | "rolled_back" | "canceled";
      reason: string;
      outcomeCertain: boolean;
      alert: boolean;
    };

export interface DecideInput {
  run: Pick<RunRow, "phase" | "compensationReason" | "failureReason" | "fleetStatus">;
  steps: readonly Step[];
  rows: ReadonlyMap<string, RunStepRow>;
  cancelRequested: boolean;
  now: Date;
}

const label = (s: Step) => s.label.replace(/\.$/, "");

/** The next command for a run, from its whole state. Pure and repeatable. */
export function decideNext(input: DecideInput): RunCommand {
  const { run, steps, rows, now } = input;
  if (run.phase === "closing" || run.phase === "closed") {
    return { kind: "wait", reason: "closing", until: null };
  }
  const row = (s: Step): RunStepRow => {
    const r = rows.get(s.stepId);
    if (!r) throw new Error(`no state for step ${s.stepId}`);
    return r;
  };
  const forward = steps.filter((s) => s.phase === "forward");
  const compensate = steps.filter((s) => s.phase === "compensate");

  // A node refused a job: stop at once and say so (README: policy_violation).
  const refused = steps.find((s) => row(s).final && row(s).classification === "policy_violation");
  if (refused) {
    return {
      kind: "close",
      outcome: "failed",
      reason: `A node refused the job for "${label(refused)}" (${row(refused).errorCode ?? "NOT_ALLOWED"}). Nothing more was run.`,
      outcomeCertain: true,
      alert: true,
    };
  }

  // Dispatching needs the fleet's go-ahead (run.ready) unless the run is already active.
  const fleetLive =
    run.fleetStatus === "ready" || run.fleetStatus === "active" || run.fleetStatus === "canceling";

  if (run.phase === "forward") {
    if (input.cancelRequested) {
      return { kind: "begin_compensation", reason: "cancel", detail: "Canceled on request." };
    }
    const failed = forward.find(
      (s) => row(s).final && !row(s).warning && row(s).status !== "succeeded",
    );
    if (failed) {
      const r = row(failed);
      const why =
        r.classification === "uncertain"
          ? "its result is unknown"
          : r.errorCode
            ? `it failed with ${r.errorCode}`
            : `it ended ${r.status}`;
      return {
        kind: "begin_compensation",
        reason: "rollback",
        detail: `"${label(failed)}" did not succeed: ${why}.`,
      };
    }
    if (forward.every((s) => row(s).final && (row(s).status === "succeeded" || row(s).warning))) {
      const warnings = forward.filter((s) => row(s).warning);
      return {
        kind: "close",
        outcome: "succeeded",
        reason:
          warnings.length === 0
            ? "Every step succeeded."
            : `Every step succeeded; cleanup warning: ${warnings.map(label).join("; ")}.`,
        outcomeCertain: true,
        alert: false,
      };
    }
    if (!fleetLive) return { kind: "wait", reason: "waiting for the fleet", until: null };

    const done = (id: string) => {
      const r = rows.get(id);
      return !!r && r.final && (r.status === "succeeded" || r.warning);
    };
    const firsts = forward
      .filter((s) => row(s).status === "pending" && s.dependsOn.every(done))
      .map((s) => s.stepId);
    const groups: { stepIds: string[]; attempt: number }[] = [];
    if (firsts.length > 0) groups.push({ stepIds: firsts, attempt: 1 });
    let nextRetry: string | null = null;
    for (const s of forward) {
      const r = row(s);
      if (r.final || isInFlight(r) || r.status === "pending" || !r.retryAt) continue;
      if (Date.parse(r.retryAt) <= now.getTime()) {
        const attempt = r.attempts + 1;
        const g = groups.find((x) => x.attempt === attempt);
        if (g) g.stepIds.push(s.stepId);
        else groups.push({ stepIds: [s.stepId], attempt });
      } else if (nextRetry === null || r.retryAt < nextRetry) {
        nextRetry = r.retryAt;
      }
    }
    if (groups.length > 0) return { kind: "dispatch", groups: chunk(groups) };
    return {
      kind: "wait",
      reason: nextRetry ? "retry pending" : "steps in flight",
      until: nextRetry,
    };
  }

  // Compensating: let in-flight forward steps finish, then undo what applied, newest first.
  if (forward.some((s) => isInFlight(row(s)))) {
    return { kind: "wait", reason: "forward steps still in flight", until: null };
  }
  const applied = forward
    .filter((s) => row(s).applied !== "no")
    .sort((a, b) => {
      const fa = row(a).finishedAt ?? "";
      const fb = row(b).finishedAt ?? "";
      if (fa !== fb) return fa < fb ? 1 : -1;
      return a.stepId < b.stepId ? 1 : -1;
    });
  const undo = applied
    .map((s) => compensate.find((c) => c.compensates === s.stepId))
    .filter((c): c is Step => c !== undefined);
  for (const c of undo) {
    const r = row(c);
    if (r.status === "succeeded") continue;
    if (isInFlight(r)) return { kind: "wait", reason: "compensation in flight", until: null };
    if (r.final) {
      const unknown = r.classification === "uncertain";
      return {
        kind: "close",
        outcome: "failed",
        reason: unknown
          ? `Couldn't confirm "${label(c)}": traffic state unknown. Check the service before retrying.`
          : `Couldn't undo "${label(c)}" (${r.errorCode ?? r.status}). The service needs a manual check.`,
        outcomeCertain: false,
        alert: true,
      };
    }
    if (!fleetLive) return { kind: "wait", reason: "waiting for the fleet", until: null };
    if (r.status === "pending")
      return { kind: "dispatch", groups: [{ stepIds: [c.stepId], attempt: 1 }] };
    if (r.retryAt && Date.parse(r.retryAt) > now.getTime()) {
      return { kind: "wait", reason: "compensation retry pending", until: r.retryAt };
    }
    return { kind: "dispatch", groups: [{ stepIds: [c.stepId], attempt: r.attempts + 1 }] };
  }
  if (run.compensationReason === "cancel") {
    return {
      kind: "close",
      outcome: "canceled",
      reason:
        undo.length > 0
          ? `Canceled on request; ${undo.length} step${undo.length === 1 ? "" : "s"} undone.`
          : "Canceled on request.",
      outcomeCertain: true,
      alert: false,
    };
  }
  const why = run.failureReason ?? "A step failed.";
  // Nothing to undo (only pulls, or nothing applied at all): the service never changed.
  return undo.length > 0
    ? {
        kind: "close",
        outcome: "rolled_back",
        reason: `${why} Rolled back.`,
        outcomeCertain: true,
        alert: false,
      }
    : { kind: "close", outcome: "failed", reason: why, outcomeCertain: true, alert: false };
}

/** The fleet takes at most 20 steps per dispatch. */
function chunk(groups: { stepIds: string[]; attempt: number }[]) {
  const out: { stepIds: string[]; attempt: number }[] = [];
  for (const g of groups) {
    for (let i = 0; i < g.stepIds.length; i += 20) {
      out.push({ stepIds: g.stepIds.slice(i, i + 20), attempt: g.attempt });
    }
  }
  return out;
}
