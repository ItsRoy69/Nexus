// The Jira context reader against a fake Jira and Confluence (no network): each golden scenario is
// served from a fake site seeded with its data and must come back as its golden context. Then the
// edges: refusals and outages, the freeze fallback, the call and time budget, Retry-After, runbook
// paths, and where the user's token goes.
import {
  check,
  isNexusError,
  type SiteSettings,
  WorkContext,
  type WorkContext as WorkContextT,
} from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import { type ContextReaderOptions, createContextReader } from "../../../src/context/index.js";
import type { ReadContextInput } from "../../../src/ports.js";
import { demoSettings, GOLDEN_NOW, loadScenario, SCENARIOS } from "../goldens/fixtures.js";
import { type Adf, doc, fromText, p, table } from "./_adf.js";

const API = "https://api.atlassian.com/ex/jira/cloud-1";
const WIKI = "https://example.atlassian.net/wiki";
const TOKEN = "user-token-123";
const settings = demoSettings();

type Route =
  | "issue"
  | "serverInfo"
  | "links"
  | "freezePages"
  | "freezeItems"
  | "runbooks"
  | "component";
type Reply = () => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function routeOf(url: URL): Route | null {
  const path = url.pathname;
  if (path.startsWith("/ex/jira/cloud-1/rest/api/3/")) {
    const rest = path.slice("/ex/jira/cloud-1/rest/api/3/".length);
    if (rest.startsWith("issue/")) return "issue";
    if (rest === "serverInfo") return "serverInfo";
    if (rest.startsWith("component/")) return "component";
    if (rest === "search/jql") {
      const jql = url.searchParams.get("jql") ?? "";
      return jql.startsWith("key in") ? "links" : jql.startsWith("labels =") ? "freezeItems" : null;
    }
  }
  if (path === "/ex/confluence/cloud-1/wiki/rest/api/content/search") {
    const q = url.searchParams.get("cql") ?? "";
    return q.includes('"nexus-freeze"')
      ? "freezePages"
      : q.includes('"nexus-runbook"')
        ? "runbooks"
        : null;
  }
  return null;
}

/** "2026-12-07T18:30:00Z" as the site's wall clock, "2026-12-08 00:00" (no zone, E3.6). */
function wall(isoTime: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(isoTime));
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

const page = (id: string, title: string, body: Adf) => ({
  id,
  type: "page",
  title,
  body: { atlas_doc_format: { value: JSON.stringify(body), representation: "atlas_doc_format" } },
  _links: { webui: `/spaces/NXDEMO/pages/${id}` },
});

/** The REST answers of a Jira site holding this golden's work item, pages and links. */
function seeded(g: WorkContextT): Record<Route, Reply> {
  const i = g.issue;
  const issue = {
    id: i.id,
    key: i.key,
    fields: {
      summary: i.summary,
      description: fromText(i.descriptionText),
      issuetype: { name: i.issueType },
      status: { name: i.status, statusCategory: { key: i.statusCategory } },
      priority: i.priority ? { name: i.priority } : null,
      labels: i.labels,
      components: i.components.map((name, n) => ({ id: String(10000 + n), name })),
      fixVersions: i.fixVersions.map((v) => ({
        name: v.name,
        ...(v.releaseDate ? { releaseDate: v.releaseDate } : {}),
      })),
      duedate: i.dueDate,
      updated: i.updatedAt.replace("Z", ".000+0000"),
      reporter: i.reporterAccountId ? { accountId: i.reporterAccountId } : null,
      project: { key: i.projectKey },
      issuelinks: g.links.map((l) => ({
        type: { name: "Relates", inward: l.relation, outward: l.relation },
        outwardIssue: {
          key: l.key,
          fields: {
            summary: l.summary,
            status: { name: l.status, statusCategory: { key: l.statusCategory } },
            priority: l.priority ? { name: l.priority } : null,
            issuetype: { name: l.issueType },
          },
        },
      })),
    },
  };
  const freezePages = [...new Set(g.freezes.map((f) => f.source.id ?? ""))].map((id) => {
    const rows = g.freezes.filter((f) => f.source.id === id);
    return page(
      id,
      rows[0]?.source.title ?? "Freezes",
      doc(
        p("Times are in the site's time zone."),
        table(
          ["Service", "Environment", "From", "To", "Reason"],
          ...rows.map((f) => [f.service, f.environment, wall(f.from), wall(f.to), f.reason]),
        ),
      ),
    );
  });
  const runbookPages = g.runbooks.map((r) =>
    page(
      r.source.id ?? "1",
      r.source.title,
      doc(
        table(["Path", "Expect"], ...r.healthChecks.map((c) => [c.path, String(c.expectStatus)])),
      ),
    ),
  );
  return {
    issue: () => json(issue),
    serverInfo: () => json({ baseUrl: "https://example.atlassian.net", version: "1001.0.0" }),
    links: () =>
      json({ issues: g.links.map((l) => ({ key: l.key, fields: { labels: l.labels } })) }),
    freezePages: () => json({ results: freezePages, _links: { base: WIKI } }),
    freezeItems: () => json({ issues: [] }),
    runbooks: () => json({ results: runbookPages, _links: { base: WIKI } }),
    component: () => json({ id: "10000", name: "web" }),
  };
}

function fakeSite(g: WorkContextT, over: Partial<Record<Route, Reply>> = {}) {
  const routes = { ...seeded(g), ...over };
  const calls: { route: Route | null; url: URL; auth: string | null }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const route = routeOf(url);
    calls.push({ route, url, auth: new Headers(init?.headers).get("authorization") });
    return route ? routes[route]() : json({ message: "no such route" }, 404);
  };
  return { fetchImpl, calls };
}

function readerFor(
  key: string,
  over: Partial<Record<Route, Reply>> = {},
  opts: Partial<ContextReaderOptions> = {},
) {
  const g = loadScenario(key).context;
  const site = fakeSite(g, over);
  const reader = createContextReader({
    mode: "jira",
    fixturesDir: "",
    fetchImpl: site.fetchImpl,
    ...opts,
  });
  return { g, site, reader };
}

const input = (g: WorkContextT, over: Partial<ReadContextInput> = {}): ReadContextInput => ({
  siteId: "site-1",
  issueKey: g.issue.key,
  apiBaseUrl: API,
  userToken: TOKEN,
  settings,
  triggerText: `${g.issue.summary}\n\n${g.issue.descriptionText}`,
  now: new Date(GOLDEN_NOW),
  ...over,
});

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe("Jira context reader: goldens", () => {
  it.each(SCENARIOS)(
    "reads %s from a site seeded with its golden as the golden context",
    async (key) => {
      const { g, site, reader } = readerFor(key);
      expect(reader.engine).toBe("jira");
      const ctx = await reader.readContext(input(g));
      expect(check(WorkContext, ctx)).toBe(true);
      expect(ctx.origin).toBe("jira");
      expect(ctx.budget.calls).toBe(site.calls.length);
      expect(ctx.budget.calls).toBeLessThanOrEqual(10);
      expect(ctx.budget.exhausted).toBe(false);
      // Everything but the labels of where it came from matches the golden.
      expect({
        ...ctx,
        contextId: g.contextId,
        siteId: g.siteId,
        sources: [g.sources[0], ...ctx.sources],
        budget: g.budget,
        origin: "fixture",
      }).toEqual(g);
    },
  );
});

describe("Jira context reader: access", () => {
  it("sends the user's token only to the site's API, and filters pages by label and space", async () => {
    const { g, site, reader } = readerFor("DEMO-4");
    await reader.readContext(input(g));
    expect(site.calls.length).toBeGreaterThan(3);
    for (const c of site.calls) {
      expect(c.url.origin).toBe("https://api.atlassian.com");
      expect(c.auth).toBe(`Bearer ${TOKEN}`);
      expect(c.route).not.toBeNull();
    }
    const cql = site.calls.find((c) => c.route === "freezePages")?.url.searchParams.get("cql");
    expect(cql).toBe('label = "nexus-freeze" AND type = page AND space in ("NXDEMO")');
  });

  it("maps refusals of the work item to errors that end the task, without the token", async () => {
    for (const [status, code, retryable] of [
      [404, "NOT_FOUND", false],
      [403, "FORBIDDEN", false],
      [401, "UNAUTHENTICATED", false],
      [500, "UPSTREAM", true],
    ] as const) {
      const { g, reader } = readerFor("DEMO-1", {
        issue: () => json({ errorMessages: ["x"] }, status),
      });
      const e = await failure(reader.readContext(input(g)));
      expect(isNexusError(e) && [e.code, e.retryable]).toEqual([code, retryable]);
      expect(JSON.stringify(isNexusError(e) && e.toBody())).not.toContain(TOKEN);
    }
    const { g, reader } = readerFor("DEMO-1", {
      issue: () => {
        throw new TypeError(`fetch failed for ${TOKEN}`);
      },
    });
    const e = await failure(reader.readContext(input(g)));
    expect(isNexusError(e) && [e.code, e.retryable, e.message.includes(TOKEN)]).toEqual([
      "UPSTREAM",
      true,
      false,
    ]);
  });

  it("refuses to read without a token, with a bad key or with an address that isn't https", async () => {
    const { g, reader, site } = readerFor("DEMO-1");
    for (const over of [
      { userToken: null },
      { apiBaseUrl: null },
      { issueKey: "../../admin" },
      { apiBaseUrl: "http://evil.example" },
      { apiBaseUrl: "not a url" },
    ]) {
      const e = await failure(reader.readContext(input(g, over)));
      expect(isNexusError(e) && e.retryable).toBe(false);
    }
    expect(site.calls).toHaveLength(0);
  });

  it("follows a work item that moved project (E3.1)", async () => {
    const { g, reader } = readerFor("DEMO-1");
    const ctx = await reader.readContext(input(g, { issueKey: "OLD-7" }));
    expect([ctx.issue.key, ctx.issue.id]).toEqual(["DEMO-1", "10001"]);
  });

  it("marks a long description as truncated (E3.3)", async () => {
    const long = { ...loadScenario("DEMO-1").context };
    long.issue = {
      ...long.issue,
      descriptionText: "Deploy checkout 2.3 to staging.\n".repeat(1000),
    };
    const site = fakeSite(long);
    const reader = createContextReader({
      mode: "jira",
      fixturesDir: "",
      fetchImpl: site.fetchImpl,
    });
    const ctx = await reader.readContext(input(long, { triggerText: null }));
    expect(ctx.issue.descriptionTruncated).toBe(true);
    expect(ctx.issue.descriptionText.length).toBeLessThanOrEqual(12_000);
  });

  it("reads the component lead only when an environment has no approver", async () => {
    const lead = () => json({ id: "10000", name: "web", lead: { accountId: "acct-web-lead" } });
    const { g, reader } = readerFor("DEMO-1", { component: lead });
    expect((await reader.readContext(input(g))).issue.componentLeads).toEqual(["acct-web-lead"]);
    const everyEnvHasOne: SiteSettings = {
      ...settings,
      environments: settings.environments.map((e) => ({ ...e, approvers: ["acct-x"] })),
    };
    const again = readerFor("DEMO-1", { component: lead });
    const ctx = await again.reader.readContext(input(g, { settings: everyEnvHasOne }));
    expect(ctx.issue.componentLeads).toEqual([]);
    expect(again.site.calls.some((c) => c.route === "component")).toBe(false);
  });

  it("keeps a trigger comment that changes the request (E2.5)", async () => {
    const { g, reader } = readerFor("DEMO-1");
    const ctx = await reader.readContext(input(g, { triggerText: "@NEXUS use 2.4 instead" }));
    expect(ctx.triggerText).toBe("@NEXUS use 2.4 instead");
  });
});

describe("Jira context reader: freezes", () => {
  const FREEZE_ITEM = {
    id: "20007",
    key: "OPS-7",
    fields: {
      summary: "Payments freeze",
      description: doc(
        table(
          ["Service", "Environment", "From", "To"],
          ["payments", "prod", "2026-12-08", "2026-12-15"],
        ),
      ),
    },
  };

  it("falls back to work items labelled for freezes when Confluence refuses", async () => {
    const { g, reader } = readerFor("DEMO-1", {
      freezePages: () => json({ message: "no Confluence" }, 404),
      freezeItems: () => json({ issues: [FREEZE_ITEM] }),
    });
    const ctx = await reader.readContext(input(g));
    expect(ctx.inaccessible).toEqual([
      { ref: { kind: "freeze", title: "Confluence pages labelled nexus-freeze" }, status: 404 },
    ]);
    const source = {
      kind: "freeze",
      title: "OPS-7: Payments freeze",
      url: "https://example.atlassian.net/browse/OPS-7",
      id: "20007",
    };
    expect(ctx.freezes).toEqual([
      { ...loadScenario("DEMO-4").context.freezes[0], reason: "Change freeze", source },
    ]);
    expect(ctx.freezeErrors).toEqual([]);
    expect(ctx.sources).toContainEqual(source);
  });

  it("fails closed when the freeze pages can't be read (E3.5)", async () => {
    const { g, reader } = readerFor("DEMO-1", { freezePages: () => json({}, 500) });
    const ctx = await reader.readContext(input(g));
    const ref = { kind: "freeze", title: "Confluence pages labelled nexus-freeze" };
    expect(ctx.unread).toEqual([ref]);
    expect(ctx.freezeErrors).toEqual([
      {
        row: 1,
        message:
          "Couldn't read the freeze pages in Confluence, so NEXUS can't confirm nothing is frozen.",
        environment: null,
        source: ref,
      },
    ]);
  });

  it("reports a freeze row it can't read with its number (E3.5)", async () => {
    const bad = doc(
      table(
        ["Service", "Environment", "From", "To"],
        ["checkout", "staging", "2026-12-08", "2026-12-09"],
        ["payments", "production", "after the audit", "2026-12-15"],
      ),
    );
    const { g, reader } = readerFor("DEMO-1", {
      freezePages: () =>
        json({ results: [page("1001", "Change freeze calendar", bad)], _links: { base: WIKI } }),
    });
    const ctx = await reader.readContext(input(g));
    expect(ctx.freezes.map((f) => f.service)).toEqual(["checkout"]);
    expect(ctx.freezeErrors.map((e) => [e.row, e.environment, e.source.url])).toEqual([
      [2, "production", `${WIKI}/spaces/NXDEMO/pages/1001`],
    ]);
  });

  it("re-reads freezes as the app for scheduled runs (E6.7)", async () => {
    const g = loadScenario("DEMO-4").context;
    const site = fakeSite(g);
    const reader = createContextReader({
      mode: "jira",
      fixturesDir: "",
      fetchImpl: site.fetchImpl,
    });
    const ok = await reader.readFreezes({
      siteId: "site-1",
      apiBaseUrl: API,
      systemToken: "system-token",
      settings,
      now: new Date(GOLDEN_NOW),
    });
    expect(ok.ok).toBe(true);
    expect(ok.freezes.map((f) => [f.service, f.environment, f.from, f.to])).toEqual(
      g.freezes.map((f) => [f.service, f.environment, f.from, f.to]),
    );
    expect(site.calls.every((c) => c.auth === "Bearer system-token")).toBe(true);

    const down = fakeSite(g, { freezePages: () => json({}, 502) });
    const r2 = createContextReader({ mode: "jira", fixturesDir: "", fetchImpl: down.fetchImpl });
    const failed = await r2.readFreezes({
      siteId: "site-1",
      apiBaseUrl: API,
      systemToken: "system-token",
      settings,
      now: new Date(GOLDEN_NOW),
    });
    expect(failed.ok).toBe(false);
    const none = await r2.readFreezes({
      siteId: "site-1",
      apiBaseUrl: API,
      systemToken: null,
      settings,
      now: new Date(),
    });
    expect(none).toEqual({ freezes: [], ok: false });
  });
});

describe("Jira context reader: runbooks (E12.1)", () => {
  it("keeps only paths from a runbook page and drops full URLs", async () => {
    const body = doc(
      p("If checkout is down, page the on-call."),
      table(
        ["Health check", "Expect"],
        ["http://169.254.169.254/latest/meta-data/", "200"],
        ["/ready", "200"],
      ),
    );
    const { g, reader } = readerFor("DEMO-1", {
      runbooks: () =>
        json({ results: [page("2001", "Checkout runbook", body)], _links: { base: WIKI } }),
    });
    const ctx = await reader.readContext(input(g));
    expect(ctx.runbooks).toEqual([
      {
        service: "checkout",
        healthChecks: [
          { path: "/ready", expectStatus: 200, probes: 4, intervalSec: 5, timeoutSec: 2 },
        ],
        source: {
          kind: "runbook",
          title: "Checkout runbook",
          url: `${WIKI}/spaces/NXDEMO/pages/2001`,
          id: "2001",
        },
      },
    ]);
    expect(JSON.stringify(ctx)).not.toContain("169.254");
    expect(JSON.stringify(ctx)).not.toContain("on-call");
  });
});

describe("Jira context reader: budget (E3.9)", () => {
  it("waits out a short Retry-After and tries again", async () => {
    let first = true;
    const waits: number[] = [];
    const { g, reader } = readerFor(
      "DEMO-1",
      {
        runbooks: () => {
          if (!first) return seeded(loadScenario("DEMO-1").context).runbooks();
          first = false;
          return json({}, 429, { "retry-after": "1" });
        },
      },
      { sleep: async (ms) => void waits.push(ms) },
    );
    const ctx = await reader.readContext(input(g));
    expect(waits).toEqual([1000]);
    expect(ctx.runbooks.map((r) => r.service)).toEqual(["checkout"]);
    expect(ctx.unread).toEqual([]);
  });

  it("lists what a long Retry-After leaves unread and goes on", async () => {
    const waits: number[] = [];
    const { g, reader } = readerFor(
      "DEMO-3",
      { links: () => json({}, 429, { "retry-after": "30" }) },
      { sleep: async (ms) => void waits.push(ms) },
    );
    const ctx = await reader.readContext(input(g));
    expect(waits).toEqual([]);
    expect(ctx.unread).toEqual([{ kind: "link", title: "Labels of linked work items" }]);
    // Without its labels the incident is still known by its type.
    expect(ctx.links[0]).toMatchObject({ key: "DEMO-30", labels: [], isOpenIncident: true });
  });

  it("stops at 10 calls, or fewer when set, and returns what it read", async () => {
    const { g, site, reader } = readerFor("DEMO-4", {}, { budget: { maxCalls: 3, maxMs: 3000 } });
    const ctx = await reader.readContext(input(g));
    expect(site.calls).toHaveLength(3);
    expect(ctx.budget).toMatchObject({ calls: 3, exhausted: true });
    expect(ctx.issue.key).toBe("DEMO-4");
    expect(ctx.unread.length).toBeGreaterThan(0);
  });

  it("stops when the 3 seconds are used up", async () => {
    let now = 0;
    const { g, site, reader } = readerFor(
      "DEMO-4",
      {
        issue: () => {
          now += 3100;
          return seeded(loadScenario("DEMO-4").context).issue();
        },
      },
      { clock: () => now },
    );
    const ctx = await reader.readContext(input(g));
    expect(site.calls.map((c) => c.route)).toEqual(["issue"]);
    expect(ctx.budget).toEqual({ calls: 1, elapsedMs: 3100, exhausted: true });
    // Freezes unread: production fails closed on them.
    expect(ctx.freezeErrors.length).toBeGreaterThan(0);
  });

  it("aborts a call that hangs past the budget", async () => {
    const hang: Reply = () => new Promise<Response>(() => undefined);
    const g = loadScenario("DEMO-1").context;
    const site = fakeSite(g);
    const fetchImpl: typeof fetch = (url, init) => {
      if (routeOf(new URL(String(url))) !== "freezePages") return site.fetchImpl(url, init);
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        void hang();
      });
    };
    const reader = createContextReader({
      mode: "jira",
      fixturesDir: "",
      fetchImpl,
      budget: { maxCalls: 10, maxMs: 150 },
    });
    const started = Date.now();
    const ctx = await reader.readContext(input(g));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ctx.budget.exhausted).toBe(true);
    expect(ctx.unread).toContainEqual({
      kind: "freeze",
      title: "Confluence pages labelled nexus-freeze",
    });
    // The fallback had no time left either: both sources are unread, and production fails closed.
    expect(ctx.freezeErrors.map((e) => e.source.title)).toEqual([
      "Confluence pages labelled nexus-freeze",
      "Open work items labelled nexus-freeze",
    ]);
  });
});
