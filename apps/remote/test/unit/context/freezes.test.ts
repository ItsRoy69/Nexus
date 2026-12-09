// Freeze tables (E3.5, E3.6), runbook paths (E12.1), residency and the trigger text.
import type { SourceRef } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  healthChecksFrom,
  isSafeHealthPath,
  parseWhen,
  readFreezeDoc,
  residencyFor,
  servicesNamedIn,
  triggerFor,
} from "../../../src/context/index.js";
import { demoSettings, loadScenario } from "../goldens/fixtures.js";
import { date, doc, p, table } from "./_adf.js";

const settings = demoSettings();
const IST = "Asia/Kolkata";
const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString().replace(".000Z", "Z");
const PAGE: SourceRef = {
  kind: "freeze",
  title: "Change freeze calendar",
  url: "https://example.atlassian.net/wiki/spaces/NXDEMO/pages/1001",
  id: "1001",
};
const HEAD = ["Service", "Environment", "From", "To", "Reason"];

describe("parseWhen (E3.6)", () => {
  it.each([
    ["2026-12-08", "start", "2026-12-07T18:30:00Z"],
    ["2026-12-15", "end", "2026-12-15T18:30:00Z"],
    ["2026-12-08 18:30", "start", "2026-12-08T13:00:00Z"],
    ["2026-12-08T18:30", "end", "2026-12-08T13:00:00Z"],
    ["2026-12-08T18:30:00Z", "start", "2026-12-08T18:30:00Z"],
    ["2026-12-08T18:30:00.000+05:30", "start", "2026-12-08T13:00:00Z"],
    ["2026-12-08 18:30 UTC", "start", "2026-12-08T18:30:00Z"],
    ["2026-12-08 18:30 GMT-2", "start", "2026-12-08T20:30:00Z"],
    ["8 Dec 2026 6:30 pm", "start", "2026-12-08T13:00:00Z"],
    ["Tue, Dec 8, 2026 18:30", "start", "2026-12-08T13:00:00Z"],
    ["Tuesday 8 December 2026", "start", "2026-12-07T18:30:00Z"],
    ["2026-12-08 12am", "start", "2026-12-07T18:30:00Z"],
  ] as const)("reads %s (%s) in the site's zone", (raw, edge, want) => {
    expect(iso(parseWhen(raw, IST, edge))).toBe(want);
  });

  it("follows daylight saving in zones that have it", () => {
    expect(iso(parseWhen("2026-07-01 12:00", "Europe/Berlin", "start"))).toBe(
      "2026-07-01T10:00:00Z",
    );
    expect(iso(parseWhen("2026-12-01 12:00", "Europe/Berlin", "start"))).toBe(
      "2026-12-01T11:00:00Z",
    );
  });

  it.each([
    "",
    "soon",
    "next Tuesday",
    "2026-02-30",
    "2026-12-08 25:00",
    "2026-12-08 18",
    "2026-12-08 18:30 IST",
    "13/12/2026",
    "2026-12-08 13:00 pm",
  ])("refuses %j", (raw) => {
    expect(parseWhen(raw, IST, "start")).toBeNull();
  });
});

describe("readFreezeDoc (E3.5, E3.6)", () => {
  it("reads DEMO-4's freeze page exactly as the golden context has it", () => {
    const page = doc(
      p("Year-end freezes. Times are IST."),
      table(HEAD, [
        "Payments",
        "production",
        date("2026-12-08"),
        date("2026-12-15"),
        "Year-end payments freeze",
      ]),
    );
    expect(readFreezeDoc(page, PAGE, settings)).toEqual({
      freezes: loadScenario("DEMO-4").context.freezes,
      errors: [],
    });
  });

  it("maps aliases, display names, lists and wildcards to Settings and catalog names", () => {
    const page = doc(
      table(
        ["Services", "Env", "Start", "Until (UTC)", "Notes"],
        ["checkout, payments", "prod", "2026-12-24 18:00", "2026-12-26 06:00", ""],
        ["All services", "*", "2026-12-31", "2027-01-01", "New year"],
      ),
    );
    const r = readFreezeDoc(page, PAGE, settings);
    expect(r.errors).toEqual([]);
    expect(r.freezes.map((f) => [f.service, f.environment, f.from, f.to, f.reason])).toEqual([
      ["checkout", "production", "2026-12-24T12:30:00Z", "2026-12-26T06:00:00Z", "Change freeze"],
      ["payments", "production", "2026-12-24T12:30:00Z", "2026-12-26T06:00:00Z", "Change freeze"],
      // The To column says UTC, so its date ends at midnight UTC.
      ["*", "*", "2026-12-30T18:30:00Z", "2027-01-02T00:00:00Z", "New year"],
    ]);
    expect(new Set(r.freezes.map((f) => f.timeZone))).toEqual(new Set([IST]));
  });

  it("turns rows it can't read into numbered errors and still reads the rest", () => {
    const page = doc(
      table(
        HEAD,
        ["payments", "production", "2026-12-08", "2026-12-15", "ok"],
        ["", "", "", "", ""],
        ["checkout", "staging", "2026-12-08", "2026-12-09", "ok"],
        ["payments", "production", "soon", "2026-12-15", "bad date"],
        ["billing", "production", "2026-12-08", "2026-12-15", "unknown service"],
      ),
      table(
        HEAD,
        ["checkout", "qa", "2026-12-08", "2026-12-09", "unknown env"],
        ["checkout", "staging", "2026-12-10", "2026-12-09", "backwards"],
      ),
    );
    const r = readFreezeDoc(page, PAGE, settings);
    expect(r.freezes.map((f) => `${f.service}/${f.environment}`)).toEqual([
      "payments/production",
      "checkout/staging",
    ]);
    expect(r.errors.map((e) => [e.row, e.environment, e.message])).toEqual([
      [
        3,
        "production",
        'Couldn\'t read row 3 of "Change freeze calendar": the From time "soon" isn\'t a date NEXUS can read.',
      ],
      [
        4,
        "production",
        'Couldn\'t read row 4 of "Change freeze calendar": the service "billing" isn\'t in the catalog.',
      ],
      [
        5,
        null,
        'Couldn\'t read row 5 of "Change freeze calendar": the environment "qa" isn\'t one of this site\'s environments.',
      ],
      [6, "staging", 'Couldn\'t read row 6 of "Change freeze calendar": it ends before it starts.'],
    ]);
    expect(r.errors.every((e) => e.source === PAGE)).toBe(true);
  });

  it("fails closed on a freeze page with no freeze table", () => {
    const r = readFreezeDoc(doc(p("Payments is frozen until the 15th.")), PAGE, settings);
    expect(r.freezes).toEqual([]);
    expect(r.errors).toEqual([
      {
        row: 1,
        message:
          'Couldn\'t find a freeze table with Service, Environment, From and To columns on "Change freeze calendar".',
        environment: null,
        source: PAGE,
      },
    ]);
    expect(readFreezeDoc(null, PAGE, settings).errors).toHaveLength(1);
  });

  it("keeps quoted cell text short in messages", () => {
    const long = "x".repeat(500);
    const r = readFreezeDoc(
      doc(table(HEAD, [long, "production", "2026-12-08", "2026-12-09", ""])),
      PAGE,
      settings,
    );
    expect(r.errors[0]?.message.length).toBeLessThan(140);
  });
});

describe("runbook health checks (E12.1)", () => {
  const checkout = settings.services.find((e) => e.name === "checkout");
  if (!checkout) throw new Error("checkout missing from the golden catalog");

  it("keeps paths and their expected status, with 4 probes 5 s apart", () => {
    const page = doc(
      table(["Path", "Expect"], ["/healthz", "200"], ["/ready", "204"], ["/live", "nope"]),
    );
    expect(healthChecksFrom(page, checkout)).toEqual([
      { path: "/healthz", expectStatus: 200, probes: 4, intervalSec: 5, timeoutSec: 2 },
      { path: "/ready", expectStatus: 204, probes: 4, intervalSec: 5, timeoutSec: 2 },
      { path: "/live", expectStatus: 200, probes: 4, intervalSec: 5, timeoutSec: 2 },
    ]);
  });

  it("rejects hosts, schemes, ports and traversal, falling back to the catalog's path", () => {
    const page = doc(
      table(
        ["Health check"],
        ["http://169.254.169.254/latest/meta-data/"],
        ["//evil.example/healthz"],
        ["localhost:8080/healthz"],
        ["/a/../admin"],
        ["/ok?debug=1"],
      ),
      p("Health check: https://internal.example/healthz"),
    );
    expect(healthChecksFrom(page, checkout)).toEqual([
      { path: "/healthz", expectStatus: 200, probes: 4, intervalSec: 5, timeoutSec: 2 },
    ]);
    for (const bad of ["http://x/y", "//x/y", "x/y", "/a/../b", "/a b", "/a:80", "/a@b"]) {
      expect(isSafeHealthPath(bad)).toBe(false);
    }
  });

  it("reads paths written in the page text", () => {
    const page = doc(p("Health check: /status."), p("Then GET /ready and wait."));
    expect(healthChecksFrom(page, checkout).map((c) => c.path)).toEqual(["/status", "/ready"]);
  });

  it("matches page titles to services, never to suites", () => {
    expect(servicesNamedIn("Checkout runbook", settings).map((e) => e.name)).toEqual(["checkout"]);
    expect(servicesNamedIn("Runbook: payments & checkout", settings).map((e) => e.name)).toEqual([
      "checkout",
      "payments",
    ]);
    expect(servicesNamedIn("Regression runbook", settings)).toEqual([]);
    expect(servicesNamedIn("Checkouts overview", settings)).toEqual([]);
  });
});

describe("residency and trigger text", () => {
  it("limits regions by matching labels and components (DEMO-7)", () => {
    expect(residencyFor(["eu-data"], ["web"], settings)).toEqual(
      loadScenario("DEMO-7").context.residency,
    );
    expect(residencyFor([], ["GDPR"], settings)).toEqual({
      allowedRegions: ["eu-1"],
      matchedLabels: ["GDPR"],
    });
    expect(residencyFor(["release"], ["web"], settings)).toEqual({
      allowedRegions: null,
      matchedLabels: [],
    });
  });

  it("fails closed when two labels allow no region in common", () => {
    expect(residencyFor(["eu-data", "in-data"], [], settings)).toEqual({
      allowedRegions: [],
      matchedLabels: ["eu-data", "in-data"],
    });
  });

  it("keeps the trigger only when it adds to the work item (E2.5)", () => {
    const summary = "Deploy checkout 2.3 to staging";
    const description = "Checkout 2.3 adds the new address form.";
    expect(triggerFor(`${summary}\n\n${description}`, summary, description)).toBeNull();
    expect(triggerFor("  ", summary, description)).toBeNull();
    expect(triggerFor(null, summary, description)).toBeNull();
    expect(triggerFor("@NEXUS use 2.4 instead", summary, description)).toBe(
      "@NEXUS use 2.4 instead",
    );
    expect(triggerFor("Deploy checkout 2.3", "", "")).toBe("Deploy checkout 2.3");
  });
});
