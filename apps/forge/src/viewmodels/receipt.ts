// Receipt (C10) → the receipt viewer. Every field is plain text; nothing is parsed as Markdown or
// HTML, and links are kept only when they can't run script.
import type { Invocation, Receipt } from "@nexus/contracts";
import { describeAction, type ReasonView, reasonView, safeUrl } from "./common";
import {
  DASH,
  formatCarbon,
  formatDateTime,
  formatDuration,
  formatEnergy,
  formatMoney,
  plural,
  shortHash,
  type TimeOptions,
} from "./format";
import {
  type Label,
  outcomeLabel,
  placementModeText,
  riskLabel,
  stepKindText,
  stepStatusLabel,
  verdictLabel,
} from "./labels";

export interface ReceiptStepRow {
  stepId: string;
  label: string;
  kind: string;
  phase: "Forward" | "Rollback";
  nodeId: string;
  status: Label;
  attempts: string;
  errorCode: string | null;
}

export interface Figure {
  label: string;
  value: string;
}

export interface EngineRow {
  label: string;
  value: string;
  /** A local implementation (D23): rule planner, fixture context, replayed carbon, stub. */
  local: boolean;
}

export interface HashView {
  short: string;
  full: string;
}

export interface ReceiptView {
  receiptId: string;
  auditId: string;
  title: string;
  outcome: Label;
  outcomeCertain: boolean;
  uncertainNote: string | null;
  reason: string;
  sample: boolean;
  issueKey: string | null;
  requester: string;
  invocation: string;
  created: string;
  plan: { planId: string; hash: HashView; summary: string; actions: string[] } | null;
  policy: { verdict: Label; rule: string; risk: Label; reasons: ReasonView[] } | null;
  approvals: Array<{ by: string; decision: Label; via: string; at: string; note: string | null }>;
  placement: {
    mode: string;
    region: string;
    nodes: string;
    start: string;
    reasons: ReasonView[];
    carbon: string;
  } | null;
  run: { runId: string; started: string; finished: string; steps: ReceiptStepRow[] } | null;
  estimates: Figure[];
  actuals: Figure[];
  sources: ReasonView[];
  engines: EngineRow[];
  ledger: {
    chainIndex: string;
    hash: HashView;
    prevHash: HashView | null;
    signature: { alg: string; keyId: string; sig: HashView } | null;
    signatureText: string;
  };
}

const INVOCATION: Record<Invocation, string> = {
  assign: "Assigned to NEXUS",
  mention: "Mentioned in a comment",
  transition: "Work item transition",
  chat: "Rovo chat",
  panel: "Issue panel",
  harness: "Test harness",
};

const VIA: Record<string, string> = {
  card: "Agent panel",
  panel: "Issue panel",
  auto: "Auto-approved",
  policy: "Policy",
};

/** Engine names that mark a local implementation, per D23. */
const LOCAL_ENGINE = /\b(replay|replayed|fixture|rule-planner|rules?|stub|fake|local|test)\b/i;

export function isLocalEngine(value: string): boolean {
  return LOCAL_ENGINE.test(value);
}

function hashView(hex: string): HashView {
  return { short: shortHash(hex, 12), full: hex };
}

function decisionLabel(decision: string): Label {
  if (decision === "approved") return { text: "Approved", appearance: "success" };
  if (decision === "rejected") return { text: "Rejected", appearance: "removed" };
  return { text: decision, appearance: "default" };
}

export function buildReceiptView(receipt: Receipt, opts: TimeOptions): ReceiptView {
  const steps: ReceiptStepRow[] =
    receipt.run?.steps.map((s) => ({
      stepId: s.stepId,
      label: s.label,
      kind: stepKindText(s.kind),
      phase: s.phase === "compensate" ? "Rollback" : "Forward",
      nodeId: s.nodeId,
      status: stepStatusLabel(s.status),
      attempts: plural(s.attempts, "attempt"),
      errorCode: s.errorCode,
    })) ?? [];

  const est = receipt.estimates;
  const act = receipt.actuals;
  const p = receipt.placement;

  return {
    receiptId: receipt.receiptId,
    auditId: receipt.auditId,
    title: `Receipt ${receipt.auditId}`,
    outcome: outcomeLabel(receipt.outcome),
    outcomeCertain: receipt.outcomeCertain,
    uncertainNote: receipt.outcomeCertain
      ? null
      : "NEXUS couldn't confirm the final state, so check the service before relying on this outcome.",
    reason: receipt.reason,
    sample: receipt.sample,
    issueKey: receipt.issueKey,
    requester: receipt.requester.accountId,
    invocation: INVOCATION[receipt.invocation] ?? receipt.invocation,
    created: formatDateTime(receipt.createdAt, opts),
    plan: receipt.plan
      ? {
          planId: receipt.plan.planId,
          hash: hashView(receipt.plan.planHash),
          summary: receipt.plan.summary,
          actions: receipt.plan.actions.map(describeAction),
        }
      : null,
    policy: receipt.policy
      ? {
          verdict: verdictLabel(receipt.policy.verdict),
          rule: receipt.policy.rule,
          risk: riskLabel(receipt.policy.risk),
          reasons: receipt.policy.reasons.map(reasonView),
        }
      : null,
    approvals: receipt.approvals.map((a) => ({
      by: a.by,
      decision: decisionLabel(a.decision),
      via: VIA[a.via] ?? a.via,
      at: formatDateTime(a.at, opts),
      note: a.note,
    })),
    placement: p
      ? {
          mode: placementModeText(p.mode),
          region: p.region,
          nodes: p.nodeIds.length > 0 ? p.nodeIds.join(", ") : DASH,
          start: formatDateTime(p.notBefore, opts),
          reasons: p.reasons.map(reasonView),
          carbon: p.carbon.available
            ? `${p.carbon.source}${p.carbon.replay ? " (replayed data)" : ""}${
                p.carbon.stale ? " (stale)" : ""
              }, as of ${formatDateTime(p.carbon.fetchedAt, opts)}`
            : "No carbon data was available.",
        }
      : null,
    run: receipt.run
      ? {
          runId: receipt.run.runId,
          started: formatDateTime(receipt.run.startedAt, opts),
          finished: formatDateTime(receipt.run.finishedAt, opts),
          steps,
        }
      : null,
    estimates: est
      ? [
          { label: "Duration", value: formatDuration(est.wallSec) },
          { label: "Energy", value: formatEnergy(est.energy_kWh) },
          { label: "Carbon (estimate)", value: formatCarbon(est.est_gCO2e) },
          { label: "Cost", value: formatMoney(est.cost) },
        ]
      : [],
    actuals: act
      ? [
          { label: "Duration", value: formatDuration(act.wallSec) },
          { label: "CPU time", value: formatDuration(act.cpuSec) },
          { label: "Energy", value: formatEnergy(act.energy_kWh) },
          { label: "Carbon (estimate)", value: formatCarbon(act.gCO2e) },
        ]
      : [],
    sources: receipt.sources.map((s) => ({
      text: s.title,
      sourceTitle: s.title,
      sourceUrl: safeUrl(s.url),
    })),
    engines: [
      { label: "Planner", value: receipt.engines.planner },
      { label: "Context", value: receipt.engines.context },
      { label: "Carbon", value: receipt.engines.carbon },
    ].map((e) => ({ ...e, local: isLocalEngine(e.value) })),
    ledger: {
      chainIndex: receipt.sample ? "Not in the ledger (sample)" : String(receipt.chainIndex),
      hash: hashView(receipt.hash),
      prevHash: receipt.prevHash ? hashView(receipt.prevHash) : null,
      signature: receipt.signature
        ? {
            alg: receipt.signature.alg,
            keyId: receipt.signature.keyId,
            sig: { short: shortHash(receipt.signature.sig, 16), full: receipt.signature.sig },
          }
        : null,
      signatureText: receipt.signature
        ? `Signed with ${receipt.signature.alg}, key ${receipt.signature.keyId}`
        : "Not signed",
    },
  };
}
