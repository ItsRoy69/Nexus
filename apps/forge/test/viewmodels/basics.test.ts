import { TASK_STATES, type TaskState } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { PanelApiError } from "../../src/shared/errors";
import { describeAction, reasonView, safeUrl } from "../../src/viewmodels/common";
import { describeError } from "../../src/viewmodels/errors";
import {
  DASH,
  formatCarbon,
  formatDateTime,
  formatDuration,
  formatEnergy,
  formatMoney,
  formatRelative,
  joinParts,
  plural,
  shortHash,
} from "../../src/viewmodels/format";
import {
  nodeStatusLabel,
  outcomeLabel,
  stepStatusLabel,
  taskStateLabel,
} from "../../src/viewmodels/labels";

const LOZENGE = new Set(["default", "inprogress", "moved", "new", "removed", "success"]);

describe("format", () => {
  it("shows times in the viewer's zone, falling back to UTC", () => {
    const at = "2026-12-08T20:30:00Z";
    expect(formatDateTime(at, { timeZone: "UTC", locale: "en-GB" })).toBe("8 Dec 2026, 20:30 UTC");
    expect(formatDateTime(at, { timeZone: "Asia/Kolkata", locale: "en-GB" })).toContain("02:00");
    expect(formatDateTime(at, { timeZone: "Not/AZone", locale: "en-GB" })).toContain("20:30 UTC");
    expect(formatDateTime(null, { timeZone: "UTC", locale: "en-GB" })).toBe(DASH);
    expect(formatDateTime("yesterday", { timeZone: "UTC", locale: "en-GB" })).toBe(DASH);
  });

  it("says how long ago or how soon", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    expect(formatRelative("2026-12-08T11:59:50Z", now)).toBe("just now");
    expect(formatRelative("2026-12-08T12:00:20Z", now)).toBe("in a few seconds");
    expect(formatRelative("2026-12-08T11:55:00Z", now)).toBe("5 min ago");
    expect(formatRelative("2026-12-08T14:00:00Z", now)).toBe("in 2 h");
    expect(formatRelative("2026-12-07T12:00:00Z", now)).toBe("1 day ago");
    expect(formatRelative("2026-12-05T12:00:00Z", now)).toBe("3 days ago");
  });

  it("formats durations, hashes, carbon, energy and money", () => {
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(180)).toBe("3 min");
    expect(formatDuration(3900)).toBe("1 h 5 min");
    expect(formatDuration(-1)).toBe(DASH);
    expect(shortHash("abcdef0123456789")).toBe("abcdef01");
    expect(shortHash(null)).toBe(DASH);
    expect(formatCarbon(null)).toBe("Not measured");
    expect(formatCarbon(1.234)).toBe("1.23 g CO2e");
    expect(formatCarbon(12.34)).toBe("12.3 g CO2e");
    expect(formatCarbon(2500)).toBe("2.50 kg CO2e");
    expect(formatEnergy(0.004)).toBe("4.0 Wh");
    expect(formatEnergy(2)).toBe("2.00 kWh");
    expect(formatMoney({ amount: 0.0021, currency: "USD" })).toBe("$0.0021");
    expect(formatMoney({ amount: 12.5, currency: "USD" })).toBe("$12.50");
    expect(plural(1, "node")).toBe("1 node");
    expect(plural(3, "node")).toBe("3 nodes");
    expect(joinParts(["a", null, "", false, "b"])).toBe("a · b");
  });
});

describe("labels", () => {
  it("has words and a valid lozenge colour for every task state", () => {
    for (const state of TASK_STATES) {
      const label = taskStateLabel(state);
      expect(label.text.length).toBeGreaterThan(0);
      expect(LOZENGE.has(label.appearance)).toBe(true);
    }
    expect(taskStateLabel("awaiting_card").text).toBe(taskStateLabel("awaiting_panel").text);
  });

  it("falls back to the raw value for something unknown", () => {
    expect(taskStateLabel("teleporting" as TaskState)).toEqual({
      text: "teleporting",
      appearance: "default",
    });
  });

  it("colours outcomes, steps and nodes", () => {
    expect(outcomeLabel("succeeded").appearance).toBe("success");
    expect(outcomeLabel("rolled_back").text).toBe("Rolled back");
    expect(stepStatusLabel("rejected").text).toBe("Refused by node");
    expect(nodeStatusLabel("offline").appearance).toBe("removed");
  });
});

describe("common", () => {
  it("keeps only links that can't run script", () => {
    expect(safeUrl("https://example.atlassian.net/browse/DEMO-1")).toBe(
      "https://example.atlassian.net/browse/DEMO-1",
    );
    expect(safeUrl("/browse/DEMO-1")).toBe("/browse/DEMO-1");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("JavaScript:alert(1)")).toBeNull();
    expect(safeUrl("data:text/html,<b>x</b>")).toBeNull();
    expect(safeUrl("//evil.example.com/x")).toBeNull();
    expect(safeUrl("https://a.example.com/x y")).toBeNull();
    expect(safeUrl(undefined)).toBeNull();
  });

  it("drops an unsafe source link but keeps the reason", () => {
    const view = reasonView({
      text: "Linked incident is open.",
      source: { kind: "link", title: "INC-4", url: "javascript:alert(1)" },
    });
    expect(view).toEqual({
      text: "Linked incident is open.",
      sourceTitle: "INC-4",
      sourceUrl: null,
    });
  });

  it("describes each typed action in one sentence", () => {
    expect(
      describeAction({
        type: "deploy",
        service: "checkout",
        version: "2.3",
        environment: "production",
        strategy: "blue_green",
      }),
    ).toBe("Deploy checkout 2.3 to production (blue-green)");
    expect(
      describeAction({
        type: "run_suite",
        suite: "regression",
        version: "4.2",
        environment: "staging",
      }),
    ).toBe("Run the regression 4.2 suite on staging");
    expect(
      describeAction({ type: "rollback", service: "checkout", environment: "production" }),
    ).toBe("Roll back checkout on production to its last good version");
  });
});

describe("describeError", () => {
  const conflict = (reason: string) =>
    new PanelApiError({ code: "CONFLICT", message: "x", status: 409, retryable: false, reason });

  it("explains each approval conflict and offers a reload", () => {
    const changed = describeError(conflict("plan_changed"), "approve");
    expect(changed.title).toBe("The plan changed");
    expect(changed.reload).toBe(true);
    expect(describeError(conflict("plan_expired"), "approve").title).toBe("This plan expired");
    expect(describeError(conflict("already_decided"), "reject").title).toBe("Already decided");
  });

  it("explains action-specific conflicts", () => {
    expect(describeError(conflict("not_scheduled"), "runNow").title).toBe("Not scheduled any more");
    expect(describeError(conflict("finished"), "cancel").title).toBe("Already finished");
    const stale = describeError(conflict("stale"), "saveSettings");
    expect(stale.title).toBe("Settings changed elsewhere");
    expect(stale.reload).toBe(true);
    expect(describeError(conflict("busy"), "sandbox").retryable).toBe(true);
  });

  it("explains refusals", () => {
    const forbidden = (reason: string | null) =>
      new PanelApiError({
        code: "FORBIDDEN",
        message: "server words",
        status: 403,
        retryable: false,
        reason,
      });
    expect(describeError(forbidden(null), "approve").message).toBe(
      "You aren't an approver for this plan.",
    );
    expect(describeError(forbidden("requester_on_production"), "approve").message).toContain(
      "can't approve their own plan",
    );
    expect(describeError(forbidden(null), "load").message).toBe("server words");
  });

  it("covers reachability, rate limits, sessions, missing receipts and the fleet", () => {
    const err = (code: "UNAVAILABLE" | "RATE_LIMITED" | "UNAUTHENTICATED", status: number) =>
      new PanelApiError({ code, message: "m", status, retryable: true });
    expect(describeError(err("UNAVAILABLE", 0), "load").retryable).toBe(true);
    expect(describeError(err("RATE_LIMITED", 429), "load").title).toBe("Too many requests");
    expect(describeError(err("UNAUTHENTICATED", 401), "load").reload).toBe(true);
    const missing = new PanelApiError({
      code: "NOT_FOUND",
      message: "m",
      status: 404,
      retryable: false,
    });
    expect(describeError(missing, "receipt").message).toBe(
      "That receipt doesn't exist on this site.",
    );
    const fleet = new PanelApiError({
      code: "UPSTREAM",
      message: "m",
      status: 502,
      retryable: true,
    });
    expect(describeError(fleet, "loadNodes").title).toBe("Fleet unavailable");
  });

  it("lists the cloud's field problems, at most ten strings", () => {
    const invalid = new PanelApiError({
      code: "INVALID",
      message: "Settings don't match the contract.",
      status: 400,
      retryable: false,
      details: { problems: [...Array.from({ length: 12 }, (_, i) => `/p${i}: bad`), 7] },
    });
    const view = describeError(invalid, "saveSettings");
    expect(view.title).toBe("Check the details");
    expect(view.problems).toHaveLength(10);
  });

  it("never shows an internal error's text", () => {
    const view = describeError(new TypeError("cannot read x of undefined"), "load");
    expect(view.message).not.toContain("undefined");
    expect(view.reload).toBe(true);
  });
});
