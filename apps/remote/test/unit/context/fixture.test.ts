// The fixture context reader (STUB_CONTEXT=1): goldens served as they are at the anchor, shifted to
// the real clock otherwise, a minimal context for unknown keys, and the site's fixture freezes.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, isId, isNexusError, WorkContext } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { createContextReader } from "../../../src/context/index.js";
import type { ReadContextInput } from "../../../src/ports.js";
import {
  demoSettings,
  GOLDEN_DIR,
  GOLDEN_NOW,
  loadScenario,
  SCENARIOS,
} from "../goldens/fixtures.js";

const reader = createContextReader({ mode: "fixture", fixturesDir: GOLDEN_DIR });
const settings = demoSettings();
const input = (issueKey: string, over: Partial<ReadContextInput> = {}): ReadContextInput => ({
  siteId: "site-under-test",
  issueKey,
  apiBaseUrl: null,
  userToken: null,
  settings,
  triggerText: null,
  now: new Date(GOLDEN_NOW),
  ...over,
});

describe("fixture context reader", () => {
  it("is labelled fixture", () => {
    expect(reader.engine).toBe("fixture");
  });

  it.each(SCENARIOS)("serves %s as its golden at the anchor time", async (key) => {
    const golden = loadScenario(key).context;
    const issueText = `${golden.issue.summary}\n\n${golden.issue.descriptionText}`;
    const ctx = await reader.readContext(input(key, { triggerText: issueText }));
    expect(check(WorkContext, ctx)).toBe(true);
    expect(isId("ctx", ctx.contextId)).toBe(true);
    // The trigger only repeated the work item, as an assignment's message does.
    expect({ ...ctx, contextId: golden.contextId, siteId: golden.siteId }).toEqual(golden);
    expect(ctx.siteId).toBe("site-under-test");
    expect(ctx.origin).toBe("fixture");
  });

  it("shifts timestamps by the exact difference and dates by whole days", async () => {
    const later = new Date(Date.parse(GOLDEN_NOW) + 2 * 86_400_000 + 3 * 3_600_000 + 17 * 60_000);
    const two = await reader.readContext(input("DEMO-2", { now: later }));
    expect(two.readAt).toBe("2026-12-10T17:17:00Z");
    expect(two.issue.updatedAt).toBe("2026-12-10T16:57:00Z");
    expect(two.issue.dueDate).toBe("2026-12-11");
    expect(two.issue.fixVersions).toEqual([{ name: "4.2", releaseDate: "2026-12-12" }]);
    const four = await reader.readContext(input("DEMO-4", { now: later }));
    expect(four.freezes.map((f) => [f.from, f.to])).toEqual([
      ["2026-12-09T21:47:00Z", "2026-12-17T21:47:00Z"],
    ]);
  });

  it("counts whole days in the anchor's time zone", async () => {
    // 19:00Z is already the next day in India: five hours later, but one calendar day.
    const ctx = await reader.readContext(
      input("DEMO-2", { now: new Date("2026-12-08T19:00:00Z") }),
    );
    expect(ctx.issue.dueDate).toBe("2026-12-10");
    expect(ctx.issue.updatedAt).toBe("2026-12-08T18:40:00Z");
  });

  it("keeps a trigger that changes the request (E2.5)", async () => {
    const ctx = await reader.readContext(
      input("DEMO-1", { triggerText: "@NEXUS use 2.4 instead" }),
    );
    expect(ctx.triggerText).toBe("@NEXUS use 2.4 instead");
  });

  it("gives an unknown key a minimal context that says nothing was read", async () => {
    const ctx = await reader.readContext(
      input("NXD-41", { triggerText: "Deploy payments 1.8 to production" }),
    );
    expect(check(WorkContext, ctx)).toBe(true);
    expect(ctx).toMatchObject({
      siteId: "site-under-test",
      issue: {
        key: "NXD-41",
        id: "0",
        projectKey: "NXD",
        summary: "",
        descriptionText: "",
        url: "",
      },
      triggerText: "Deploy payments 1.8 to production",
      links: [],
      runbooks: [],
      goals: settings.goals,
      unread: [{ kind: "issue", title: "NXD-41" }],
      origin: "fixture",
    });
    // The fixture site's freeze calendar still applies.
    expect(ctx.freezes).toEqual(loadScenario("DEMO-4").context.freezes);
  });

  it("refuses keys that aren't work item keys, so no path can leave the fixtures folder", async () => {
    for (const key of ["../etc", "DEMO-1/../../x", "demo-1", ""]) {
      const e = await reader.readContext(input(key)).then(
        () => null,
        (x: unknown) => x,
      );
      expect(isNexusError(e) && [e.code, e.retryable]).toEqual(["INVALID", false]);
    }
  });

  it("reads the site's freezes from every fixture for scheduled runs (E6.7)", async () => {
    const now = new Date(Date.parse(GOLDEN_NOW) + 3_600_000);
    const r = await reader.readFreezes({
      siteId: "s",
      apiBaseUrl: null,
      systemToken: null,
      settings,
      now,
    });
    expect(r.ok).toBe(true);
    expect(r.freezes.map((f) => [f.service, f.environment, f.from])).toEqual([
      ["payments", "production", "2026-12-07T19:30:00Z"],
    ]);
  });

  it("fails a broken fixture closed instead of serving it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-fixtures-"));
    mkdirSync(path.join(dir, "DEMO-1"));
    writeFileSync(
      path.join(dir, "DEMO-1", "context.json"),
      JSON.stringify({ issue: "not a context" }),
    );
    const broken = createContextReader({ mode: "fixture", fixturesDir: dir });
    const e = await broken.readContext(input("DEMO-1")).then(
      () => null,
      (x: unknown) => x,
    );
    expect(isNexusError(e) && [e.code, e.retryable]).toEqual(["UNAVAILABLE", false]);
    const f = await broken.readFreezes({
      siteId: "s",
      apiBaseUrl: null,
      systemToken: null,
      settings,
      now: new Date(),
    });
    expect(f.ok).toBe(false);
    // No golden.json: served unshifted.
    const empty = createContextReader({ mode: "fixture", fixturesDir: path.join(dir, "missing") });
    await expect(empty.readContext(input("DEMO-9"))).resolves.toMatchObject({ freezes: [] });
  });
});
