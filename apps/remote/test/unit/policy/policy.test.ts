// C6: every rule has a passing and a failing test (agent.md), plus the policy edge cases.
import {
  type Action,
  check,
  type Freeze,
  type PlacementDecision,
  type PlannerResult,
  PolicyResult,
  type SiteSettings,
} from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { evaluate, POLICY_VERSION } from "../../../src/policy/index.js";
import type { PolicyInput, ServiceHistory } from "../../../src/ports.js";
import {
  APPROVER,
  demoSettings,
  GOLDEN_NOW,
  loadScenario,
  REQUESTER,
  requestFor,
} from "../goldens/fixtures.js";

const EU_NODES = ["nod_01KEQ000000000000000000E1A", "nod_01KEQ000000000000000000E1B"];

function placement(over: Partial<PlacementDecision> = {}): PlacementDecision {
  return {
    feasible: true,
    mode: "now_greenest",
    chosen: { region: "eu-1", nodeIds: EU_NODES, notBefore: GOLDEN_NOW },
    ranked: [],
    reasons: [{ text: "eu-1 now: 380 g/kWh, versus 690 on in-1." }],
    estimates: {
      wallSec: 120,
      cpuSec: 30,
      energy_kWh: 0.003,
      est_gCO2e: 1.1,
      cost: { amount: 0.003, currency: "USD" },
    },
    savingsVsNow: null,
    carbon: {
      source: "replay",
      fetchedAt: GOLDEN_NOW,
      replay: true,
      stale: false,
      available: true,
      horizonEnd: null,
    },
    engine: "ecoroute",
    ...over,
  };
}

const plan = (action: Action): PlannerResult => ({
  kind: "plan",
  actions: [action],
  summary: "A plan.",
  reasons: [],
  aliases: [],
  meta: { engine: "rules", attempts: 1 },
});

const DEPLOY_STAGING: Action = {
  type: "deploy",
  service: "checkout",
  version: "2.3",
  environment: "staging",
  strategy: "canary",
};
const DEPLOY_PROD: Action = { ...DEPLOY_STAGING, environment: "production" };
const SUITE: Action = {
  type: "run_suite",
  suite: "regression",
  version: "4.2",
  environment: "staging",
};

const goodHistory = (env: string): Record<string, ServiceHistory> => ({
  checkout: {
    service: "checkout",
    environment: env,
    lastGoodVersion: "2.2",
    recentFailures: [],
    medianCpuSeconds: 24,
  },
});

function input(over: Partial<PolicyInput> = {}): PolicyInput {
  const s = loadScenario("DEMO-1");
  return {
    request: requestFor(s),
    planner: plan(DEPLOY_STAGING),
    context: s.context,
    settings: demoSettings(),
    placement: placement(),
    history: goodHistory("staging"),
    now: GOLDEN_NOW,
    ...over,
  };
}

const withSettings = (f: (s: SiteSettings) => SiteSettings) => f(demoSettings());

function outcome(r: PolicyResult, rule: string) {
  return r.rules.find((x) => x.rule === rule)?.outcome;
}

describe("evaluate: result shape", () => {
  it("returns a valid PolicyResult and is deterministic", () => {
    const a = evaluate(input());
    expect(check(PolicyResult, a)).toBe(true);
    expect(evaluate(input())).toEqual(a);
    expect(a.policyVersion).toBe(POLICY_VERSION);
    expect(a.minApprovals).toBe(1);
  });

  it("does not mutate its input", () => {
    const i = input();
    const before = JSON.stringify(i);
    evaluate(i);
    expect(JSON.stringify(i)).toBe(before);
  });
});

describe("rule unsupported", () => {
  it("passes a typed plan", () => {
    expect(outcome(evaluate(input()), "unsupported")).toBe("pass");
  });
  it("denies an unsupported request (DEMO-5) and skips the rest", () => {
    const r = evaluate(
      input({
        planner: {
          kind: "unsupported",
          reason: "Freeing disk space isn't a deploy.",
          meta: { engine: "rules", attempts: 1 },
        },
        placement: null,
      }),
    );
    expect(r.verdict).toBe("deny");
    expect(r.rule).toBe("unsupported");
    expect(r.reasons[0]?.text).toBe("No allowed action matches this request.");
    expect(outcome(r, "freeze")).toBe("skipped");
  });
  it("denies a clarifying question", () => {
    const r = evaluate(
      input({
        planner: {
          kind: "clarify",
          question: "Which version?",
          missing: ["version"],
          options: [],
          meta: { engine: "rules", attempts: 1 },
        },
      }),
    );
    expect([r.verdict, r.rule]).toEqual(["deny", "unsupported"]);
  });
  it("denies an action type outside the three, even from the model", () => {
    const bogus = { type: "shell", command: "rm -rf /" } as unknown as Action;
    const r = evaluate(
      input({ planner: { ...plan(bogus), meta: { engine: "llm", attempts: 1 } } }),
    );
    expect([r.verdict, r.rule]).toEqual(["deny", "unsupported"]);
  });
  it("denies two actions in one plan (E4.4)", () => {
    const p = { ...plan(DEPLOY_STAGING), actions: [DEPLOY_STAGING, SUITE] } as PlannerResult;
    expect(evaluate(input({ planner: p })).rule).toBe("unsupported");
  });
});

describe("rule allowlist", () => {
  it("passes a catalog service and version", () => {
    expect(outcome(evaluate(input()), "allowlist")).toBe("pass");
  });
  it("denies a service outside the catalog and says what the site can run (E9.3)", () => {
    const r = evaluate(input({ planner: plan({ ...DEPLOY_STAGING, service: "billing" }) }));
    expect([r.verdict, r.rule]).toEqual(["deny", "allowlist"]);
    expect(r.reasons[0]?.text).toContain("NEXUS can run checkout, payments and regression here");
  });
  it("denies a version the catalog doesn't have (E4.2)", () => {
    const r = evaluate(input({ planner: plan({ ...DEPLOY_STAGING, version: "9.9" }) }));
    expect(r.rule).toBe("allowlist");
    expect(r.reasons[0]?.text).toContain("checkout has 2.2, 2.3 and 2.4");
  });
  it("denies deploying a test suite", () => {
    const r = evaluate(
      input({ planner: plan({ ...DEPLOY_STAGING, service: "regression", version: "4.2" }) }),
    );
    expect(r.rule).toBe("allowlist");
  });
  it("denies a rollback with no target version (E4.5)", () => {
    const r = evaluate(
      input({ planner: plan({ type: "rollback", service: "checkout", environment: "staging" }) }),
    );
    expect(r.rule).toBe("allowlist");
  });
});

describe("rule environment", () => {
  it("passes a known environment the service is set up for", () => {
    expect(outcome(evaluate(input()), "environment")).toBe("pass");
  });
  it("denies an environment that isn't in Settings", () => {
    const r = evaluate(input({ planner: plan({ ...DEPLOY_STAGING, environment: "qa" }) }));
    expect([r.verdict, r.rule]).toEqual(["deny", "environment"]);
  });
  it("denies a service in an environment its catalog entry doesn't list", () => {
    const r = evaluate(input({ planner: plan({ ...SUITE, environment: "production" }) }));
    expect(r.rule).toBe("environment");
  });
});

describe("rule freeze", () => {
  const demo4 = loadScenario("DEMO-4");
  const paymentsFreeze = demo4.context.freezes[0] as Freeze;
  const withFreezes = (freezes: Freeze[], extra: Partial<PolicyInput> = {}) => {
    const base = input(extra);
    return { ...base, context: { ...(base.context ?? loadScenario("DEMO-1").context), freezes } };
  };

  it("passes when the only freeze covers another service", () => {
    expect(outcome(evaluate(withFreezes([paymentsFreeze])), "freeze")).toBe("pass");
  });
  it("denies a frozen service and environment, linking the page (DEMO-4)", () => {
    const r = evaluate(
      withFreezes([paymentsFreeze], {
        planner: plan({
          type: "deploy",
          service: "payments",
          version: "1.8",
          environment: "production",
          strategy: "canary",
        }),
        history: {},
      }),
    );
    expect([r.verdict, r.rule]).toEqual(["deny", "freeze"]);
    expect(r.reasons[0]?.text).toBe(
      "Payments is frozen in production until Wed 16 Dec, 00:00 IST.",
    );
    expect(r.reasons[0]?.source?.url).toContain("/pages/1001");
  });
  it("is not overridden by urgency", () => {
    const urgent = placement({ mode: "now_fastest" });
    const demo3 = loadScenario("DEMO-3");
    const r = evaluate({
      ...withFreezes([{ ...paymentsFreeze, service: "*", environment: "*" }], {
        placement: urgent,
      }),
      context: {
        ...demo3.context,
        freezes: [{ ...paymentsFreeze, service: "*", environment: "*" }],
      },
    });
    expect(r.rule).toBe("freeze");
  });
  it("names every matching freeze page (E3.7)", () => {
    const second: Freeze = {
      ...paymentsFreeze,
      service: "checkout",
      environment: "*",
      source: {
        kind: "freeze",
        title: "Ops freeze",
        url: "https://example.atlassian.net/wiki/pages/1002",
        id: "1002",
      },
    };
    const r = evaluate(
      withFreezes([{ ...paymentsFreeze, service: "*" }, second], {
        planner: plan(DEPLOY_PROD),
        history: goodHistory("production"),
      }),
    );
    expect(r.reasons.filter((x) => x.code === "freeze").map((x) => x.source?.id)).toEqual([
      "1001",
      "1002",
    ]);
  });
  it("denies a scheduled start that falls inside a future freeze (E6.7)", () => {
    const later: Freeze = {
      ...paymentsFreeze,
      service: "regression",
      environment: "staging",
      from: "2026-12-08T19:00:00Z",
      to: "2026-12-08T23:00:00Z",
    };
    const sched = placement({
      mode: "scheduled_greenest",
      chosen: {
        region: "eu-1",
        nodeIds: [EU_NODES[0] as string],
        notBefore: "2026-12-08T20:00:00Z",
      },
    });
    const r = evaluate(
      withFreezes([later], { planner: plan(SUITE), placement: sched, history: {} }),
    );
    expect(r.rule).toBe("freeze");
    expect(r.reasons[0]?.text).toContain("would start inside a freeze");
  });
  it("fails closed on an unreadable freeze row in production (E3.5)", () => {
    const base = input({ planner: plan(DEPLOY_PROD), history: goodHistory("production") });
    const ctx = base.context;
    if (!ctx) throw new Error("no context");
    const r = evaluate({
      ...base,
      context: {
        ...ctx,
        freezeErrors: [
          {
            row: 3,
            message: "bad date",
            environment: null,
            source: { kind: "freeze", title: "Change freeze calendar" },
          },
        ],
      },
    });
    expect([r.verdict, r.rule]).toEqual(["deny", "freeze"]);
    expect(r.reasons[0]?.text).toContain("Couldn't read row 3 of the freeze page");
  });
  it("warns and goes on for an unreadable row in staging (E3.5)", () => {
    const base = input();
    const ctx = base.context;
    if (!ctx) throw new Error("no context");
    const r = evaluate({
      ...base,
      context: {
        ...ctx,
        freezeErrors: [
          {
            row: 2,
            message: "bad date",
            environment: "staging",
            source: { kind: "freeze", title: "Change freeze calendar" },
          },
        ],
      },
    });
    expect(r.verdict).toBe("needs_approval");
    expect(r.rules.some((x) => x.rule === "freeze" && x.outcome === "warn")).toBe(true);
  });
  it("fails closed when the freeze calendar couldn't be read at all", () => {
    expect(evaluate(input({ context: null })).rule).toBe("freeze");
  });
});

describe("rule residency", () => {
  const demo7 = loadScenario("DEMO-7");
  const prodInput = (over: Partial<PolicyInput> = {}) =>
    input({
      planner: plan(DEPLOY_PROD),
      context: demo7.context,
      history: goodHistory("production"),
      request: requestFor(demo7),
      ...over,
    });

  it("passes when placement stays in the allowed regions (DEMO-7)", () => {
    const r = evaluate(prodInput());
    expect(outcome(r, "residency")).toBe("pass");
  });
  it("denies when no allowed node is free", () => {
    const r = evaluate(
      prodInput({
        placement: placement({
          feasible: false,
          chosen: null,
          reasons: [{ text: "Every eu-1 node is offline." }],
        }),
      }),
    );
    expect([r.verdict, r.rule]).toEqual(["deny", "residency"]);
    expect(r.reasons[0]?.text).toBe("No allowed node is free in eu-1.");
  });
  it("denies a chosen region outside the allowed ones", () => {
    const r = evaluate(
      prodInput({
        placement: placement({
          chosen: {
            region: "in-1",
            nodeIds: ["nod_01KEQ000000000000000000N1A"],
            notBefore: GOLDEN_NOW,
          },
        }),
      }),
    );
    expect(r.rule).toBe("residency");
  });
  it("denies when nothing could be placed at all", () => {
    const r = evaluate(input({ placement: null }));
    expect(r.rule).toBe("residency");
    expect(r.reasons[0]?.text).toBe("No node can run this right now.");
  });
});

describe("rule security", () => {
  it("passes a request from a work item with path-only health checks", () => {
    expect(outcome(evaluate(input()), "security")).toBe("pass");
  });
  it("denies a request with no work item (E2.4)", () => {
    const base = input();
    const r = evaluate({
      ...base,
      request: { ...base.request, issueKey: null, issueId: null },
      context: null,
    });
    expect([r.verdict, r.rule]).toEqual(["deny", "security"]);
  });
  it("denies a runbook health check that is a URL (E12.1)", () => {
    const base = input();
    const ctx = base.context;
    if (!ctx) throw new Error("no context");
    const runbooks = [
      {
        service: "checkout",
        healthChecks: [
          {
            path: "http://169.254.169.254/latest",
            expectStatus: 200,
            probes: 1,
            intervalSec: 1,
            timeoutSec: 1,
          },
        ],
        source: { kind: "runbook" as const, title: "Checkout runbook" },
      },
    ];
    const r = evaluate({ ...base, context: { ...ctx, runbooks } });
    expect(r.rule).toBe("security");
  });
});

describe("approval policies (D20)", () => {
  it("lets the requester approve a staging deploy (DEMO-1)", () => {
    const r = evaluate(input());
    expect(r).toMatchObject({
      verdict: "needs_approval",
      rule: "policy:staging-requester",
      approvers: [REQUESTER],
      selfApprovable: true,
    });
  });
  it("auto-approves staging test runs (DEMO-2)", () => {
    const r = evaluate(input({ planner: plan(SUITE), history: {} }));
    expect(r).toMatchObject({
      verdict: "allow",
      rule: "policy:staging-suites-auto",
      approvers: [],
    });
  });
  it("names the release manager for production, never the requester (DEMO-7)", () => {
    const r = evaluate(input({ planner: plan(DEPLOY_PROD), history: goodHistory("production") }));
    expect(r).toMatchObject({
      verdict: "needs_approval",
      rule: "policy:prod-named",
      approvers: [APPROVER],
      selfApprovable: false,
    });
  });
  it("denies when the only production approver is the requester (E5.1)", () => {
    const base = input({ planner: plan(DEPLOY_PROD), history: goodHistory("production") });
    const r = evaluate({
      ...base,
      request: { ...base.request, requester: { accountId: APPROVER, accountType: "atlassian" } },
    });
    expect(r.verdict).toBe("deny");
    expect(r.reasons[0]?.text).toContain("Add a second approver for production");
  });
  it("denies production when no approver is set (E3.8)", () => {
    const settings = withSettings((s) => ({
      ...s,
      approvalPolicies: s.approvalPolicies.filter((p) => p.id !== "prod-named"),
      environments: s.environments.map((e) => (e.production ? { ...e, approvers: [] } : e)),
    }));
    const r = evaluate(
      input({ settings, planner: plan(DEPLOY_PROD), history: goodHistory("production") }),
    );
    expect([r.verdict, r.rule]).toEqual(["deny", "approver"]);
    expect(r.reasons[0]?.text).toBe("No approver is set for production. Add one in Settings.");
  });
  it("falls back to the component lead when Settings names nobody", () => {
    const settings = withSettings((s) => ({
      ...s,
      approvalPolicies: [],
      environments: s.environments.map((e) => (e.production ? { ...e, approvers: [] } : e)),
    }));
    const base = input({
      settings,
      planner: plan(DEPLOY_PROD),
      history: goodHistory("production"),
    });
    const ctx = base.context;
    if (!ctx) throw new Error("no context");
    const r = evaluate({
      ...base,
      context: { ...ctx, issue: { ...ctx.issue, componentLeads: ["acct-lead"] } },
    });
    expect(r).toMatchObject({ verdict: "needs_approval", approvers: ["acct-lead"] });
  });
  it("never lets an app or automation approve its own change (E2.3)", () => {
    const base = input();
    const ctx = base.context;
    if (!ctx) throw new Error("no context");
    const r = evaluate({
      ...base,
      request: { ...base.request, requester: { accountId: "acct-automation", accountType: "app" } },
      context: { ...ctx, issue: { ...ctx.issue, componentLeads: ["acct-lead"] } },
    });
    expect(r).toMatchObject({
      verdict: "needs_approval",
      selfApprovable: false,
      approvers: ["acct-lead"],
    });
  });
  it("turns an auto-approve rule into a named approval in production", () => {
    const settings = withSettings((s) => ({
      ...s,
      approvalPolicies: [
        {
          id: "all-auto",
          description: "",
          match: {},
          effect: "auto_approve",
          reason: "Everything goes.",
        },
      ],
    }));
    const r = evaluate(
      input({ settings, planner: plan(DEPLOY_PROD), history: goodHistory("production") }),
    );
    expect(r).toMatchObject({
      verdict: "needs_approval",
      rule: "production_approval",
      approvers: [APPROVER],
    });
    expect(outcome(r, "policy:all-auto")).toBe("warn");
  });
  it("applies a deny policy", () => {
    const settings = withSettings((s) => ({
      ...s,
      approvalPolicies: [
        {
          id: "no-blue-green",
          description: "",
          match: { services: ["checkout"] },
          effect: "deny",
          reason: "Checkout deploys are paused.",
        },
      ],
    }));
    const r = evaluate(input({ settings }));
    expect([r.verdict, r.rule]).toEqual(["deny", "policy:no-blue-green"]);
  });
  it("matches on risk, tier, services, configuration items, blast radius and dependency impact", () => {
    const rule = (id: string, match: SiteSettings["approvalPolicies"][number]["match"]) => ({
      id,
      description: "",
      match,
      effect: "named" as const,
      approvers: ["acct-sre"],
      reason: `${id} applies.`,
    });
    const cases: [
      SiteSettings["approvalPolicies"][number]["match"],
      boolean,
      Partial<PolicyInput>,
    ][] = [
      [{ minRisk: "high" }, true, { history: {} }],
      [{ minRisk: "high" }, false, {}],
      [{ serviceTiers: ["critical"] }, true, {}],
      [{ serviceTiers: ["low"] }, false, {}],
      [{ services: ["checkout"] }, true, {}],
      [{ services: ["payments"] }, false, {}],
      [{ configurationItems: ["CI-CHECKOUT-WEB"] }, true, {}],
      [{ configurationItems: ["CI-OTHER"] }, false, {}],
      [{ minBlastRadius: 2 }, true, {}],
      [{ minBlastRadius: 3 }, false, {}],
      [
        { dependencyImpact: "critical" },
        true,
        { planner: plan({ ...DEPLOY_STAGING, service: "payments", version: "1.8" }), history: {} },
      ],
      [{ dependencyImpact: "some" }, false, {}],
    ];
    for (const [match, applies, over] of cases) {
      const settings = withSettings((s) => ({ ...s, approvalPolicies: [rule("r", match)] }));
      const r = evaluate(input({ settings, ...over }));
      expect({ match, rule: r.rule }).toEqual({ match, rule: applies ? "policy:r" : "approver" });
    }
  });
  it("uses the auto-approve setting when no policy matches", () => {
    const settings = withSettings((s) => ({ ...s, approvalPolicies: [] }));
    const r = evaluate(input({ settings, planner: plan(SUITE), history: {} }));
    expect([r.verdict, r.rule]).toEqual(["allow", "auto_approve"]);
  });
  it("uses the environment's defaults when no policy matches", () => {
    const settings = withSettings((s) => ({ ...s, approvalPolicies: [] }));
    const staging = evaluate(input({ settings }));
    expect(staging).toMatchObject({
      verdict: "needs_approval",
      rule: "approver",
      approvers: [REQUESTER],
      selfApprovable: true,
    });
    const prod = evaluate(
      input({ settings, planner: plan(DEPLOY_PROD), history: goodHistory("production") }),
    );
    expect(prod).toMatchObject({
      verdict: "needs_approval",
      rule: "approver",
      approvers: [APPROVER],
      selfApprovable: false,
    });
  });
});

describe("risk", () => {
  it("is low for staging and medium for production with a last good version", () => {
    expect(evaluate(input()).risk).toBe("low");
    expect(
      evaluate(input({ planner: plan(DEPLOY_PROD), history: goodHistory("production") })).risk,
    ).toBe("medium");
  });
  it("becomes high when a deploy has nothing to roll back to (rollback_ready)", () => {
    const r = evaluate(input({ history: {} }));
    expect(r.risk).toBe("high");
    expect(outcome(r, "rollback_ready")).toBe("applied");
  });
  it("rises one level after a recent failure, and ignores failures older than 7 days", () => {
    const recent = goodHistory("staging");
    (recent.checkout as ServiceHistory).recentFailures = [
      { receiptId: "rcp_x", outcome: "rolled_back", at: "2026-12-05T10:00:00Z" },
    ];
    expect(evaluate(input({ history: recent })).risk).toBe("medium");
    const old = goodHistory("staging");
    (old.checkout as ServiceHistory).recentFailures = [
      { receiptId: "rcp_y", outcome: "failed", at: "2026-11-20T10:00:00Z" },
    ];
    expect(evaluate(input({ history: old })).risk).toBe("low");
  });
  it("rises when a critical service depends on the target", () => {
    const r = evaluate(
      input({
        planner: plan({ ...DEPLOY_STAGING, service: "payments", version: "1.8" }),
        history: {
          payments: {
            service: "payments",
            environment: "staging",
            lastGoodVersion: "1.7",
            recentFailures: [],
            medianCpuSeconds: 20,
          },
        },
      }),
    );
    expect(r.risk).toBe("medium");
    expect(r.blastRadius.dependents).toEqual(["checkout"]);
  });
  it("reports the blast radius from placement and the catalog", () => {
    expect(evaluate(input()).blastRadius).toEqual({
      nodes: 2,
      services: ["checkout"],
      dependents: [],
      configurationItems: ["CI-CHECKOUT-WEB"],
    });
  });
});
