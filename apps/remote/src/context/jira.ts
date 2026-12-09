// The Jira context reader (C4, design.md "Context reader"). It reads with the invoking user's token,
// so NEXUS sees only what that user can see: the work item (ADF description to text, E3.3), its
// links and open incidents, the component leads, the freeze tables (Confluence pages labelled with
// the freeze label, else open work items with that label; E3.5, E3.6), runbook health-check paths
// (E12.1) and residency. At most 10 calls and 3 seconds per read: what doesn't fit is listed as
// unread (E3.9), and what Jira or Confluence refuses is listed as inaccessible. Tokens are used for
// this request only and never logged or stored.
import {
  check,
  type Freeze,
  type FreezeError,
  type IssueLink,
  NexusError,
  newId,
  type Runbook,
  type SiteSettings,
  type SourceRef,
  WorkContext,
  type WorkItem,
} from "@nexus/contracts";
import { isoSeconds } from "../policy/time.js";
import type { ContextReader, ReadContextInput } from "../ports.js";
import { adfToText, cleanText, DESCRIPTION_LIMIT } from "./adf.js";
import { readFreezeDoc } from "./freezes.js";
import { healthChecksFrom, servicesMentioned, servicesNamedIn } from "./runbooks.js";
import { DATE_ONLY, residencyFor, triggerFor, utcIso } from "./shared.js";

export interface JiraReaderOptions {
  fetchImpl?: typeof fetch;
  /** design.md: at most 10 REST calls and 3 s per read. */
  budget?: { maxCalls: number; maxMs: number };
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_BUDGET = { maxCalls: 10, maxMs: 3_000 };
const MAX_BODY_CHARS = 2_000_000;
const MAX_LINKS = 20;
const MAX_COMPONENT_LEADS = 3;
const ISSUE_FIELDS = [
  "summary",
  "description",
  "issuetype",
  "status",
  "priority",
  "labels",
  "components",
  "fixVersions",
  "duedate",
  "updated",
  "reporter",
  "project",
  "issuelinks",
].join(",");
const KEY = /^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$/;
const LABEL = /^[A-Za-z0-9_.:-]{1,100}$/;

// ── Calls within the budget ──────────────────────────────────────────────────────────────

type Got =
  | { ok: true; body: unknown }
  | { ok: false; status: number | null; why: "refused" | "unread" };

function retryAfterMs(headers: Headers, now: number): number | null {
  const v = headers.get("retry-after");
  if (v === null) return null;
  if (/^\d+(\.\d+)?$/.test(v.trim())) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

class Session {
  calls = 0;
  exhausted = false;
  private readonly started: number;
  constructor(
    private readonly token: string,
    private readonly o: Required<Omit<JiraReaderOptions, "fetchImpl">> & { fetch: typeof fetch },
  ) {
    this.started = o.clock();
  }
  elapsed(): number {
    return Math.max(0, Math.round(this.o.clock() - this.started));
  }
  private left(): number {
    return this.o.budget.maxMs - (this.o.clock() - this.started);
  }

  async get(url: string): Promise<Got> {
    for (;;) {
      if (this.calls >= this.o.budget.maxCalls || this.left() <= 0) {
        this.exhausted = true;
        return { ok: false, status: null, why: "unread" };
      }
      this.calls += 1;
      let res: Response;
      const signal = AbortSignal.timeout(Math.max(1, Math.floor(this.left())));
      try {
        res = await this.o.fetch(url, {
          headers: { authorization: `Bearer ${this.token}`, accept: "application/json" },
          redirect: "error",
          signal,
        });
      } catch {
        // Cut off by the time budget, or the network failed: either way, unread.
        if (signal.aborted || this.left() <= 0) this.exhausted = true;
        return { ok: false, status: null, why: "unread" };
      }
      if (res.status === 429 || res.status === 503) {
        const wait = retryAfterMs(res.headers, this.o.clock());
        await res.body?.cancel().catch(() => undefined);
        // E3.9: wait as asked only when the wait and another call fit in the budget.
        if (wait !== null && wait + 100 < this.left() && this.calls < this.o.budget.maxCalls) {
          await this.o.sleep(wait);
          continue;
        }
        return { ok: false, status: res.status, why: "unread" };
      }
      if ([401, 403, 404, 410].includes(res.status)) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, status: res.status, why: "refused" };
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, status: res.status, why: "unread" };
      }
      try {
        const text = await res.text();
        if (text.length > MAX_BODY_CHARS) return { ok: false, status: res.status, why: "unread" };
        return { ok: true, body: JSON.parse(text) as unknown };
      } catch {
        return { ok: false, status: res.status, why: "unread" };
      }
    }
  }
}

// ── Reading untrusted JSON ───────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, max = 1000): string =>
  typeof v === "string" ? cleanText(v).slice(0, max) : typeof v === "number" ? String(v) : "";
const strOrNull = (v: unknown, max = 1000): string | null => str(v, max) || null;

function categoryOf(status: unknown): WorkItem["statusCategory"] {
  const key = str(obj(obj(status).statusCategory).key);
  return key === "new" || key === "done" ? key : "indeterminate";
}

const cql = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// ── Addresses ────────────────────────────────────────────────────────────────────────────

interface Bases {
  jira: string;
  confluence: string;
  /** The API gateway form needs the site's own address for links people click. */
  gateway: boolean;
}

/** Jira REST is at apiBaseUrl; Confluence is on the same site (or the gateway's confluence path). */
export function basesOf(apiBaseUrl: string): Bases {
  let u: URL;
  try {
    u = new URL(apiBaseUrl);
  } catch {
    throw new NexusError("INVALID", "The Jira address from the token isn't one NEXUS can use.", {
      retryable: false,
    });
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) {
    throw new NexusError("INVALID", "The Jira address from the token isn't one NEXUS can use.", {
      retryable: false,
    });
  }
  const jira = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  const gw = /^\/ex\/jira\/([^/]+)$/.exec(u.pathname.replace(/\/+$/, ""));
  if (u.hostname === "api.atlassian.com" && gw) {
    return { jira, confluence: `${u.origin}/ex/confluence/${gw[1]}`, gateway: true };
  }
  return { jira, confluence: jira, gateway: false };
}

// ── Freezes ──────────────────────────────────────────────────────────────────────────────

interface FreezeRead {
  freezes: Freeze[];
  errors: FreezeError[];
  sources: SourceRef[];
  unread: SourceRef[];
  inaccessible: { ref: SourceRef; status: number }[];
}

function pageUrl(body: unknown, page: Obj, siteUrl: string | null): string | undefined {
  const base = str(obj(obj(body)._links).base, 500);
  const webui = str(obj(page._links).webui, 1000);
  if (!webui.startsWith("/")) return undefined;
  if (base.startsWith("https://")) return `${base}${webui}`;
  return siteUrl ? `${siteUrl}/wiki${webui}` : undefined;
}

function pageDoc(page: Obj): unknown {
  const value = obj(obj(obj(page.body).atlas_doc_format)).value;
  if (typeof value !== "string" || value.length > MAX_BODY_CHARS) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function spaceFilter(settings: SiteSettings): string {
  const spaces = settings.sources.confluenceSpaces.filter((s) => /^[A-Za-z0-9_~-]{1,255}$/.test(s));
  return spaces.length > 0 ? ` AND space in (${spaces.map(cql).join(",")})` : "";
}

async function readFreezeSources(
  s: Session,
  bases: Bases,
  settings: SiteSettings,
  siteUrl: () => string | null,
): Promise<FreezeRead> {
  const out: FreezeRead = { freezes: [], errors: [], sources: [], unread: [], inaccessible: [] };
  const label = settings.sources.freezeLabel;
  const pagesRef: SourceRef = { kind: "freeze", title: `Confluence pages labelled ${label}` };
  const itemsRef: SourceRef = { kind: "freeze", title: `Open work items labelled ${label}` };
  const outage = (ref: SourceRef, what: string): FreezeError => ({
    row: 1,
    message: `Couldn't read the ${what}, so NEXUS can't confirm nothing is frozen.`,
    environment: null,
    source: ref,
  });
  if (!LABEL.test(label)) {
    out.errors.push(outage(pagesRef, "freeze label in Settings"));
    return out;
  }

  const q = `label = ${cql(label)} AND type = page${spaceFilter(settings)}`;
  const pages = await s.get(
    `${bases.confluence}/wiki/rest/api/content/search?cql=${encodeURIComponent(q)}&limit=10&expand=body.atlas_doc_format`,
  );
  let fallback = false;
  if (pages.ok) {
    const results = arr(obj(pages.body).results).slice(0, 10);
    for (const r of results) {
      const page = obj(r);
      const url = pageUrl(pages.body, page, siteUrl());
      const source: SourceRef = {
        kind: "freeze",
        title: str(page.title, 200) || "Freeze page",
        ...(url ? { url } : {}),
        ...(str(page.id) ? { id: str(page.id, 64) } : {}),
      };
      out.sources.push(source);
      const rows = readFreezeDoc(pageDoc(page), source, settings);
      out.freezes.push(...rows.freezes);
      out.errors.push(...rows.errors);
    }
    fallback = results.length === 0;
  } else if (pages.why === "refused" && pages.status !== null) {
    out.inaccessible.push({ ref: pagesRef, status: pages.status });
    fallback = true;
  } else {
    out.unread.push(pagesRef);
    out.errors.push(outage(pagesRef, "freeze pages in Confluence"));
    fallback = true;
  }
  if (!fallback) return out;

  const jql = `labels = ${cql(label)} AND statusCategory != Done ORDER BY updated DESC`;
  const items = await s.get(
    `${bases.jira}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary,description&maxResults=10`,
  );
  if (items.ok) {
    for (const i of arr(obj(items.body).issues).slice(0, 10)) {
      const issue = obj(i);
      const key = str(issue.key, 32);
      if (!KEY.test(key)) continue;
      const summary = str(obj(issue.fields).summary, 100);
      const site = siteUrl();
      const source: SourceRef = {
        kind: "freeze",
        title: summary ? `${key}: ${summary}` : key,
        ...(site ? { url: `${site}/browse/${key}` } : {}),
        ...(str(issue.id) ? { id: str(issue.id, 64) } : {}),
      };
      out.sources.push(source);
      const rows = readFreezeDoc(obj(issue.fields).description ?? null, source, settings);
      out.freezes.push(...rows.freezes);
      out.errors.push(...rows.errors);
    }
  } else if (items.why === "refused" && items.status !== null) {
    out.inaccessible.push({ ref: itemsRef, status: items.status });
  } else {
    out.unread.push(itemsRef);
    out.errors.push(outage(itemsRef, `work items labelled ${label}`));
  }
  return out;
}

// ── The reader ───────────────────────────────────────────────────────────────────────────

export function createJiraContextReader(opts: JiraReaderOptions = {}): ContextReader {
  const deps = {
    fetch: opts.fetchImpl ?? fetch,
    budget: opts.budget ?? DEFAULT_BUDGET,
    clock: opts.clock ?? (() => performance.now()),
    sleep: opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
  };
  // The site's own address (for links people click) changes rarely; kept per site, never tokens.
  const siteUrls = new Map<string, string>();

  return {
    engine: "jira",

    async readContext(input: ReadContextInput) {
      if (!input.userToken) {
        throw new NexusError(
          "UNAUTHENTICATED",
          "NEXUS needs your Jira access to read the work item.",
          {
            retryable: false,
          },
        );
      }
      if (!input.apiBaseUrl) {
        throw new NexusError("INVALID", "The Jira address from the token is missing.", {
          retryable: false,
        });
      }
      if (!KEY.test(input.issueKey)) {
        throw new NexusError("INVALID", "That isn't a work item key.", { retryable: false });
      }
      const bases = basesOf(input.apiBaseUrl);
      const s = new Session(input.userToken, deps);
      const settings = input.settings;

      // 1. The work item; nothing else matters without it.
      const got = await s.get(
        `${bases.jira}/rest/api/3/issue/${encodeURIComponent(input.issueKey)}?fields=${ISSUE_FIELDS}`,
      );
      if (!got.ok) {
        if (got.status === 404 || got.status === 410) {
          throw new NexusError("NOT_FOUND", `NEXUS couldn't open ${input.issueKey}.`, {
            retryable: false,
          });
        }
        if (got.status === 403) {
          throw new NexusError("FORBIDDEN", `NEXUS couldn't open ${input.issueKey}.`, {
            retryable: false,
          });
        }
        if (got.status === 401) {
          throw new NexusError("UNAUTHENTICATED", "Jira didn't accept the user's access.", {
            retryable: false,
          });
        }
        throw new NexusError("UPSTREAM", "Jira didn't answer in time.", { retryable: true });
      }
      const body = obj(got.body);
      const f = obj(body.fields);
      const id = str(body.id, 32);
      const key = KEY.test(str(body.key, 32)) ? str(body.key, 32) : input.issueKey;
      if (!/^[0-9]{1,18}$/.test(id)) {
        throw new NexusError("UPSTREAM", "Jira returned a work item NEXUS can't read.", {
          retryable: false,
        });
      }
      const summary = str(f.summary, 1000);
      const description = adfToText(f.description ?? null, DESCRIPTION_LIMIT);
      const labels = arr(f.labels)
        .map((l) => str(l, 255))
        .filter(Boolean)
        .slice(0, 50);
      const components = arr(f.components)
        .map((c) => ({ id: str(obj(c).id, 32), name: str(obj(c).name, 255) }))
        .filter((c) => c.name)
        .slice(0, 20);
      const triggerText = triggerFor(input.triggerText, summary, description.text);

      const unread: SourceRef[] = [];
      const inaccessible: { ref: SourceRef; status: number }[] = [];
      const note = (ref: SourceRef, r: Got) => {
        if (r.ok) return;
        if (r.why === "refused" && r.status !== null) inaccessible.push({ ref, status: r.status });
        else unread.push(ref);
      };

      // 2. Everything else, in parallel, inside the same budget.
      let siteUrl: string | null = bases.gateway
        ? (siteUrls.get(input.siteId) ?? null)
        : bases.jira;
      const site = async () => {
        if (siteUrl !== null) return;
        const r = await s.get(`${bases.jira}/rest/api/3/serverInfo`);
        const base = r.ok ? str(obj(r.body).baseUrl, 500).replace(/\/+$/, "") : "";
        if (/^https:\/\/[A-Za-z0-9.-]+$/.test(base)) {
          siteUrl = base;
          if (siteUrls.size > 1000) siteUrls.clear();
          siteUrls.set(input.siteId, base);
        } else {
          note({ kind: "issue", title: "Jira site address" }, r);
        }
      };

      const rawLinks = arr(f.issuelinks)
        .map((l) => {
          const link = obj(l);
          const outward = link.outwardIssue !== undefined;
          const other = obj(outward ? link.outwardIssue : link.inwardIssue);
          const of = obj(other.fields);
          return {
            key: str(other.key, 32),
            relation: str(obj(link.type)[outward ? "outward" : "inward"], 100) || "relates to",
            summary: str(of.summary, 1000),
            issueType: str(obj(of.issuetype).name, 100) || "Unknown",
            status: str(obj(of.status).name, 100) || "Unknown",
            statusCategory: categoryOf(of.status),
            priority: strOrNull(obj(of.priority).name, 100),
          };
        })
        .filter((l) => KEY.test(l.key))
        .slice(0, MAX_LINKS);
      const linkLabels = new Map<string, string[]>();
      const links = async () => {
        if (rawLinks.length === 0) return;
        const jql = `key in (${rawLinks.map((l) => l.key).join(",")})`;
        const r = await s.get(
          `${bases.jira}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=labels&maxResults=${MAX_LINKS}`,
        );
        if (!r.ok) return note({ kind: "link", title: "Labels of linked work items" }, r);
        for (const i of arr(obj(r.body).issues)) {
          const issue = obj(i);
          linkLabels.set(
            str(issue.key, 32),
            arr(obj(issue.fields).labels)
              .map((l) => str(l, 255))
              .filter(Boolean),
          );
        }
      };

      const leads: string[] = [];
      const componentLeads = async () => {
        // The component lead is the fallback approver (design.md), so only read when one is needed.
        if (!settings.environments.some((e) => e.approvers.length === 0)) return;
        const ids = components
          .filter((c) => /^[0-9]{1,18}$/.test(c.id))
          .slice(0, MAX_COMPONENT_LEADS);
        await Promise.all(
          ids.map(async (c) => {
            const r = await s.get(`${bases.jira}/rest/api/3/component/${c.id}`);
            if (!r.ok) return note({ kind: "issue", title: `Lead of component ${c.name}` }, r);
            const lead = str(obj(obj(r.body).lead).accountId, 128);
            if (lead && !leads.includes(lead)) leads.push(lead);
          }),
        );
      };

      let freezeRead: FreezeRead = {
        freezes: [],
        errors: [],
        sources: [],
        unread: [],
        inaccessible: [],
      };
      const freezes = async () => {
        freezeRead = await readFreezeSources(s, bases, settings, () => siteUrl);
      };

      const runbooks: Runbook[] = [];
      const runbookSources: SourceRef[] = [];
      const wanted = servicesMentioned(
        [summary, description.text, triggerText ?? ""],
        [...labels, ...components.map((c) => c.name)],
        settings,
      );
      const runbookPages = async () => {
        const label = settings.sources.runbookLabel;
        if (wanted.length === 0 || !LABEL.test(label)) return;
        const q = `label = ${cql(label)} AND type = page${spaceFilter(settings)}`;
        const r = await s.get(
          `${bases.confluence}/wiki/rest/api/content/search?cql=${encodeURIComponent(q)}&limit=25&expand=body.atlas_doc_format`,
        );
        if (!r.ok) return note({ kind: "runbook", title: `Confluence pages labelled ${label}` }, r);
        for (const p of arr(obj(r.body).results).slice(0, 25)) {
          const page = obj(p);
          const title = str(page.title, 200);
          const entries = servicesNamedIn(title, settings).filter(
            (e) => wanted.includes(e.name) && !runbooks.some((rb) => rb.service === e.name),
          );
          if (entries.length === 0) continue;
          const url = pageUrl(r.body, page, siteUrl);
          // Titles and paths only (E12.1): nothing else from the page is kept.
          const source: SourceRef = {
            kind: "runbook",
            title: title || "Runbook",
            ...(url ? { url } : {}),
            ...(str(page.id) ? { id: str(page.id, 64) } : {}),
          };
          const doc = pageDoc(page);
          for (const e of entries) {
            runbooks.push({ service: e.name, healthChecks: healthChecksFrom(doc, e), source });
          }
          runbookSources.push(source);
        }
      };

      // The site address first when it's needed, so every link below can use it.
      await site();
      await Promise.all([freezes(), links(), componentLeads(), runbookPages()]);

      const browse = (k: string) => (siteUrl ? `${siteUrl}/browse/${k}` : "");
      const issueLinks: IssueLink[] = rawLinks.map((l) => {
        const lbl = linkLabels.get(l.key) ?? [];
        const incident =
          l.issueType.toLowerCase() === "incident" ||
          lbl.some((x) => x.toLowerCase() === "incident");
        return {
          ...l,
          labels: lbl,
          isOpenIncident: incident && l.statusCategory !== "done",
          url: browse(l.key),
        };
      });
      const readAt = isoSeconds(input.now.getTime());
      const issue: WorkItem = {
        key,
        id,
        projectKey: str(obj(f.project).key, 32) || (key.split("-")[0] as string),
        summary,
        descriptionText: description.text,
        descriptionTruncated: description.truncated,
        issueType: str(obj(f.issuetype).name, 100) || "Unknown",
        status: str(obj(f.status).name, 100) || "Unknown",
        statusCategory: categoryOf(f.status),
        priority: strOrNull(obj(f.priority).name, 100),
        labels,
        components: components.map((c) => c.name),
        fixVersions: arr(f.fixVersions)
          .map((v) => {
            const fv = obj(v);
            const date = str(fv.releaseDate, 10);
            return { name: str(fv.name, 255), releaseDate: DATE_ONLY.test(date) ? date : null };
          })
          .filter((v) => v.name)
          .slice(0, 10),
        dueDate: DATE_ONLY.test(str(f.duedate, 10)) ? str(f.duedate, 10) : null,
        updatedAt: utcIso(f.updated) ?? readAt,
        url: browse(key),
        reporterAccountId: strOrNull(obj(f.reporter).accountId, 128),
        componentLeads: leads,
      };
      const issueRef: SourceRef = {
        kind: "issue",
        title: key,
        ...(issue.url ? { url: issue.url } : {}),
        id,
      };
      const ctx: WorkContext = {
        contextId: newId("ctx", input.now.getTime()),
        siteId: input.siteId,
        issue,
        triggerText,
        links: issueLinks,
        freezes: freezeRead.freezes,
        freezeErrors: freezeRead.errors,
        runbooks,
        residency: residencyFor(labels, issue.components, settings),
        // Teamwork Graph goals aren't readable by apps here, so the Settings goals apply.
        goals: settings.goals,
        sources: [issueRef, ...freezeRead.sources, ...runbookSources],
        inaccessible: [...inaccessible, ...freezeRead.inaccessible],
        unread: [...unread, ...freezeRead.unread],
        budget: { calls: s.calls, elapsedMs: s.elapsed(), exhausted: s.exhausted },
        readAt,
        origin: "jira",
      };
      if (!check(WorkContext, ctx)) {
        throw new NexusError("UPSTREAM", "Jira returned a work item NEXUS can't read.", {
          retryable: false,
        });
      }
      return ctx;
    },

    async readFreezes(input) {
      if (!input.apiBaseUrl || !input.systemToken) return { freezes: [], ok: false };
      const bases = basesOf(input.apiBaseUrl);
      const s = new Session(input.systemToken, deps);
      const siteUrl = bases.gateway ? (siteUrls.get(input.siteId) ?? null) : bases.jira;
      const read = await readFreezeSources(s, bases, input.settings, () => siteUrl);
      return { freezes: read.freezes, ok: read.errors.length === 0 && read.unread.length === 0 };
    },
  };
}
