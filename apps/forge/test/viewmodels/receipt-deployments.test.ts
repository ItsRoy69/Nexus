import { describe, expect, it } from "vitest";
import {
  deploymentRow,
  EMPTY_FILTERS,
  filtersToQuery,
  rollupView,
  startOfDayUtc,
  verificationView,
} from "../../src/viewmodels/deployments";
import { DASH } from "../../src/viewmodels/format";
import { buildReceiptView, isLocalEngine } from "../../src/viewmodels/receipt";
import { PLAN_HASH, PREV_HASH, RECEIPT_HASH, receipt, receiptSummary, UTC } from "../fixtures";

describe("buildReceiptView", () => {
  it("shows outcome, hashes, signature and chain position", () => {
    const view = buildReceiptView(receipt(), UTC);
    expect(view.title).toBe("Receipt NX-7F3K-2Q");
    expect(view.outcome.text).toBe("Succeeded");
    expect(view.uncertainNote).toBeNull();
    expect(view.plan?.hash).toEqual({ short: PLAN_HASH.slice(0, 12), full: PLAN_HASH });
    expect(view.ledger.hash.full).toBe(RECEIPT_HASH);
    expect(view.ledger.prevHash?.full).toBe(PREV_HASH);
    expect(view.ledger.chainIndex).toBe("4");
    expect(view.ledger.signatureText).toBe("Signed with Ed25519, key ledger-2026-12");
    expect(view.invocation).toBe("Assigned to NEXUS");
    expect(view.approvals[0]).toMatchObject({ by: "acc-approver", via: "Issue panel" });
    expect(view.run?.steps.map((s) => [s.stepId, s.status.text, s.attempts])).toEqual([
      ["s01", "Done", "1 attempt"],
      ["s02", "Done", "2 attempts"],
    ]);
    expect(view.actuals.find((f) => f.label === "CPU time")?.value).toBe("1 min");
  });

  it("labels local engines (D23) and replayed carbon", () => {
    const view = buildReceiptView(receipt(), UTC);
    expect(view.engines).toEqual([
      { label: "Planner", value: "claude-opus", local: false },
      { label: "Context", value: "jira", local: false },
      { label: "Carbon", value: "replay", local: true },
    ]);
    expect(view.placement?.carbon).toContain("(replayed data)");
    for (const name of ["rule-planner", "fixture", "replay", "stub", "local-jira-sink"]) {
      expect(isLocalEngine(name)).toBe(true);
    }
    for (const name of ["claude-opus", "electricitymaps-latest", "jira", "ecoroute"]) {
      expect(isLocalEngine(name)).toBe(false);
    }
  });

  it("warns when the outcome isn't certain, and handles unsigned sample receipts", () => {
    const view = buildReceiptView(
      receipt({
        outcomeCertain: false,
        outcome: "failed",
        sample: true,
        signature: null,
        prevHash: null,
      }),
      UTC,
    );
    expect(view.uncertainNote).toContain("couldn't confirm");
    expect(view.ledger.signature).toBeNull();
    expect(view.ledger.signatureText).toBe("Not signed");
    expect(view.ledger.prevHash).toBeNull();
    expect(view.ledger.chainIndex).toBe("Not in the ledger (sample)");
  });

  it("keeps error codes on failed steps", () => {
    const base = receipt();
    const run = base.run;
    if (!run) throw new Error("fixture has a run");
    const view = buildReceiptView(
      receipt({
        run: {
          ...run,
          steps: [
            {
              stepId: "s03",
              kind: "health_check",
              phase: "forward",
              nodeId: "eu-1-a",
              label: "Check health",
              status: "failed",
              attempts: 3,
              errorCode: "HEALTH_CHECK_FAILED",
            },
            {
              stepId: "c01",
              kind: "switch_traffic",
              phase: "compensate",
              nodeId: "eu-1-a",
              label: "Switch traffic back",
              status: "succeeded",
              attempts: 1,
              errorCode: null,
            },
          ],
        },
      }),
      UTC,
    );
    expect(view.run?.steps.map((s) => [s.phase, s.errorCode])).toEqual([
      ["Forward", "HEALTH_CHECK_FAILED"],
      ["Rollback", null],
    ]);
  });
});

describe("deployments filters", () => {
  it("sends only the project and page size when nothing is set", () => {
    expect(filtersToQuery("DEMO", EMPTY_FILTERS, "UTC")).toEqual({
      filter: { projectKey: "DEMO", limit: 25 },
      problems: [],
    });
  });

  it("turns whole days in the viewer's zone into a UTC range", () => {
    const { filter, problems } = filtersToQuery(
      "DEMO",
      {
        service: " checkout ",
        environment: "Production",
        outcome: "failed",
        from: "2026-12-02",
        to: "2026-12-05",
      },
      "Asia/Kolkata",
      "cursor-2",
    );
    expect(problems).toEqual([]);
    expect(filter).toEqual({
      projectKey: "DEMO",
      limit: 25,
      service: "checkout",
      environment: "production",
      outcome: "failed",
      from: "2026-12-01T18:30:00Z",
      to: "2026-12-05T18:30:00Z",
      cursor: "cursor-2",
    });
  });

  it("finds midnight across daylight-saving changes", () => {
    expect(startOfDayUtc("2026-03-08", "America/New_York")).toBe("2026-03-08T05:00:00Z");
    expect(startOfDayUtc("2026-03-09", "America/New_York")).toBe("2026-03-09T04:00:00Z");
    expect(startOfDayUtc("2026-10-25", "Europe/Berlin")).toBe("2026-10-24T22:00:00Z");
    expect(startOfDayUtc("2026-10-25", "Europe/Berlin", 1)).toBe("2026-10-25T23:00:00Z");
    expect(startOfDayUtc("2026-12-08", "Nowhere/Special")).toBe("2026-12-08T00:00:00Z");
    expect(startOfDayUtc("2026-02-30", "UTC")).toBeNull();
    expect(startOfDayUtc("08/12/2026", "UTC")).toBeNull();
  });

  it("reports bad input instead of sending it", () => {
    const { problems } = filtersToQuery(
      "DEMO",
      {
        service: "Check out!",
        environment: "pr od",
        outcome: "",
        from: "2026-12-09",
        to: "2026-12-01",
      },
      "UTC",
    );
    expect(problems).toEqual([
      "A service name uses lowercase letters, digits and dashes, like checkout.",
      "An environment name uses lowercase letters, digits and dashes, like staging.",
      "The start date is after the end date.",
    ]);
  });
});

describe("deployment rows, roll-up and ledger check", () => {
  it("maps a receipt summary to a row, with dashes for missing values", () => {
    expect(deploymentRow(receiptSummary(), UTC)).toMatchObject({
      auditId: "NX-7F3K-2Q",
      action: "Deploy",
      outcome: { text: "Succeeded", appearance: "success" },
      carbon: "1.10 g CO2e",
    });
    const empty = deploymentRow(
      receiptSummary({ issueKey: null, action: null, service: null, region: null, gCO2e: null }),
      UTC,
    );
    expect([empty.issueKey, empty.action, empty.service, empty.region, empty.carbon]).toEqual([
      DASH,
      DASH,
      DASH,
      DASH,
      "Not measured",
    ]);
  });

  it("summarises a release", () => {
    const view = rollupView(
      {
        projectKey: "DEMO",
        fixVersion: "2.3",
        totals: {
          requests: 3,
          succeeded: 2,
          failed: 0,
          rolledBack: 1,
          rejected: 0,
          canceled: 0,
          gCO2e: 3.3,
          savedGCO2e: 1.25,
        },
        services: [
          {
            service: "checkout",
            environment: "production",
            version: "2.3",
            outcome: "rolled_back",
            at: "2026-12-08T10:08:05Z",
          },
        ],
      },
      UTC,
    );
    expect(view.title).toBe("Release 2.3 in DEMO");
    expect(view.totals.find((t) => t.label === "Saved by scheduling")?.value).toBe("1.25 g CO2e");
    expect(view.services[0]?.outcome.text).toBe("Rolled back");
    expect(view.empty).toBe(false);
  });

  it("states the ledger check plainly", () => {
    const ok = verificationView(
      {
        siteId: "s",
        ok: true,
        count: 5,
        firstBadIndex: null,
        detail: "",
        verifiedAt: "2026-12-08T10:10:00Z",
      },
      UTC,
    );
    expect(ok).toMatchObject({ appearance: "success", title: "Ledger verified" });
    expect(ok.message).toBe("5 receipts checked and the chain is intact.");
    const bad = verificationView(
      {
        siteId: "s",
        ok: false,
        count: 5,
        firstBadIndex: 3,
        detail: "Hash mismatch.",
        verifiedAt: "2026-12-08T10:10:00Z",
      },
      UTC,
    );
    expect(bad).toMatchObject({ appearance: "error", title: "Ledger check failed" });
    expect(bad.message).toBe("The chain breaks at receipt 3. Hash mismatch.");
  });
});
