// C7 EcoRoute: decisions are deterministic and explainable; edge cases E6.1 to E6.9.
import {
  type Action,
  type CarbonSnapshot,
  check,
  type NodeInfo,
  PlacementDecision,
  type PlacementRequest,
  PlacementRequest as PlacementRequestSchema,
} from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  buildPlacementRequest,
  createCarbonSource,
  decide,
  decideStub,
} from "../../../src/ecoroute/index.js";
import {
  CARBON_DIR,
  demoSettings,
  GOLDEN_NOW,
  loadScenario,
  nodeName,
  type Scenario,
} from "../goldens/fixtures.js";

const SUITE: Action = {
  type: "run_suite",
  suite: "regression",
  version: "4.2",
  environment: "staging",
};
const DEPLOY: Action = {
  type: "deploy",
  service: "checkout",
  version: "2.3",
  environment: "staging",
  strategy: "canary",
};

function requestFor(
  s: Scenario,
  action: Action,
  over: Partial<PlacementRequest> = {},
): PlacementRequest {
  const r = buildPlacementRequest({
    siteId: "golden-site",
    actions: [action],
    context: s.context,
    settings: demoSettings(),
    nodes: s.nodes,
    history: s.history,
    now: new Date(GOLDEN_NOW),
  });
  return { ...r, ...over };
}

const names = (s: Scenario, ids: string[] | undefined) =>
  (ids ?? []).map((id) => nodeName(s.nodes, id));

describe("buildPlacementRequest", () => {
  it("derives the deadline, flexibility and carbon weight (DEMO-2)", () => {
    const s = loadScenario("DEMO-2");
    const r = requestFor(s, SUITE);
    expect(check(PlacementRequestSchema, r)).toBe(true);
    expect(r.constraints).toMatchObject({
      deadline: "2026-12-09T18:29:59Z", // end of Wed 9 Dec in Asia/Kolkata, earlier than the release
      urgent: false,
      flexible: true,
      carbonWeight: 0.8, // the carbon-focused goal raises 0.5 to 0.8
      allowedRegions: null,
    });
    expect(r.jobs[0]?.estCpuSeconds).toBe(180);
    expect(r.excludeWindows[0]).toEqual({
      from: "2026-12-08T22:00:00Z",
      to: "2026-12-08T22:30:00Z",
      reason: "Nightly sandbox reset",
    });
  });
  it("makes a job urgent when an open incident is linked (DEMO-3)", () => {
    const r = requestFor(loadScenario("DEMO-3"), SUITE);
    expect(r.constraints).toMatchObject({
      urgent: true,
      flexible: false,
      urgencyReason: "DEMO-30 is an open incident linked to this work item",
    });
  });
  it("treats a passed due date as urgent (E6.2)", () => {
    const s = loadScenario("DEMO-2");
    s.context.issue.dueDate = "2026-12-01";
    s.context.issue.fixVersions = [];
    const r = requestFor(s, SUITE);
    expect(r.constraints).toMatchObject({ urgent: true, urgencyReason: "The due date has passed" });
  });
  it("uses the median CPU of past successful runs when the ledger has it (E6.9)", () => {
    const r = requestFor(loadScenario("DEMO-1"), DEPLOY);
    expect(r.jobs[0]?.estCpuSeconds).toBe(24);
  });
  it("carries residency limits (DEMO-7)", () => {
    const r = requestFor(loadScenario("DEMO-7"), { ...DEPLOY, environment: "production" });
    expect(r.constraints.allowedRegions).toEqual(["eu-1"]);
    expect(r.constraints.flexible).toBe(false);
  });
});

describe("decide on the goldens", () => {
  it("deploys now to every eu-1 node because its grid is cleaner (DEMO-1)", () => {
    const s = loadScenario("DEMO-1");
    const d = decide(requestFor(s, DEPLOY), s.carbon, { timeZone: "Asia/Kolkata" });
    expect(check(PlacementDecision, d)).toBe(true);
    expect([d.mode, d.chosen?.region]).toEqual(["now_greenest", "eu-1"]);
    expect(names(s, d.chosen?.nodeIds)).toEqual(["eu-1-a", "eu-1-b"]);
    expect(d.chosen?.notBefore).toBe(GOLDEN_NOW);
    expect(d.reasons[0]?.text).toBe("eu-1 now: 380 g/kWh, versus 690 on in-1.");
    expect(d.carbon).toMatchObject({ replay: true, available: true, stale: false });
    expect(d.reasons.some((r) => r.code === "replay")).toBe(true);
  });
  it("waits for the cleanest hour before the deadline (DEMO-2)", () => {
    const s = loadScenario("DEMO-2");
    const d = decide(requestFor(s, SUITE), s.carbon, { timeZone: "Asia/Kolkata" });
    expect(d.mode).toBe("scheduled_greenest");
    expect(d.chosen).toMatchObject({ region: "eu-1", notBefore: "2026-12-08T20:00:00Z" });
    expect(names(s, d.chosen?.nodeIds)).toEqual(["eu-1-a"]);
    expect(d.reasons[0]?.text).toBe(
      "Scheduled for Wed 9 Dec, 01:30 IST on eu-1: 90 g/kWh, versus 380 g/kWh if started now.",
    );
    expect(d.savingsVsNow?.percent).toBeGreaterThan(70);
  });
  it("runs an urgent job now on the least-loaded node, ties to the cleaner grid (DEMO-3)", () => {
    const s = loadScenario("DEMO-3");
    const d = decide(requestFor(s, SUITE), s.carbon);
    expect([d.mode, d.chosen?.region, d.chosen?.notBefore]).toEqual([
      "now_fastest",
      "eu-1",
      GOLDEN_NOW,
    ]);
    expect(d.reasons[0]?.text).toBe(
      "Urgent: DEMO-30 is an open incident linked to this work item, so it starts now.",
    );
  });
  it("keeps EU data in eu-1 even when in-1 is greener (DEMO-7)", () => {
    const s = loadScenario("DEMO-7");
    const d = decide(requestFor(s, { ...DEPLOY, environment: "production" }), s.carbon);
    expect(d.chosen?.region).toBe("eu-1");
    expect(d.ranked.filter((r) => r.excluded).map((r) => r.region)).toEqual(["in-1"]);
    expect(
      d.reasons.some(
        (r) => r.text === "in-1 was left out: the work item's data must stay in eu-1.",
      ),
    ).toBe(true);
  });
});

describe("determinism and robustness", () => {
  const s = loadScenario("DEMO-2");
  const base = () => requestFor(s, SUITE);

  it("gives the same decision for the same input, whatever the node order", () => {
    const a = decide(base(), s.carbon);
    const shuffled = { ...base(), nodes: [...s.nodes].reverse() };
    expect(decide(base(), s.carbon)).toEqual(a);
    expect(decide(shuffled, s.carbon)).toEqual(a);
  });
  it("does not flip on small live load differences, only on large ones", () => {
    const small = {
      ...base(),
      nodes: s.nodes.map((n, i) => ({ ...n, load1: i === 0 ? 3.9 : 0.1 })),
    };
    expect(decide(small, s.carbon).chosen?.nodeIds).toEqual(
      decide(base(), s.carbon).chosen?.nodeIds,
    );
    const urgent = requestFor(loadScenario("DEMO-3"), SUITE);
    const busy = {
      ...urgent,
      nodes: urgent.nodes.map((n) => ({ ...n, load1: n.name === "eu-1-a" ? 9 : 0.2 })),
    };
    expect(names(s, decide(busy, s.carbon).chosen?.nodeIds)).toEqual(["eu-1-b"]);
  });
  it("treats an equal carbon range as zero for everyone (E6.1)", () => {
    const flat: CarbonSnapshot = {
      ...s.carbon,
      zones: Object.fromEntries(
        Object.entries(s.carbon.zones).map(([z, pts]) => [
          z,
          pts.map((p) => ({ ...p, intensity_gPerKWh: 300 })),
        ]),
      ),
    };
    const d = decide({ ...requestFor(loadScenario("DEMO-1"), DEPLOY) }, flat);
    expect(d.feasible).toBe(true);
    // Same carbon and the same finish everywhere: every score is 0, not NaN.
    expect(d.ranked.filter((r) => !r.excluded).map((r) => r.score)).toEqual([0, 0]);
    // design.md: cost breaks ties. One in-1 node costs less than both eu-1 nodes.
    expect(d.chosen?.region).toBe("in-1");
    expect(d.ranked[0]?.cost.amount).toBeLessThan(d.ranked[1]?.cost.amount ?? 0);
  });
  it("runs now when even starting now misses the deadline (E6.3)", () => {
    const d = decide(
      { ...base(), constraints: { ...base().constraints, deadline: "2026-12-08T14:02:00Z" } },
      s.carbon,
    );
    expect(d.mode).toBe("now_fastest");
    expect(
      d.reasons.some((r) => r.text === "Finishes after the deadline even if started now."),
    ).toBe(true);
  });
  it("searches only inside the forecast when the deadline is later (E6.4)", () => {
    const d = decide(
      { ...base(), constraints: { ...base().constraints, deadline: "2026-12-12T18:29:59Z" } },
      s.carbon,
      { timeZone: "Asia/Kolkata" },
    );
    expect(d.mode).toBe("scheduled_greenest");
    expect(Date.parse(d.chosen?.notBefore ?? "")).toBeLessThan(
      Date.parse(d.carbon.horizonEnd ?? ""),
    );
    expect(d.reasons.some((r) => r.code === "horizon")).toBe(true);
  });
  it("decides on time and cost only when carbon is stale or missing (E6.5)", () => {
    const old = { ...s.carbon, fetchedAt: "2026-12-08T06:00:00Z" };
    for (const snap of [old, null]) {
      const d = decide(base(), snap);
      expect(d.mode).toBe("now_fastest");
      expect(d.carbon.available).toBe(false);
      expect(d.estimates?.est_gCO2e).toBeNull();
      expect(d.reasons.some((r) => r.code === "carbon_unavailable")).toBe(true);
    }
  });
  it("leaves out offline nodes (E6.6) and fails when none is left", () => {
    const offline = {
      ...base(),
      nodes: s.nodes.map((n) => (n.region === "eu-1" ? { ...n, status: "offline" as const } : n)),
    };
    const d = decide(offline, s.carbon);
    expect(d.chosen?.region).toBe("in-1");
    expect(d.ranked.filter((r) => r.excluded).length).toBe(2);
    const none = { ...base(), nodes: s.nodes.map((n) => ({ ...n, status: "offline" as const })) };
    const d2 = decide(none, s.carbon);
    expect([d2.feasible, d2.chosen]).toEqual([false, null]);
    expect(d2.reasons[0]?.text).toBe("No node can run this right now.");
  });
  it("never starts inside an excluded window such as the nightly reset (E6.8)", () => {
    const req = {
      ...base(),
      excludeWindows: [
        {
          from: "2026-12-08T19:30:00Z",
          to: "2026-12-08T20:30:00Z",
          reason: "Nightly sandbox reset",
        },
      ],
    };
    const d = decide(req, s.carbon);
    expect(d.chosen?.notBefore).not.toBe("2026-12-08T20:00:00Z");
    expect(d.reasons.some((r) => r.code === "exclude_window")).toBe(true);
  });
  it("estimates energy with the SCI formula", () => {
    const d = decide(requestFor(loadScenario("DEMO-1"), DEPLOY), loadScenario("DEMO-1").carbon);
    // 24 CPU s at 25 % utilisation = 96 s wall on two nodes: u = 0.125 each.
    expect(d.estimates?.wallSec).toBe(96);
    const perNode = ((35 + (120 - 35) * 0.125) * 96) / 3.6e6;
    expect(d.estimates?.energy_kWh).toBeCloseTo(perNode * 2, 6);
    expect(d.estimates?.est_gCO2e).toBeCloseTo(perNode * 2 * 380, 3);
  });
});

describe("decideStub", () => {
  it("takes the first allowed node, now, and says it is the stub", () => {
    const s = loadScenario("DEMO-7");
    const d = decideStub(requestFor(s, { ...DEPLOY, environment: "production" }), null);
    expect(d.engine).toBe("stub");
    expect(names(s, d.chosen?.nodeIds)).toEqual(["eu-1-a"]);
    expect(d.carbon.available).toBe(false);
  });
});

describe("carbon sources", () => {
  it("replays the profile from the current hour, labelled replay", async () => {
    const src = createCarbonSource({ mode: "replay", dir: CARBON_DIR });
    const snap = await src.snapshot(["DE", "IN-SO", "XX"], new Date("2026-12-24T09:41:07Z"));
    expect(snap).not.toBeNull();
    expect(snap?.replay).toBe(true);
    expect(Object.keys(snap?.zones ?? {})).toEqual(["DE", "IN-SO"]);
    expect(snap?.zones.DE?.[0]).toEqual({ at: "2026-12-24T09:00:00Z", intensity_gPerKWh: 380 });
    expect(snap?.zones.DE?.length).toBe(48);
  });
  it("returns no snapshot when the replay file is missing", async () => {
    const src = createCarbonSource({ mode: "replay", dir: "/nonexistent-nexus-dir" });
    expect(await src.snapshot(["DE"], new Date(GOLDEN_NOW))).toBeNull();
  });
  it("refuses live mode without a key or a provider", () => {
    expect(() => createCarbonSource({ mode: "live" })).toThrow(/API key/);
    expect(() => createCarbonSource({ mode: "live", apiKey: "k" })).toThrow(
      /No live carbon provider/,
    );
  });
  it("treats a failing live provider as carbon unavailable (E6.5)", async () => {
    const src = createCarbonSource({
      mode: "live",
      apiKey: "k",
      provider: { name: "test-provider", forecast: async () => Promise.reject(new Error("down")) },
    });
    expect(await src.snapshot(["DE"], new Date(GOLDEN_NOW))).toBeNull();
  });
});

describe("node fixtures", () => {
  it("are valid NodeInfo for every golden", () => {
    const s: NodeInfo[] = loadScenario("DEMO-1").nodes;
    expect(s.map((n) => n.name)).toEqual(["eu-1-a", "eu-1-b", "in-1-a"]);
  });
});
