// Builds EcoRoute's input from the plan, the work item's context and settings (design.md C7 table).
import {
  type Action,
  actionTarget,
  type NodeInfo,
  type PlacementRequest,
  type SiteSettings,
  type WorkContext,
} from "@nexus/contracts";
import { endOfDayUtc, isoSeconds, safeTimeZone } from "../policy/time.js";
import type { ServiceHistory } from "../ports.js";

/** CPU seconds assumed with no history (design.md): a deploy 30 s, a suite 180 s. */
export const DEFAULT_CPU_SECONDS = { deploy: 30, rollback: 30, run_suite: 180 } as const;
/** Priorities that make a job urgent on their own. */
const URGENT_PRIORITIES = new Set(["highest", "blocker", "p0", "p1"]);
/** A goal with a carbon focus raises the carbon weight to at least this. */
const CARBON_GOAL_WEIGHT = 0.8;
/** The largest snapshot age that still counts as live data (E6.5). */
export const DEFAULT_MAX_CARBON_AGE_SEC = 3 * 3600;

export interface BuildPlacementInput {
  siteId: string;
  actions: Action[];
  context: WorkContext | null;
  settings: SiteSettings;
  nodes: NodeInfo[];
  history: Record<string, ServiceHistory>;
  now: Date;
  /** The sandbox's nightly reset (E6.8), in UTC. Applies only when sandbox nodes take part. */
  nightlyReset?: { startUtc: string; durationMin: number } | null;
  maxCarbonAgeSec?: number;
}

export const DEFAULT_NIGHTLY_RESET = { startUtc: "22:00", durationMin: 30 };

export function buildPlacementRequest(input: BuildPlacementInput): PlacementRequest {
  const nowMs = input.now.getTime();
  const tz = safeTimeZone(input.settings.timeZone);
  const issue = input.context?.issue ?? null;

  const jobs = input.actions.map((a, actionIndex) => {
    const service = actionTarget(a);
    const h = input.history[service];
    const median = h && h.environment === a.environment ? h.medianCpuSeconds : null;
    return {
      actionIndex,
      kind: a.type,
      service,
      environment: a.environment,
      estCpuSeconds: median !== null && median > 0 ? median : DEFAULT_CPU_SECONDS[a.type],
    };
  });

  // Deadline: the earlier of the due date and the fix versions' release dates, end of that day.
  const dates = [
    issue?.dueDate ?? null,
    ...(issue?.fixVersions ?? []).map((v) => v.releaseDate),
  ].filter((d): d is string => typeof d === "string");
  const deadlines = dates
    .map((d) => endOfDayUtc(d, tz))
    .filter((d): d is string => d !== null)
    .sort();
  const deadline = deadlines[0] ?? null;

  let urgent = false;
  let urgencyReason: string | null = null;
  const incident = input.context?.links.find((l) => l.isOpenIncident);
  if (incident) {
    urgent = true;
    urgencyReason = `${incident.key} is an open incident linked to this work item`;
  } else if (issue?.priority && URGENT_PRIORITIES.has(issue.priority.toLowerCase())) {
    urgent = true;
    urgencyReason = `The work item's priority is ${issue.priority}`;
  } else if (deadline !== null && Date.parse(deadline) <= nowMs) {
    urgent = true;
    urgencyReason = "The due date has passed"; // E6.2
  }

  const goals = [...input.settings.goals, ...(input.context?.goals ?? [])];
  const carbonWeight = goals.some((g) => g.carbonFocus)
    ? Math.max(input.settings.carbonWeight, CARBON_GOAL_WEIGHT)
    : input.settings.carbonWeight;

  const flexible = !urgent && jobs.every((j) => j.kind === "run_suite");

  const reset = input.nightlyReset === undefined ? DEFAULT_NIGHTLY_RESET : input.nightlyReset;
  const excludeWindows =
    reset && input.nodes.some((n) => n.kind === "sandbox") ? resetWindows(reset, nowMs) : [];

  return {
    siteId: input.siteId,
    jobs,
    constraints: {
      deadline,
      urgent,
      urgencyReason,
      flexible,
      allowedRegions: input.context?.residency.allowedRegions ?? null,
      carbonWeight,
      mode: input.settings.ecoMode,
    },
    nodes: input.nodes,
    now: isoSeconds(nowMs),
    excludeWindows,
    maxCarbonAgeSec: input.maxCarbonAgeSec ?? DEFAULT_MAX_CARBON_AGE_SEC,
  };
}

/** The reset window for yesterday, today and the next three days, so a 48-hour search sees all. */
function resetWindows(reset: { startUtc: string; durationMin: number }, nowMs: number) {
  const m = /^(\d{2}):(\d{2})$/.exec(reset.startUtc);
  if (!m) return [];
  const day = new Date(nowMs);
  const out: { from: string; to: string; reason: string }[] = [];
  for (let d = -1; d <= 3; d++) {
    const from = Date.UTC(
      day.getUTCFullYear(),
      day.getUTCMonth(),
      day.getUTCDate() + d,
      Number(m[1]),
      Number(m[2]),
    );
    const to = from + reset.durationMin * 60_000;
    if (to <= nowMs) continue;
    out.push({ from: isoSeconds(from), to: isoSeconds(to), reason: "Nightly sandbox reset" });
  }
  return out;
}
