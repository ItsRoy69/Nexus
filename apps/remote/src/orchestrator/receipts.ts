// The receipt draft for every finished request (D10, D21): what was asked, decided, approved, run
// and measured. The ledger adds IDs, chain, hash and signature. Pure.
import type { Approval, Step, WorkContext } from "@nexus/contracts";
import type { ReceiptDraft } from "../ports.js";
import type { PendingTerminal, PlanRow, RunRow, RunStepRow, TaskRow } from "./types.js";

export interface ReceiptInput {
  task: TaskRow;
  pending: PendingTerminal;
  plan: PlanRow | null;
  approvals: readonly Approval[];
  run: RunRow | null;
  rows: ReadonlyMap<string, RunStepRow>;
  context: WorkContext | null;
  engines: { planner: string; context: string; carbon: string };
}

const round = (n: number, digits = 6): number => {
  const f = 10 ** digits;
  return Number.isFinite(n) ? Math.round(n * f) / f : 0;
};

/** Measured energy: CPU seconds at each chosen node's dynamic power (max − idle), in kWh. */
export function measuredEnergyKWh(
  cpuSec: number,
  nodes: readonly { idleW: number; maxW: number }[],
): number {
  if (nodes.length === 0 || cpuSec <= 0) return 0;
  const dynamicW = nodes.reduce((s, n) => s + Math.max(0, n.maxW - n.idleW), 0) / nodes.length;
  return round((cpuSec * dynamicW) / 3_600_000);
}

function receiptSteps(steps: readonly Step[], rows: ReadonlyMap<string, RunStepRow>) {
  return steps.map((s) => {
    const row = rows.get(s.stepId);
    const status = !row || row.status === "pending" ? "skipped" : row.status;
    return {
      stepId: s.stepId,
      kind: s.kind,
      phase: s.phase,
      nodeId: s.nodeId,
      label: s.label,
      status,
      attempts: row?.attempts ?? 0,
      errorCode: row?.errorCode ?? null,
    };
  });
}

export function buildReceiptDraft(input: ReceiptInput): ReceiptDraft {
  const { task, pending, plan, run, context } = input;
  const p = plan?.plan ?? null;
  const placement = p?.placement ?? null;
  const chosen = p?.chosen ?? null;
  const projectKey = context?.issue.projectKey ?? task.issueKey?.split("-")[0] ?? null;

  let actuals: ReceiptDraft["actuals"] = null;
  if (run?.startedAt) {
    const end = run.finishedAt ?? run.updatedAt;
    const wallSec = round(Math.max(0, Date.parse(end) - Date.parse(run.startedAt)) / 1000, 3);
    const cpuSec = round(run.cpuMs / 1000, 3);
    const energy = measuredEnergyKWh(cpuSec, plan?.extras.nodes ?? []);
    const intensity = plan?.extras.intensity_gPerKWh ?? null;
    actuals = {
      cpuSec,
      wallSec,
      energy_kWh: energy,
      gCO2e: intensity === null ? null : round(energy * intensity),
    };
  }

  return {
    siteId: task.siteId,
    taskId: task.taskId,
    issueKey: task.issueKey,
    issueId: task.issueId ?? context?.issue.id ?? null,
    projectKey,
    outcome: pending.outcome,
    outcomeCertain: pending.outcomeCertain,
    reason: pending.reason,
    requester: { accountId: task.requesterId, accountType: task.requesterType },
    invocation: task.invocation,
    plan: p
      ? { planId: p.planId, planHash: p.planHash, actions: p.actions, summary: p.summary }
      : null,
    policy: p
      ? {
          verdict: p.policy.verdict,
          rule: p.policy.rule,
          risk: p.policy.risk,
          reasons: p.policy.reasons,
        }
      : null,
    approvals: input.approvals.map((a) => ({
      by: a.by,
      decision: a.decision,
      via: a.via,
      at: a.at,
      note: a.note,
    })),
    placement:
      placement?.feasible && chosen
        ? {
            mode: placement.mode,
            region: chosen.region,
            nodeIds: chosen.nodeIds,
            notBefore: chosen.notBefore,
            reasons: placement.reasons,
            carbon: placement.carbon,
          }
        : null,
    run: run
      ? {
          runId: run.runId,
          steps: receiptSteps(p?.steps ?? [], input.rows),
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        }
      : null,
    estimates: placement?.estimates
      ? {
          energy_kWh: placement.estimates.energy_kWh,
          est_gCO2e: placement.estimates.est_gCO2e,
          cost: placement.estimates.cost,
          wallSec: placement.estimates.wallSec,
        }
      : null,
    actuals,
    sources: context?.sources ?? [],
    engines: input.engines,
    sample: false,
  };
}
