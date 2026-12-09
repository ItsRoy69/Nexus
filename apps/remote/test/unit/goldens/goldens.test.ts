// The eight goldens through the modules, chained as the orchestrator chains them: the fixture
// context reader → the rule-based planner → EcoRoute on the pinned nodes and carbon → policy, then
// compared with DEMO-n/expected.json. Pinned to golden.json's `now`: no clock, network or database.
// (expected.json's a2a and receipt fields describe the live run; demo/harness checks those.)
import {
  type Action,
  actionTarget,
  check,
  PlacementDecision,
  PlannerResult,
  PolicyResult,
  WorkContext,
} from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { createContextReader } from "../../../src/context/index.js";
import { buildPlacementRequest, decide } from "../../../src/ecoroute/index.js";
import { createPlanner } from "../../../src/planner/index.js";
import { evaluate } from "../../../src/policy/index.js";
import type { ServiceHistory } from "../../../src/ports.js";
import {
  ANCHOR,
  accountFor,
  demoSettings,
  GOLDEN_DIR,
  GOLDEN_NOW,
  loadScenario,
  nodeName,
  requestFor,
  SCENARIOS,
} from "./fixtures.js";

const NOW = new Date(GOLDEN_NOW);
const settings = demoSettings();
const reader = createContextReader({ mode: "fixture", fixturesDir: GOLDEN_DIR });
const planner = createPlanner({
  llm: null,
  db: null,
  limits: { monthlyCalls: 0, dailyCallsPerSite: 0 },
});

const noHistory = (service: string, environment: string): ServiceHistory => ({
  service,
  environment,
  lastGoodVersion: null,
  recentFailures: [],
  medianCpuSeconds: null,
});

/** One golden through the chain, as src/orchestrator/engine.ts runs it. */
async function chain(key: string) {
  const s = loadScenario(key);
  const request = requestFor(s);
  const context = await reader.readContext({
    siteId: ANCHOR.siteId,
    issueKey: key,
    apiBaseUrl: null,
    userToken: null,
    settings,
    triggerText: request.text,
    now: NOW,
  });
  const planned = await planner.plan({ request, context, settings, history: {}, now: NOW });
  let history: Record<string, ServiceHistory> = {};
  let decision: PlacementDecision | null = null;
  if (planned.kind === "plan") {
    const action = planned.actions[0] as Action;
    const target = actionTarget(action);
    history = { [target]: s.history[target] ?? noHistory(target, action.environment) };
    if (settings.services.some((e) => e.name === target)) {
      const placement = buildPlacementRequest({
        siteId: ANCHOR.siteId,
        actions: [action],
        context,
        settings,
        nodes: s.nodes,
        history,
        now: NOW,
      });
      decision = decide(placement, s.carbon, { timeZone: settings.timeZone });
    }
  }
  const policy = evaluate({
    request,
    planner: planned,
    context,
    settings,
    placement: decision,
    history,
    now: GOLDEN_NOW,
  });
  return { s, context, planned, decision, policy };
}

describe("goldens end to end (modules)", () => {
  it.each(SCENARIOS)("%s matches expected.json", async (key) => {
    const { s, context, planned, decision, policy } = await chain(key);
    const e = s.expected;
    expect(check(WorkContext, context)).toBe(true);
    expect(context.siteId).toBe(ANCHOR.siteId);
    expect(check(PlannerResult, planned)).toBe(true);
    expect(check(PolicyResult, policy)).toBe(true);

    expect(planned.kind).toBe(e.planner.kind);
    if (e.planner.action) {
      expect(planned.kind === "plan" ? planned.actions : []).toEqual([e.planner.action]);
    }

    expect({ verdict: policy.verdict, rule: policy.rule }).toEqual({
      verdict: e.policy.verdict,
      rule: e.policy.rule,
    });
    if (e.policy.approvers) expect(policy.approvers).toEqual(e.policy.approvers.map(accountFor));
    if (e.policy.selfApprovable !== undefined) {
      expect(policy.selfApprovable).toBe(e.policy.selfApprovable);
    }
    if (e.policy.risk) expect(policy.risk).toBe(e.policy.risk);

    // placement null: nothing gets placed to run (no plan, or policy denied it).
    const placed = policy.verdict === "deny" ? null : decision;
    if (e.placement === null) {
      expect(placed).toBeNull();
      return;
    }
    expect(placed).not.toBeNull();
    const d = placed as PlacementDecision;
    expect(check(PlacementDecision, d)).toBe(true);
    expect({
      feasible: d.feasible,
      mode: d.mode,
      region: d.chosen?.region,
      nodes: (d.chosen?.nodeIds ?? []).map((id) => nodeName(s.nodes, id)),
    }).toEqual({
      feasible: e.placement.feasible,
      mode: e.placement.mode,
      region: e.placement.region,
      nodes: e.placement.nodes,
    });
    if (e.placement.notBefore) expect(d.chosen?.notBefore).toBe(e.placement.notBefore);
    for (const region of e.placement.excludedRegions ?? []) {
      const options = d.ranked.filter((o) => o.region === region);
      expect(options.length).toBeGreaterThan(0);
      expect(options.every((o) => o.excluded !== null)).toBe(true);
    }
  });
});
