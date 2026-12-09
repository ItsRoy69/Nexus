// The fixture context reader: a labelled local implementation (STUB_CONTEXT=1), not Jira. It serves
// <fixturesDir>/<KEY>/context.json, shifted to the real clock from the anchor in golden.json:
// timestamps by the exact difference, dates by whole days in the anchor's time zone, so the
// scenarios behave the same on any day. A key with no fixture gets a minimal context that says
// nothing was read, carrying only the fixtures' site-wide freezes. Every context is labelled
// origin "fixture".
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { check, type Freeze, NexusError, newId, WorkContext } from "@nexus/contracts";
import { addDays, isoSeconds, safeTimeZone } from "../policy/time.js";
import type { ContextReader, ReadContextInput } from "../ports.js";
import { DATE_ONLY, triggerFor } from "./shared.js";

export interface FixtureReaderOptions {
  /** Folder holding golden.json and <KEY>/context.json. */
  fixturesDir: string;
}

interface Anchor {
  now: number;
  timeZone: string;
}
interface Loaded {
  anchor: Anchor | null;
  contexts: Map<string, WorkContext | "invalid">;
}

const KEY = /^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$/;
const DAY_MS = 86_400_000;

function localDate(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** How far to move the fixtures: exact milliseconds for timestamps, whole days for dates. */
export function fixtureShift(anchor: Anchor | null, now: Date): { ms: number; days: number } {
  if (!anchor) return { ms: 0, days: 0 };
  const ms = now.getTime() - anchor.now;
  const days = Math.round(
    (Date.parse(localDate(now.getTime(), anchor.timeZone)) -
      Date.parse(localDate(anchor.now, anchor.timeZone))) /
      DAY_MS,
  );
  return { ms, days };
}

const shiftTs = (iso: string, ms: number) => isoSeconds(Date.parse(iso) + ms);
const shiftDate = (d: string | null, days: number) =>
  d !== null && DATE_ONLY.test(d) ? addDays(d, days) : d;

function shiftFreezes(freezes: Freeze[], ms: number): Freeze[] {
  return freezes.map((f) => ({ ...f, from: shiftTs(f.from, ms), to: shiftTs(f.to, ms) }));
}

export function createFixtureContextReader(opts: FixtureReaderOptions): ContextReader {
  let loaded: Loaded | null = null;
  const load = (): Loaded => {
    if (loaded) return loaded;
    const dir = opts.fixturesDir;
    let anchor: Anchor | null = null;
    const anchorFile = path.join(dir, "golden.json");
    if (existsSync(anchorFile)) {
      const raw = JSON.parse(readFileSync(anchorFile, "utf8")) as {
        now?: unknown;
        timeZone?: unknown;
      };
      const now = typeof raw.now === "string" ? Date.parse(raw.now) : Number.NaN;
      if (Number.isFinite(now)) {
        anchor = {
          now,
          timeZone: safeTimeZone(typeof raw.timeZone === "string" ? raw.timeZone : null),
        };
      }
    }
    const contexts = new Map<string, WorkContext | "invalid">();
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      if (!KEY.test(name)) continue;
      const file = path.join(dir, name, "context.json");
      if (!existsSync(file)) continue;
      try {
        const ctx: unknown = JSON.parse(readFileSync(file, "utf8"));
        contexts.set(name, check(WorkContext, ctx) ? ctx : "invalid");
      } catch {
        contexts.set(name, "invalid");
      }
    }
    loaded = { anchor, contexts };
    return loaded;
  };

  /** Every fixture's freezes, shifted and without repeats: the fixture site's freeze calendar. */
  const siteFreezes = (now: Date): { freezes: Freeze[]; ok: boolean } => {
    const { anchor, contexts } = load();
    const { ms } = fixtureShift(anchor, now);
    const seen = new Set<string>();
    const freezes: Freeze[] = [];
    let ok = true;
    for (const ctx of contexts.values()) {
      if (ctx === "invalid") {
        ok = false;
        continue;
      }
      if (ctx.freezeErrors.length > 0) ok = false;
      for (const f of shiftFreezes(ctx.freezes, ms)) {
        const id = JSON.stringify([
          f.service,
          f.environment,
          f.from,
          f.to,
          f.source.id ?? f.source.title,
        ]);
        if (seen.has(id)) continue;
        seen.add(id);
        freezes.push(f);
      }
    }
    return { freezes, ok };
  };

  const minimal = (input: ReadContextInput, readAt: string): WorkContext => ({
    contextId: newId("ctx", input.now.getTime()),
    siteId: input.siteId,
    issue: {
      key: input.issueKey,
      // No fixture, so no numeric ID: the task keeps the one Jira sent with the request.
      id: "0",
      projectKey: input.issueKey.split("-")[0] as string,
      summary: "",
      descriptionText: "",
      descriptionTruncated: false,
      issueType: "Unknown",
      status: "Unknown",
      statusCategory: "new",
      priority: null,
      labels: [],
      components: [],
      fixVersions: [],
      dueDate: null,
      updatedAt: readAt,
      url: "",
      reporterAccountId: null,
      componentLeads: [],
    },
    triggerText: triggerFor(input.triggerText, "", ""),
    links: [],
    freezes: siteFreezes(input.now).freezes,
    freezeErrors: [],
    runbooks: [],
    residency: { allowedRegions: null, matchedLabels: [] },
    goals: input.settings.goals,
    sources: [{ kind: "fixture", title: `No fixture for ${input.issueKey}: only fixture freezes` }],
    inaccessible: [],
    unread: [{ kind: "issue", title: input.issueKey }],
    budget: { calls: 0, elapsedMs: 0, exhausted: false },
    readAt,
    origin: "fixture",
  });

  return {
    engine: "fixture",

    async readContext(input) {
      if (!KEY.test(input.issueKey)) {
        throw new NexusError("INVALID", "That isn't a work item key.", { retryable: false });
      }
      const readAt = isoSeconds(input.now.getTime());
      const { anchor, contexts } = load();
      const base = contexts.get(input.issueKey);
      if (base === "invalid") {
        throw new NexusError(
          "UNAVAILABLE",
          `The fixture for ${input.issueKey} isn't a valid context.`,
          {
            retryable: false,
          },
        );
      }
      if (base === undefined) return minimal(input, readAt);

      const { ms, days } = fixtureShift(anchor, input.now);
      const issue = {
        ...base.issue,
        updatedAt: shiftTs(base.issue.updatedAt, ms),
        dueDate: shiftDate(base.issue.dueDate, days),
        fixVersions: base.issue.fixVersions.map((v) => ({
          ...v,
          releaseDate: shiftDate(v.releaseDate, days),
        })),
      };
      const ctx: WorkContext = {
        ...structuredClone(base),
        contextId: newId("ctx", input.now.getTime()),
        siteId: input.siteId,
        issue,
        triggerText:
          triggerFor(input.triggerText, issue.summary, issue.descriptionText) ?? base.triggerText,
        freezes: shiftFreezes(base.freezes, ms),
        readAt,
        origin: "fixture",
      };
      if (!check(WorkContext, ctx)) {
        throw new NexusError(
          "UNAVAILABLE",
          `The fixture for ${input.issueKey} isn't a valid context.`,
          {
            retryable: false,
          },
        );
      }
      return ctx;
    },

    async readFreezes(input) {
      return siteFreezes(input.now);
    },
  };
}
