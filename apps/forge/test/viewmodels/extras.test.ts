import { describe, expect, it } from "vitest";
import { contextKey, viewerOptions } from "../../src/frontend/env";
import { buildDemoRequest } from "../../src/viewmodels/demo";
import {
  EMPTY_FILTERS,
  hasFilters,
  issueLink,
  parseOutcome,
} from "../../src/viewmodels/deployments";
import { backoffMs, decisionNoteProblem, NOTE_MAX } from "../../src/viewmodels/issue-panel";

describe("backoffMs", () => {
  it("doubles from 5 s up to a minute", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffMs(n))).toEqual([
      5000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
    expect(backoffMs(0)).toBe(5000);
  });
});

describe("decisionNoteProblem", () => {
  it("needs a reason to reject and caps every note", () => {
    expect(decisionNoteProblem("   ", true)).toMatch(/Say why/);
    expect(decisionNoteProblem("", false)).toBeNull();
    expect(decisionNoteProblem("x".repeat(NOTE_MAX), true)).toBeNull();
    expect(decisionNoteProblem("x".repeat(NOTE_MAX + 1), false)).toMatch(/under 1000/);
  });
});

describe("viewerOptions", () => {
  it("uses the host's zone and locale when Intl knows them", () => {
    expect(viewerOptions({ timezone: "Asia/Kolkata", locale: "en_GB" })).toEqual({
      timeZone: "Asia/Kolkata",
      locale: "en-GB",
    });
  });

  it("falls back to UTC and en-US", () => {
    expect(viewerOptions({ timezone: "Mars/Olympus", locale: 42 })).toEqual({
      timeZone: "UTC",
      locale: "en-US",
    });
    expect(viewerOptions(undefined)).toEqual({ timeZone: "UTC", locale: "en-US" });
  });
});

describe("contextKey", () => {
  it("reads the work item or project key from the Forge context", () => {
    const context = { extension: { issue: { key: "DEMO-12" }, project: { key: "DEMO" } } };
    expect(contextKey(context, "issue")).toBe("DEMO-12");
    expect(contextKey(context, "project")).toBe("DEMO");
  });

  it("refuses anything that isn't a key", () => {
    expect(contextKey({ extension: { issue: { key: "demo-12" } } }, "issue")).toBeNull();
    expect(contextKey({ extension: { issue: { key: "DEMO-1/../x" } } }, "issue")).toBeNull();
    expect(contextKey({ extension: {} }, "project")).toBeNull();
    expect(contextKey(undefined, "issue")).toBeNull();
  });
});

describe("deployment helpers", () => {
  it("links work items on an https site only", () => {
    expect(issueLink("https://example.atlassian.net/", "DEMO-1")).toBe(
      "https://example.atlassian.net/browse/DEMO-1",
    );
    expect(issueLink("http://example.atlassian.net", "DEMO-1")).toBeNull();
    expect(issueLink("javascript:alert(1)", "DEMO-1")).toBeNull();
    expect(issueLink("https://example.atlassian.net", "—")).toBeNull();
    expect(issueLink(null, "DEMO-1")).toBeNull();
  });

  it("reads outcomes and notices filters", () => {
    expect(parseOutcome("failed")).toBe("failed");
    expect(parseOutcome("exploded")).toBe("");
    expect(parseOutcome(undefined)).toBe("");
    expect(hasFilters(EMPTY_FILTERS)).toBe(false);
    expect(hasFilters({ ...EMPTY_FILTERS, service: " " })).toBe(false);
    expect(hasFilters({ ...EMPTY_FILTERS, outcome: "failed" })).toBe(true);
  });
});

describe("buildDemoRequest", () => {
  it("normalises the project key and needs an approver", () => {
    expect(buildDemoRequest(" demo ", "acc-1")).toEqual({
      request: { projectKey: "DEMO", approverAccountId: "acc-1" },
      problems: [],
    });
    expect(buildDemoRequest("D", null).problems).toHaveLength(2);
    expect(buildDemoRequest("1ABC", "acc-1").request).toBeNull();
  });
});
