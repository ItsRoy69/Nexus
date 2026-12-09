// Words and lozenge colours for every state the UI shows. One table per enum, so a state can't be
// shown two different ways on two screens.
import type {
  NodeInfo,
  Outcome,
  PlacementMode,
  PlanStatus,
  Risk,
  RunStatus,
  StepKind,
  StepStatus,
  TaskState,
  Verdict,
} from "@nexus/contracts";

/** The classic UI Kit Lozenge appearances (a subset of LozengeProps["appearance"]). */
export type Appearance = "default" | "inprogress" | "moved" | "new" | "removed" | "success";

export interface Label {
  text: string;
  appearance: Appearance;
}

const TASK_STATE: Record<TaskState, Label> = {
  received: { text: "Received", appearance: "inprogress" },
  reading: { text: "Reading", appearance: "inprogress" },
  planning: { text: "Planning", appearance: "inprogress" },
  clarifying: { text: "Needs an answer", appearance: "moved" },
  rejected: { text: "Rejected", appearance: "removed" },
  awaiting_card: { text: "Awaiting approval", appearance: "moved" },
  awaiting_panel: { text: "Awaiting approval", appearance: "moved" },
  approved: { text: "Approved", appearance: "inprogress" },
  handed_off: { text: "Plan ready, waiting", appearance: "moved" },
  scheduled: { text: "Scheduled", appearance: "new" },
  running: { text: "Running", appearance: "inprogress" },
  finalizing: { text: "Finishing", appearance: "inprogress" },
  done: { text: "Done", appearance: "success" },
  canceled: { text: "Canceled", appearance: "default" },
  failed: { text: "Failed", appearance: "removed" },
  expired: { text: "Expired", appearance: "default" },
};

const OUTCOME: Record<Outcome, Label> = {
  succeeded: { text: "Succeeded", appearance: "success" },
  failed: { text: "Failed", appearance: "removed" },
  rolled_back: { text: "Rolled back", appearance: "moved" },
  rejected: { text: "Rejected", appearance: "removed" },
  canceled: { text: "Canceled", appearance: "default" },
  expired: { text: "Expired", appearance: "default" },
  noop: { text: "No change", appearance: "default" },
};

const STEP_STATUS: Record<StepStatus, Label> = {
  pending: { text: "Pending", appearance: "default" },
  dispatched: { text: "Sent", appearance: "inprogress" },
  running: { text: "Running", appearance: "inprogress" },
  succeeded: { text: "Done", appearance: "success" },
  failed: { text: "Failed", appearance: "removed" },
  timed_out: { text: "Timed out", appearance: "moved" },
  unknown: { text: "Unknown", appearance: "moved" },
  canceled: { text: "Canceled", appearance: "default" },
  rejected: { text: "Refused by node", appearance: "removed" },
  skipped: { text: "Skipped", appearance: "default" },
};

const VERDICT: Record<Verdict, Label> = {
  allow: { text: "Allowed", appearance: "success" },
  needs_approval: { text: "Needs approval", appearance: "moved" },
  deny: { text: "Denied", appearance: "removed" },
};

const RISK: Record<Risk, Label> = {
  low: { text: "Low risk", appearance: "success" },
  medium: { text: "Medium risk", appearance: "moved" },
  high: { text: "High risk", appearance: "removed" },
};

const RUN_STATUS: Record<RunStatus, Label> = {
  queued: { text: "Queued", appearance: "new" },
  scheduled: { text: "Scheduled", appearance: "new" },
  ready: { text: "Ready", appearance: "inprogress" },
  active: { text: "Running", appearance: "inprogress" },
  canceling: { text: "Canceling", appearance: "moved" },
  closed: { text: "Closed", appearance: "default" },
};

const PLAN_STATUS: Record<PlanStatus, Label> = {
  proposed: { text: "Proposed", appearance: "new" },
  approved: { text: "Approved", appearance: "success" },
  rejected: { text: "Rejected", appearance: "removed" },
  expired: { text: "Expired", appearance: "default" },
  superseded: { text: "Superseded", appearance: "default" },
  executed: { text: "Executed", appearance: "success" },
};

const NODE_STATUS: Record<NodeInfo["status"], Label> = {
  online: { text: "Online", appearance: "success" },
  offline: { text: "Offline", appearance: "removed" },
  draining: { text: "Draining", appearance: "moved" },
};

const PLACEMENT_MODE: Record<PlacementMode, string> = {
  now_fastest: "Now, fastest",
  now_greenest: "Now, greenest",
  scheduled_greenest: "Later, greenest",
};

const STEP_KIND: Record<StepKind, string> = {
  pull: "Pull",
  start: "Start",
  health_check: "Health check",
  switch_traffic: "Switch traffic",
  stop: "Stop",
  run_suite: "Run suite",
  bake: "Bake",
};

const unknownLabel = (value: string): Label => ({ text: value, appearance: "default" });

export const taskStateLabel = (s: TaskState): Label => TASK_STATE[s] ?? unknownLabel(s);
export const outcomeLabel = (o: Outcome): Label => OUTCOME[o] ?? unknownLabel(o);
export const stepStatusLabel = (s: StepStatus): Label => STEP_STATUS[s] ?? unknownLabel(s);
export const verdictLabel = (v: Verdict): Label => VERDICT[v] ?? unknownLabel(v);
export const riskLabel = (r: Risk): Label => RISK[r] ?? unknownLabel(r);
export const runStatusLabel = (s: RunStatus): Label => RUN_STATUS[s] ?? unknownLabel(s);
export const planStatusLabel = (s: PlanStatus): Label => PLAN_STATUS[s] ?? unknownLabel(s);
export const nodeStatusLabel = (s: NodeInfo["status"]): Label => NODE_STATUS[s] ?? unknownLabel(s);
export const placementModeText = (m: PlacementMode): string => PLACEMENT_MODE[m] ?? m;
export const stepKindText = (k: StepKind): string => STEP_KIND[k] ?? k;

export function statusLineAppearance(level: "info" | "success" | "warning" | "error"): Appearance {
  switch (level) {
    case "success":
      return "success";
    case "warning":
      return "moved";
    case "error":
      return "removed";
    default:
      return "default";
  }
}
