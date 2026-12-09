import { check, SiteSettings } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { PanelApiError } from "../../src/shared/errors";
import { integrationRows } from "../../src/viewmodels/integrations";
import {
  buildEnrolmentRequest,
  enrolmentView,
  fleetSummary,
  newEnrolmentDraft,
  nodeRow,
  pickRegion,
} from "../../src/viewmodels/nodes";
import {
  addApprover,
  catalogRows,
  isDirty,
  movePolicy,
  newEnvironment,
  newPolicy,
  parseList,
  parseWhole,
  policyMatchText,
  problemsAt,
  removeApprover,
  removeAt,
  setEcoMode,
  updateEnvironment,
  updatePolicyMatch,
  validateSettings,
} from "../../src/viewmodels/settings";
import { NOW_MS, nodeInfo, receipt, siteSettings, UTC } from "../fixtures";

const paths = (s: ReturnType<typeof siteSettings>) => validateSettings(s).map((p) => p.path);

describe("validateSettings", () => {
  it("accepts the example settings", () => {
    expect(validateSettings(siteSettings())).toEqual([]);
  });

  it("catches environment mistakes", () => {
    const s = siteSettings();
    const [staging, production] = s.environments;
    if (!staging || !production) throw new Error("fixture has two environments");
    expect(paths({ ...s, environments: [] })).toContain("environments");
    expect(paths({ ...s, environments: [staging, { ...production, name: "staging" }] })).toContain(
      "environments[1].name",
    );
    expect(
      paths({ ...s, environments: [{ ...staging, name: "Staging Env" }, production] }),
    ).toContain("environments[0].name");
    expect(
      paths({ ...s, environments: [{ ...staging, aliases: ["production"] }, production] }),
    ).toContain("environments[0].aliases[0]");
    expect(
      paths({ ...s, environments: [staging, { ...production, aliases: ["stage"] }] }),
    ).toContain("environments[1].aliases[0]");
    expect(paths({ ...s, environments: [staging, { ...production, approvers: [] }] })).toContain(
      "environments[1].approvers",
    );
  });

  it("catches region, policy and reference mistakes", () => {
    const s = siteSettings();
    const [rule, other] = s.approvalPolicies;
    if (!rule || !other) throw new Error("fixture has two rules");
    expect(
      paths({ ...s, regions: [...s.regions, { name: "eu-1", gridZone: "", residencyLabels: [] }] }),
    ).toEqual(
      // Both rows with the duplicate name are marked.
      ["regions[0].name", "regions[2].name", "regions[2].gridZone"],
    );
    expect(paths({ ...s, approvalPolicies: [rule, { ...other, id: "prod-named" }] })).toContain(
      "approvalPolicies[1].id",
    );
    expect(paths({ ...s, approvalPolicies: [{ ...rule, approvers: [] }] })).toContain(
      "approvalPolicies[0].approvers",
    );
    expect(paths({ ...s, approvalPolicies: [{ ...rule, reason: "  " }] })).toContain(
      "approvalPolicies[0].reason",
    );
    expect(
      paths({
        ...s,
        approvalPolicies: [{ ...rule, match: { environments: ["qa"], services: ["billing"] } }],
      }),
    ).toEqual(["approvalPolicies[0].match.environments", "approvalPolicies[0].match.services"]);
    expect(
      paths({ ...s, autoApprove: { actionTypes: ["run_suite"], environments: ["qa"] } }),
    ).toEqual(["autoApprove.environments"]);
  });

  it("catches numbers out of range and a bad time zone", () => {
    const s = siteSettings();
    expect(
      paths({
        ...s,
        timeZone: "Mars/Olympus",
        carbonWeight: 1.5,
        planTtlSec: 60,
        handoffAfterSec: 3600,
        limits: { runsConcurrent: 0, runsPerHour: 501, queueCap: 2.5 },
      }),
    ).toEqual([
      "timeZone",
      "carbonWeight",
      "planTtlSec",
      "handoffAfterSec",
      "limits.runsConcurrent",
      "limits.runsPerHour",
      "limits.queueCap",
    ]);
  });

  it("finds the problems for one field", () => {
    const problems = validateSettings({ ...siteSettings(), environments: [], planTtlSec: 1 });
    expect(problemsAt(problems, "environments")).toEqual(["Add at least one environment."]);
    expect(problemsAt(problems, "planTtlSec")).toHaveLength(1);
    expect(problemsAt(problems, "limits")).toEqual([]);
  });
});

describe("settings edits", () => {
  it("defaults production to a named approver who isn't the requester", () => {
    const s = { ...siteSettings(), environments: [newEnvironment()] };
    const next = updateEnvironment(s, 0, { production: true });
    expect(next.environments[0]).toMatchObject({
      production: true,
      requireNamedApprover: true,
      allowSelfApproval: false,
    });
    expect(s.environments[0]?.production).toBe(false);
  });

  it("adds and removes approvers without duplicates", () => {
    expect(addApprover(["a"], " b ")).toEqual(["a", "b"]);
    expect(addApprover(["a"], "a")).toEqual(["a"]);
    expect(addApprover(["a"], "  ")).toEqual(["a"]);
    expect(removeApprover(["a", "b"], "a")).toEqual(["b"]);
  });

  it("moves rules up and down, and ignores moves off the ends", () => {
    const s = siteSettings();
    const ids = (x: typeof s) => x.approvalPolicies.map((p) => p.id);
    expect(ids(movePolicy(s, 1, -1))).toEqual(["staging-suites", "prod-named"]);
    expect(ids(movePolicy(s, 0, 1))).toEqual(["staging-suites", "prod-named"]);
    expect(movePolicy(s, 0, -1)).toBe(s);
    expect(movePolicy(s, 1, 1)).toBe(s);
  });

  it("writes an emptied match field as a missing key", () => {
    const next = updatePolicyMatch(siteSettings(), 0, { environments: [], minRisk: "high" });
    expect(next.approvalPolicies[0]?.match).toEqual({ actionTypes: ["deploy"], minRisk: "high" });
    expect(check(SiteSettings, next)).toBe(true);
  });

  it("gives a new rule a free id and removes rows", () => {
    const s = siteSettings();
    const rule = newPolicy([...s.approvalPolicies, { ...newPolicy([]), id: "rule-3" }]);
    expect(rule.id).toBe("rule-4");
    expect(removeAt(s, "regions", 0).regions.map((r) => r.name)).toEqual(["in-1"]);
  });

  it("sets the carbon weight from the eco mode preset", () => {
    expect(setEcoMode(siteSettings(), "green")).toMatchObject({
      ecoMode: "green",
      carbonWeight: 0.75,
    });
    expect(setEcoMode(siteSettings(), "fast").carbonWeight).toBe(0.125);
  });

  it("parses lists and whole numbers from text fields", () => {
    expect(parseList("prod, live,\nprod ,, ")).toEqual(["prod", "live"]);
    expect(parseWhole(" 42 ")).toBe(42);
    expect(parseWhole("4.5")).toBeNull();
    expect(parseWhole("")).toBeNull();
  });

  it("knows when the draft changed", () => {
    const s = siteSettings();
    expect(isDirty(s, siteSettings())).toBe(false);
    expect(isDirty(s, setEcoMode(s, "green"))).toBe(true);
    expect(isDirty(null, s)).toBe(false);
  });

  it("describes rules and the catalog read-only", () => {
    expect(
      policyMatchText({ environments: ["production"], actionTypes: ["deploy"], minBlastRadius: 3 }),
    ).toBe("in production · Deploy · blast radius 3 or more");
    expect(policyMatchText({})).toBe("Every request");
    const rows = catalogRows(siteSettings().services);
    expect(rows[0]).toMatchObject({
      name: "checkout",
      kind: "Service",
      runtime: "node · supervised",
      versions: "2 versions, latest 2.3",
    });
    expect(rows[1]).toMatchObject({ kind: "Test suite", versions: "No versions" });
  });
});

describe("nodes and enrolment", () => {
  it("shows node health", () => {
    const row = nodeRow(nodeInfo(), { ...UTC, nowMs: NOW_MS });
    expect(row).toMatchObject({
      name: "eu-1-a",
      kind: "Shared sandbox (development)",
      status: { text: "Online", appearance: "success" },
      lastHeartbeat: "just now",
      load: "0.42 (1 running)",
      environments: "staging, production",
      services: "checkout 2.2",
    });
    expect(
      nodeRow(nodeInfo({ lastHeartbeatAt: null }), { ...UTC, nowMs: NOW_MS }).lastHeartbeat,
    ).toBe("Never");
    expect(
      fleetSummary([
        nodeInfo(),
        nodeInfo({ status: "offline", kind: "enrolled", siteId: "site-1" }),
      ]).text,
    ).toBe("1 of 2 nodes online, 1 from the shared sandbox");
  });

  it("builds a valid enrolment request, filling the grid zone from the region", () => {
    const regions = siteSettings().regions;
    let draft = newEnrolmentDraft(regions);
    expect(draft).toMatchObject({ region: "eu-1", gridZone: "DE", ttlHours: 1 });
    draft = pickRegion(draft, "in-1", regions);
    expect(draft.gridZone).toBe("IN-SO");
    const empty = buildEnrolmentRequest(draft);
    expect(empty.request).toBeNull();
    expect(empty.problems).toEqual(["Pick the environment this server runs."]);
    expect(
      buildEnrolmentRequest({ ...draft, environments: ["staging", "production"] }).problems,
    ).toEqual(["A server runs one environment. Enrol one server per environment."]);
    const ok = buildEnrolmentRequest({
      ...draft,
      name: "web-01",
      environments: ["production"],
      ttlHours: 4,
    });
    expect(ok.request).toEqual({
      ttlSec: 14_400,
      name: "web-01",
      region: "in-1",
      gridZone: "IN-SO",
      environments: ["production"],
    });
    expect(
      buildEnrolmentRequest({ ...draft, name: "web 01; rm", environments: ["staging"] }).problems,
    ).toHaveLength(1);
    expect(
      buildEnrolmentRequest({ ...draft, environments: ["staging"], ttlHours: 48 }).request,
    ).toBeNull();
  });

  it("warns that the install command is shown once", () => {
    const view = enrolmentView(
      {
        token: "t",
        expiresAt: "2026-12-08T11:00:00Z",
        fleetUrl: "https://fleet.example.com:8443",
        caFingerprint: `sha256:${"ab".repeat(32)}`,
        installCommand: "install --token t",
      },
      UTC,
    );
    expect(view.warning).toContain("won't show again");
    expect(view.expires).toBe("8 Dec 2026, 11:00 UTC");
  });
});

describe("integrationRows", () => {
  const base = {
    settings: siteSettings(),
    settingsError: null,
    nodes: [nodeInfo()],
    nodesError: null,
    latestReceipt: receipt(),
    latestReceiptError: null,
  };
  const byKey = (rows: ReturnType<typeof integrationRows>) =>
    Object.fromEntries(rows.map((r) => [r.key, r.status.text]));

  it("reports only what the cloud answered", () => {
    expect(byKey(integrationRows(base, UTC))).toEqual({
      remote: "Answering",
      agent: "Declared",
      fleet: "Answering",
      sandbox: "Attached (development)",
      demo: "Not set up",
      "engine-planner": "In use",
      "engine-context": "In use",
      "engine-carbon": "Local implementation",
      sync: "Scheduled",
      graph: "Not included",
    });
  });

  it("says when the fleet is down or nothing is known yet", () => {
    const rows = integrationRows(
      {
        ...base,
        nodes: null,
        nodesError: new PanelApiError({
          code: "UPSTREAM",
          message: "x",
          status: 502,
          retryable: true,
        }),
        latestReceipt: null,
      },
      UTC,
    );
    expect(byKey(rows)).toMatchObject({ fleet: "Down", engines: "Unknown" });
  });

  it("says when the service itself didn't answer", () => {
    const rows = integrationRows(
      {
        ...base,
        settings: null,
        settingsError: new PanelApiError({
          code: "UNAVAILABLE",
          message: "x",
          status: 0,
          retryable: true,
        }),
      },
      UTC,
    );
    expect(byKey(rows).remote).toBe("Not answering");
    expect(rows.find((r) => r.key === "sandbox")).toBeUndefined();
  });
});
