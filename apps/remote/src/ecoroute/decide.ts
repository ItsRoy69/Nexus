// C7 EcoRoute: where and when a plan runs. `decide()` is pure and deterministic: the same
// request and carbon snapshot always give the same decision (agent.md rule 4), so the goldens pin
// a snapshot. Carbon numbers are estimates (SCI method, no embodied emissions).
import type {
  CarbonProvenance,
  CarbonSnapshot,
  NodeInfo,
  PlacementDecision,
  PlacementMode,
  PlacementRequest,
  RankedOption,
  Reason,
} from "@nexus/contracts";
import {
  formatClock,
  formatLocal,
  isoSeconds,
  listSentence,
  safeTimeZone,
} from "../policy/time.js";

const HOUR_MS = 3_600_000;
/** CPU share of a job's wall time: deploys mostly wait on pulls and health checks; suites compute. */
export const UTILISATION = { deploy: 0.25, rollback: 0.25, run_suite: 0.9 } as const;
/** load1 bucket width. Load is a last tie-breaker, bucketed so small live changes never flip it. */
export const LOAD_BUCKET = 4;
const MAX_RANKED = 8;

export interface DecideOptions {
  /** The site's time zone for times in reasons (E6.10). UTC when omitted. */
  timeZone?: string;
}

interface Point {
  at: number;
  v: number;
}

interface Option {
  region: string;
  nodes: NodeInfo[];
  key: string;
  startMs: number;
  finishMs: number;
  intensity: number | null;
  gCO2e: number | null;
  energyKWh: number;
  cost: number;
  loadBucket: number;
  score: number;
}

export function decide(
  request: PlacementRequest,
  snapshot: CarbonSnapshot | null,
  opts: DecideOptions = {},
): PlacementDecision {
  const tz = safeTimeZone(opts.timeZone);
  const nowMs = Date.parse(request.now);
  const c = request.constraints;
  const jobs = request.jobs;
  const envs = [...new Set(jobs.map((j) => j.environment))].sort();
  const wholeRegion = jobs.some((j) => j.kind !== "run_suite");
  const cpuSec = jobs.reduce((sum, j) => sum + j.estCpuSeconds, 0);
  const u = Math.min(...jobs.map((j) => UTILISATION[j.kind]));
  const wallSec = Math.max(1, Math.ceil(cpuSec / u));
  const wallMs = wallSec * 1000;

  // ── Carbon data ────────────────────────────────────────────────────────────────────────
  const fetchedMs = snapshot ? Date.parse(snapshot.fetchedAt) : Number.NaN;
  const stale =
    snapshot !== null &&
    (!Number.isFinite(fetchedMs) || nowMs - fetchedMs > request.maxCarbonAgeSec * 1000);
  const available = snapshot !== null && !stale;
  const seriesCache = new Map<string, Point[]>();
  const series = (zone: string): Point[] => {
    if (!available || !snapshot) return [];
    let s = seriesCache.get(zone);
    if (!s) {
      s = (snapshot.zones[zone] ?? [])
        .map((p) => ({ at: Date.parse(p.at), v: p.intensity_gPerKWh }))
        .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.v))
        .sort((a, b) => a.at - b.at);
      seriesCache.set(zone, s);
    }
    return s;
  };

  // ── 1. Nodes that can run it ───────────────────────────────────────────────────────────
  const excluded: { node: NodeInfo; why: "status" | "environment" | "residency"; text: string }[] =
    [];
  const usable: NodeInfo[] = [];
  for (const n of [...request.nodes].sort((a, b) => cmp(a.nodeId, b.nodeId))) {
    const missing = envs.filter((e) => !n.environments.includes(e));
    if (n.status !== "online") {
      excluded.push({
        node: n,
        why: "status",
        text: `${n.name} is ${n.status}, so it was left out.`,
      });
    } else if (missing.length > 0) {
      excluded.push({
        node: n,
        why: "environment",
        text: `${n.name} doesn't serve ${listSentence(missing)}.`,
      });
    } else if (c.allowedRegions !== null && !c.allowedRegions.includes(n.region)) {
      excluded.push({
        node: n,
        why: "residency",
        text: `${n.name} is in ${n.region}, outside the allowed regions.`,
      });
    } else {
      usable.push(n);
    }
  }

  const horizonEnd = (() => {
    let end: number | null = null;
    for (const n of usable) {
      const s = series(n.gridZone);
      const last = s[s.length - 1];
      if (last && (end === null || last.at + HOUR_MS > end)) end = last.at + HOUR_MS;
    }
    return end;
  })();
  const carbon: CarbonProvenance = {
    source: snapshot?.source ?? "none",
    fetchedAt: snapshot && Number.isFinite(fetchedMs) ? snapshot.fetchedAt : null,
    replay: snapshot?.replay ?? false,
    stale,
    available,
    horizonEnd: horizonEnd === null ? null : isoSeconds(horizonEnd),
  };

  const reasons: Reason[] = [];
  const excludedRanked: RankedOption[] = excluded.map(({ node, text }) => ({
    region: node.region,
    nodeIds: [node.nodeId],
    start: isoSeconds(nowMs),
    finishAt: isoSeconds(nowMs),
    intensity_gPerKWh: null,
    est_gCO2e: null,
    cost: usd(0),
    score: 1,
    excluded: text,
  }));
  reasons.push(...exclusionReasons(excluded, request.nodes, c.allowedRegions));

  // ── 2. The mode ────────────────────────────────────────────────────────────────────────
  const deadlineMs = c.deadline ? Date.parse(c.deadline) : null;
  let urgent = c.urgent;
  let urgencyReason = c.urgencyReason;
  if (!urgent && deadlineMs !== null && deadlineMs <= nowMs) {
    urgent = true;
    urgencyReason = "The due date has passed"; // E6.2
  }
  let mode: PlacementMode;
  if (urgent) mode = "now_fastest";
  else if (!available) mode = "now_fastest";
  else if (deadlineMs !== null && nowMs + wallMs > deadlineMs) mode = "now_fastest";
  else if (c.flexible && deadlineMs !== null && c.mode !== "fast") mode = "scheduled_greenest";
  else mode = "now_greenest";

  const infeasible = (text: string): PlacementDecision => ({
    feasible: false,
    mode,
    chosen: null,
    ranked: excludedRanked,
    reasons: [{ text, code: "no_node" }, ...reasons],
    estimates: null,
    savingsVsNow: null,
    carbon,
    engine: "ecoroute",
  });
  if (!Number.isFinite(nowMs)) return infeasible("EcoRoute couldn't read the current time.");

  // ── 3. Options: node groups × start times ──────────────────────────────────────────────
  const groups: { region: string; nodes: NodeInfo[] }[] = [];
  if (wholeRegion) {
    for (const n of usable) {
      const g = groups.find((x) => x.region === n.region);
      if (g) g.nodes.push(n);
      else groups.push({ region: n.region, nodes: [n] });
    }
  } else {
    for (const n of usable) groups.push({ region: n.region, nodes: [n] });
  }
  if (groups.length === 0) return infeasible("No node can run this right now.");

  const windows = request.excludeWindows
    .map((w) => ({ from: Date.parse(w.from), to: Date.parse(w.to), reason: w.reason }))
    .filter((w) => Number.isFinite(w.from) && Number.isFinite(w.to) && w.to > w.from)
    .sort((a, b) => a.from - b.from);
  const overlapping = (start: number) =>
    windows.find((w) => start < w.to && w.from < start + wallMs) ?? null;
  // The earliest start at or after `from` that keeps the run out of every excluded window.
  const firstFreeStart = (from: number) => {
    let start = from;
    for (let guard = 0; guard < windows.length + 1; guard++) {
      const w = overlapping(start);
      if (!w) return start;
      start = w.to;
    }
    return start;
  };
  const nowStart = firstFreeStart(nowMs);
  let skippedForWindow = nowStart !== nowMs;

  const build = (region: string, nodes: NodeInfo[], startMs: number): Option => {
    const finishMs = startMs + wallMs;
    let energy = 0;
    let gco2: number | null = 0;
    let cost = 0;
    const intensities: number[] = [];
    let unknown = false;
    for (const n of nodes) {
      const uNode = Math.min(1, cpuSec / nodes.length / wallSec);
      const watts = n.power.idleW + (n.power.maxW - n.power.idleW) * uNode;
      const kwh = (watts * wallSec) / 3.6e6;
      energy += kwh;
      cost += (n.costPerHour.amount * wallSec) / 3600;
      const i = windowIntensity(series(n.gridZone), startMs, finishMs);
      if (i === null) unknown = true;
      else {
        intensities.push(i);
        if (gco2 !== null) gco2 += kwh * i;
      }
    }
    if (unknown) gco2 = null;
    const intensity =
      !unknown && intensities.length > 0
        ? intensities.reduce((a, b) => a + b, 0) / intensities.length
        : null;
    return {
      region,
      nodes,
      key: nodes.map((n) => n.nodeId).join(","),
      startMs,
      finishMs,
      intensity,
      gCO2e: gco2,
      energyKWh: energy,
      cost,
      loadBucket: Math.max(...nodes.map((n) => Math.floor(Math.max(0, n.load1) / LOAD_BUCKET))),
      score: 0,
    };
  };

  const options: Option[] = [];
  for (const g of groups) {
    options.push(build(g.region, g.nodes, nowStart));
    if (mode !== "scheduled_greenest") continue;
    const zone = g.nodes[0]?.gridZone ?? "";
    for (const p of series(zone)) {
      if (p.at <= nowStart) continue;
      if (horizonEnd !== null && p.at >= horizonEnd) continue;
      if (deadlineMs !== null && p.at + wallMs > deadlineMs) continue;
      if (overlapping(p.at)) {
        skippedForWindow = true;
        continue;
      }
      options.push(build(g.region, g.nodes, p.at));
    }
  }

  // ── 4. Score: carbonWeight × normalised carbon + (1 − carbonWeight) × normalised finish ──
  const w = available ? c.carbonWeight : 0;
  const known = options.map((o) => o.intensity).filter((v): v is number => v !== null);
  const cMin = known.length ? Math.min(...known) : 0;
  const cMax = known.length ? Math.max(...known) : 0;
  const fMin = Math.min(...options.map((o) => o.finishMs));
  const fMax = Math.max(...options.map((o) => o.finishMs));
  for (const o of options) {
    // A zero range is 0 for everyone (E6.1); unknown carbon counts as the worst.
    const nc =
      o.intensity === null ? 1 : cMax - cMin === 0 ? 0 : (o.intensity - cMin) / (cMax - cMin);
    const nf = fMax - fMin === 0 ? 0 : (o.finishMs - fMin) / (fMax - fMin);
    o.score = w * nc + (1 - w) * nf;
  }
  const sorted = [...options].sort(
    mode === "now_fastest"
      ? (a, b) =>
          a.loadBucket - b.loadBucket ||
          (a.intensity ?? Number.POSITIVE_INFINITY) - (b.intensity ?? Number.POSITIVE_INFINITY) ||
          a.cost - b.cost ||
          cmp(a.key, b.key) ||
          a.startMs - b.startMs
      : (a, b) =>
          a.score - b.score ||
          a.cost - b.cost ||
          a.loadBucket - b.loadBucket ||
          cmp(a.key, b.key) ||
          a.startMs - b.startMs,
  );
  const best = sorted[0];
  if (!best) return infeasible("No node can run this right now.");
  if (mode === "scheduled_greenest" && best.startMs === nowStart) mode = "now_greenest";

  // ── 5. Reasons people can check ────────────────────────────────────────────────────────
  const nowOptions = sorted.filter((o) => o.startMs === nowStart);
  const bestNowPerRegion = new Map<string, Option>();
  for (const o of nowOptions)
    if (!bestNowPerRegion.has(o.region)) bestNowPerRegion.set(o.region, o);
  const g = (v: number | null) => (v === null ? "unknown" : `${Math.round(v)} g/kWh`);
  const others = [...bestNowPerRegion.values()].filter((o) => o.region !== best.region);
  const versus = others
    .filter((o) => o.intensity !== null)
    .map((o) => `${Math.round(o.intensity as number)} on ${o.region}`);
  const names = listSentence(best.nodes.map((n) => n.name));
  const lead: Reason[] = [];

  if (mode === "now_fastest") {
    if (urgent) {
      lead.push({
        text: `Urgent: ${urgencyReason ?? "the work item is urgent"}, so it starts now.`,
        code: "urgent",
      });
    } else if (!available) {
      lead.push({
        text: "Carbon data unavailable: decided on time and cost only.",
        code: "carbon_unavailable",
      });
    }
    if (deadlineMs !== null && deadlineMs > nowMs && nowMs + wallMs > deadlineMs) {
      lead.push({
        text: "Finishes after the deadline even if started now.",
        code: "deadline_missed",
      });
    }
    lead.push({
      text: `Runs on ${names}, ${best.nodes.length === 1 ? "the least-loaded healthy node" : "the least-loaded healthy nodes"}${available && versus.length > 0 ? `; ties go to the cleaner grid (${best.region} now: ${g(best.intensity)}, versus ${listSentence(versus)})` : ""}.`,
      code: "fastest",
    });
  } else if (mode === "now_greenest") {
    lead.push({
      text:
        versus.length > 0
          ? `${best.region} now: ${g(best.intensity)}, versus ${listSentence(versus)}.`
          : `${best.region} now: ${g(best.intensity)}; it is the only region that can run this.`,
      code: "greenest_now",
    });
    if (!c.flexible) {
      lead.push({
        text: "Deploys and rollbacks start right away rather than wait for a cleaner hour.",
      });
    } else if (deadlineMs !== null) {
      lead.push({ text: "Starting now is already the cleanest choice before the deadline." });
    }
  } else {
    const nowSame = options.find((o) => o.key === best.key && o.startMs === nowStart);
    lead.push({
      text: `Scheduled for ${formatLocal(isoSeconds(best.startMs), tz)} on ${best.region}: ${g(best.intensity)}, versus ${g(nowSame?.intensity ?? null)} if started now.`,
      code: "scheduled",
    });
    if (deadlineMs !== null) {
      lead.push({
        text: `It still finishes before the deadline, ${formatLocal(isoSeconds(deadlineMs), tz)}.`,
      });
    }
  }
  if (
    deadlineMs !== null &&
    horizonEnd !== null &&
    deadlineMs > horizonEnd &&
    mode !== "now_fastest"
  ) {
    lead.push({
      text: `The carbon forecast reaches ${formatLocal(isoSeconds(horizonEnd), tz)}; the deadline is later, so NEXUS searched only inside the forecast.`,
      code: "horizon",
    });
  }
  if (skippedForWindow) {
    const w0 = windows[0];
    if (w0) {
      lead.push({
        text: `Left out the ${w0.reason.toLowerCase()} window (${formatClock(isoSeconds(w0.from), tz)} to ${formatClock(isoSeconds(w0.to), tz)}).`,
        code: "exclude_window",
      });
    }
  }
  if (available && snapshot) {
    lead.push({
      text: snapshot.replay
        ? "Carbon figures are estimates from replayed grid data, not live readings."
        : `Carbon figures are estimates from ${snapshot.source} at ${formatLocal(snapshot.fetchedAt, tz)}.`,
      code: snapshot.replay ? "replay" : "carbon_source",
    });
  } else if (snapshot && stale && !lead.some((r) => r.code === "carbon_unavailable")) {
    lead.push({
      text: "Carbon data unavailable: the latest snapshot is too old.",
      code: "carbon_unavailable",
    });
  }

  // ── 6. Ranked options, estimates, savings ──────────────────────────────────────────────
  const picked: Option[] = [best];
  const add = (o: Option | undefined) => {
    if (o && !picked.includes(o) && picked.length < MAX_RANKED) picked.push(o);
  };
  for (const o of bestNowPerRegion.values()) add(o);
  add(options.find((o) => o.key === best.key && o.startMs === nowStart));
  for (const o of sorted) add(o);
  const ranked: RankedOption[] = [
    ...picked.map((o) => ({
      region: o.region,
      nodeIds: o.nodes.map((n) => n.nodeId),
      start: isoSeconds(o.startMs),
      finishAt: isoSeconds(o.finishMs),
      intensity_gPerKWh: o.intensity === null ? null : round(o.intensity, 1),
      est_gCO2e: o.gCO2e === null ? null : round(o.gCO2e, 3),
      cost: usd(o.cost),
      score: round(o.score, 4),
      excluded: null,
    })),
    ...excludedRanked,
  ];

  let savingsVsNow: PlacementDecision["savingsVsNow"] = null;
  if (available) {
    const baseline =
      best.startMs !== nowStart
        ? options.find((o) => o.key === best.key && o.startMs === nowStart)
        : [...nowOptions].sort(
            (a, b) => a.loadBucket - b.loadBucket || a.cost - b.cost || cmp(a.key, b.key),
          )[0];
    if (baseline && baseline.gCO2e !== null && best.gCO2e !== null) {
      const saved = baseline.gCO2e - best.gCO2e;
      savingsVsNow = {
        gCO2e: round(saved, 3),
        percent: baseline.gCO2e > 0 ? round((saved / baseline.gCO2e) * 100, 1) : 0,
      };
    }
  }

  return {
    feasible: true,
    mode,
    chosen: {
      region: best.region,
      nodeIds: best.nodes.map((n) => n.nodeId),
      notBefore: isoSeconds(best.startMs),
    },
    ranked,
    reasons: [...lead, ...reasons],
    estimates: {
      wallSec,
      cpuSec: round(cpuSec, 1),
      energy_kWh: round(best.energyKWh, 6),
      est_gCO2e: best.gCO2e === null ? null : round(best.gCO2e, 3),
      cost: usd(best.cost),
    },
    savingsVsNow,
    carbon,
    engine: "ecoroute",
  };
}

/** STUB_ECOROUTE=1 (design.md stubs): the first allowed node, starting now. No carbon data. */
export function decideStub(request: PlacementRequest): PlacementDecision {
  const envs = new Set(request.jobs.map((j) => j.environment));
  const allowed = request.constraints.allowedRegions;
  const node = [...request.nodes]
    .sort((a, b) => cmp(a.nodeId, b.nodeId))
    .find(
      (n) =>
        n.status === "online" &&
        [...envs].every((e) => n.environments.includes(e)) &&
        (allowed === null || allowed.includes(n.region)),
    );
  const carbon: CarbonProvenance = {
    source: "none",
    fetchedAt: null,
    replay: false,
    stale: false,
    available: false,
    horizonEnd: null,
  };
  const now = Number.isFinite(Date.parse(request.now))
    ? isoSeconds(Date.parse(request.now))
    : request.now;
  if (!node) {
    return {
      feasible: false,
      mode: "now_fastest",
      chosen: null,
      ranked: [],
      reasons: [{ text: "EcoRoute stub: no allowed node is online.", code: "no_node" }],
      estimates: null,
      savingsVsNow: null,
      carbon,
      engine: "stub",
    };
  }
  return {
    feasible: true,
    mode: "now_fastest",
    chosen: { region: node.region, nodeIds: [node.nodeId], notBefore: now },
    ranked: [],
    reasons: [
      {
        text: "EcoRoute stub: the first allowed node, starting now. No carbon data was used.",
        code: "stub",
      },
    ],
    estimates: null,
    savingsVsNow: null,
    carbon,
    engine: "stub",
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────

/** Average intensity over [start, end), weighted by how much of the window each hour covers. */
export function windowIntensity(points: Point[], start: number, end: number): number | null {
  let weighted = 0;
  let covered = 0;
  for (const p of points) {
    const a = Math.max(start, p.at);
    const b = Math.min(end, p.at + HOUR_MS);
    if (b > a) {
      weighted += p.v * (b - a);
      covered += b - a;
    }
  }
  return covered === 0 ? null : weighted / covered;
}

function exclusionReasons(
  excluded: { node: NodeInfo; why: "status" | "environment" | "residency"; text: string }[],
  all: NodeInfo[],
  allowed: string[] | null,
): Reason[] {
  const out: Reason[] = [];
  const regions = [
    ...new Set(excluded.filter((e) => e.why === "residency").map((e) => e.node.region)),
  ].sort();
  for (const region of regions) {
    const everyNode = all.filter((n) => n.region === region);
    const allOut = everyNode.every((n) =>
      excluded.some((e) => e.node.nodeId === n.nodeId && e.why === "residency"),
    );
    if (allOut) {
      out.push({
        text: `${region} was left out: the work item's data must stay in ${listSentence(allowed ?? [])}.`,
        code: "residency",
      });
    }
  }
  for (const e of excluded) {
    if (e.why === "residency") continue;
    out.push({ text: e.text, code: e.why === "status" ? "node_offline" : "node_environment" });
  }
  return out;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const round = (v: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
const usd = (amount: number) => ({ amount: round(amount, 4), currency: "USD" as const });
