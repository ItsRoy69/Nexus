// Freeze tables (design.md: C4 freezes; E3.5, E3.6). A freeze page, or an open work item labelled
// with the freeze label, holds a table with Service, Environment, From and To columns (Reason is
// optional). Times without a zone are read in the site's time zone; a column header that says UTC
// or GMT makes that column UTC. A row NEXUS can't read becomes a FreezeError, so production fails
// closed on it. Page text is untrusted: only names from the catalog and Settings, and parsed times,
// leave this file, plus a short reason.
import type { Freeze, FreezeError, SiteSettings, SourceRef } from "@nexus/contracts";
import { isoSeconds, localToUtc, safeTimeZone } from "../policy/time.js";
import { adfTables, cleanText } from "./adf.js";

export interface FreezeRows {
  freezes: Freeze[];
  errors: FreezeError[];
}

const MAX_FREEZES = 200;
const MAX_ERRORS = 50;

type Column = "service" | "environment" | "from" | "to" | "reason";
const HEADERS: Record<Column, string[]> = {
  service: ["service", "services", "component", "components", "app", "application"],
  environment: ["environment", "environments", "env", "envs"],
  from: ["from", "start", "starts", "begins", "start date", "start time", "frozen from"],
  to: ["to", "end", "ends", "until", "end date", "end time", "frozen until"],
  reason: ["reason", "why", "notes", "note", "description", "comment"],
};

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9*]+/g, " ")
    .trim();

/** Column positions, or null when the row isn't a freeze-table header. */
function headerOf(
  row: string[] | undefined,
): { cols: Record<Column, number>; utc: Set<number> } | null {
  if (!row) return null;
  const cols = { service: -1, environment: -1, from: -1, to: -1, reason: -1 };
  const utc = new Set<number>();
  row.forEach((cell, i) => {
    const h = norm(cell);
    for (const col of Object.keys(HEADERS) as Column[]) {
      if (cols[col] >= 0) continue;
      if (HEADERS[col].some((name) => h === name || h.startsWith(`${name} `))) {
        cols[col] = i;
        if (/\b(utc|gmt)\b/.test(h)) utc.add(i);
        break;
      }
    }
  });
  const required: Column[] = ["service", "environment", "from", "to"];
  return required.every((c) => cols[c] >= 0) ? { cols, utc } : null;
}

const WILDCARDS = new Set([
  "*",
  "all",
  "any",
  "every",
  "everything",
  "all services",
  "every service",
  "all environments",
  "every environment",
]);

const splitList = (cell: string): string[] =>
  cell
    .split(/\s*(?:,|;|\/|&|\band\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);

/** Catalog names (or "*") for a Service cell; null names what couldn't be matched. */
function servicesIn(cell: string, settings: SiteSettings): { names: string[]; bad: string | null } {
  if (WILDCARDS.has(norm(cell)) || cell.trim() === "*") return { names: ["*"], bad: null };
  const names: string[] = [];
  for (const word of splitList(cell)) {
    const w = word.toLowerCase();
    const entry = settings.services.find(
      (e) => e.name === w || (e.displayName !== undefined && e.displayName.toLowerCase() === w),
    );
    if (!entry) return { names: [], bad: word };
    if (!names.includes(entry.name)) names.push(entry.name);
  }
  return names.length > 0 ? { names, bad: null } : { names: [], bad: cell };
}

function environmentsIn(
  cell: string,
  settings: SiteSettings,
): { names: string[]; bad: string | null } {
  if (WILDCARDS.has(norm(cell)) || cell.trim() === "*") return { names: ["*"], bad: null };
  const names: string[] = [];
  for (const word of splitList(cell)) {
    const w = word.toLowerCase();
    const env = settings.environments.find(
      (e) => e.name === w || e.aliases.some((a) => a.toLowerCase() === w),
    );
    if (!env) return { names: [], bad: word };
    if (!names.includes(env.name)) names.push(env.name);
  }
  return names.length > 0 ? { names, bad: null } : { names: [], bad: cell };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const FULL_MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
function monthOf(word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, "");
  const i = MONTHS.indexOf(w.slice(0, 3));
  if (i < 0) return null;
  const full = FULL_MONTHS[i] as string;
  return w.length <= 3 || full.startsWith(w) || (w === "sept" && i === 8) ? i + 1 : null;
}

const DATES: [RegExp, (m: RegExpExecArray) => [number, number | null, number]][] = [
  [/^(\d{4})-(\d{1,2})-(\d{1,2})/, (m) => [Number(m[1]), Number(m[2]), Number(m[3])]],
  [
    /^(\d{1,2}) ([a-z]{3,9}\.?),? (\d{4})/i,
    (m) => [Number(m[3]), monthOf(m[2] as string), Number(m[1])],
  ],
  [
    /^([a-z]{3,9}\.?) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})/i,
    (m) => [Number(m[3]), monthOf(m[1] as string), Number(m[2])],
  ],
];
const TIME = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?(?:\.\d{1,9})? ?([ap]\.?m\.?)?/i;
const ZONE = /^(?:(z)|(?:utc|gmt)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?|([+-])(\d{2}):?(\d{2}))$/i;

/**
 * A From or To cell as a UTC instant in milliseconds, or null. Accepts 2026-12-08, 2026-12-08 18:30,
 * 2026-12-08T18:30:00Z, 8 Dec 2026 6:30 pm, Dec 8, 2026 18:30 +05:30, with an optional weekday. A
 * date with no time is the start of that day for From and the end of it for To. Without a zone the
 * time is read in `timeZone` (E3.6).
 */
export function parseWhen(raw: string, timeZone: string, edge: "start" | "end"): number | null {
  let s = raw.trim().replace(/\s+/g, " ");
  s = s.replace(/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,? /i, "");
  if (!s) return null;
  let date: [number, number | null, number] | null = null;
  for (const [re, read] of DATES) {
    const m = re.exec(s);
    if (m) {
      date = read(m);
      s = s.slice(m[0].length);
      break;
    }
  }
  if (!date) return null;
  const [year, month, day] = date;
  if (month === null || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  s = s.replace(/^(?:T|,? at |, | )/i, "");
  let hour = 0;
  let minute = 0;
  let second = 0;
  let hasTime = false;
  const t = TIME.exec(s);
  if (t && (t[2] !== undefined || t[4] !== undefined)) {
    hasTime = true;
    hour = Number(t[1]);
    minute = Number(t[2] ?? 0);
    second = Number(t[3] ?? 0);
    const ampm = t[4]?.toLowerCase().replace(/\./g, "");
    if (ampm) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (ampm === "pm" ? 12 : 0);
    }
    if (hour > 23 || minute > 59 || second > 59) return null;
    s = s.slice(t[0].length).trim();
  }

  let offsetMin: number | null = null;
  if (s) {
    const z = ZONE.exec(s);
    if (!z) return null;
    if (z[1]) offsetMin = 0;
    else if (z[5]) offsetMin = (z[5] === "-" ? -1 : 1) * (Number(z[6]) * 60 + Number(z[7]));
    else if (z[2]) offsetMin = (z[2] === "-" ? -1 : 1) * (Number(z[3]) * 60 + Number(z[4] ?? 0));
    else offsetMin = 0;
    if (Math.abs(offsetMin) > 14 * 60) return null;
  }

  // A To date without a time runs to the end of that day: the start of the next one.
  const dayShift = !hasTime && edge === "end" ? 1 : 0;
  const wall = new Date(Date.UTC(year, month - 1, day + dayShift, hour, minute, second));
  const ms =
    offsetMin !== null
      ? wall.getTime() - offsetMin * 60_000
      : localToUtc(
          safeTimeZone(timeZone),
          wall.getUTCFullYear(),
          wall.getUTCMonth() + 1,
          wall.getUTCDate(),
          wall.getUTCHours(),
          wall.getUTCMinutes(),
          wall.getUTCSeconds(),
        ).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const quote = (s: string) => {
  const t = cleanText(s).replace(/\s+/g, " ").trim();
  return t.length > 40 ? `${t.slice(0, 40)}…` : t;
};

/** Freezes from every freeze table in an ADF document (a Confluence page or a work item). */
export function readFreezeDoc(doc: unknown, source: SourceRef, settings: SiteSettings): FreezeRows {
  const out: FreezeRows = { freezes: [], errors: [] };
  const siteZone = safeTimeZone(settings.timeZone);
  const where = `"${quote(source.title)}"`;
  const tables = adfTables(doc)
    .map((rows) => ({ rows, header: headerOf(rows[0]) }))
    .filter((t) => t.header !== null);
  if (tables.length === 0) {
    out.errors.push({
      row: 1,
      message: `Couldn't find a freeze table with Service, Environment, From and To columns on ${where}.`,
      environment: null,
      source,
    });
    return out;
  }
  let rowNo = 0;
  for (const { rows, header } of tables) {
    if (!header) continue;
    const { cols, utc } = header;
    for (const cells of rows.slice(1)) {
      if (cells.every((c) => c.trim() === "")) continue;
      rowNo += 1;
      const cell = (c: Column) => (cols[c] >= 0 ? (cells[cols[c]] ?? "") : "");
      const zoneOf = (c: Column) => (utc.has(cols[c]) ? "UTC" : siteZone);
      const services = servicesIn(cell("service"), settings);
      const envs = environmentsIn(cell("environment"), settings);
      const fail = (problem: string) => {
        if (out.errors.length < MAX_ERRORS) {
          out.errors.push({
            row: rowNo,
            message: `Couldn't read row ${rowNo} of ${where}: ${problem}.`,
            environment: envs.names.length === 1 ? (envs.names[0] as string) : null,
            source,
          });
        }
      };
      if (services.bad !== null) {
        fail(`the service "${quote(services.bad)}" isn't in the catalog`);
        continue;
      }
      if (envs.bad !== null) {
        fail(`the environment "${quote(envs.bad)}" isn't one of this site's environments`);
        continue;
      }
      const from = parseWhen(cell("from"), zoneOf("from"), "start");
      if (from === null) {
        fail(`the From time "${quote(cell("from"))}" isn't a date NEXUS can read`);
        continue;
      }
      const to = parseWhen(cell("to"), zoneOf("to"), "end");
      if (to === null) {
        fail(`the To time "${quote(cell("to"))}" isn't a date NEXUS can read`);
        continue;
      }
      if (to <= from) {
        fail("it ends before it starts");
        continue;
      }
      const reason = cleanText(cell("reason")).replace(/\s+/g, " ").trim().slice(0, 200);
      for (const service of services.names) {
        for (const environment of envs.names) {
          if (out.freezes.length >= MAX_FREEZES) break;
          out.freezes.push({
            service,
            environment,
            from: isoSeconds(from),
            to: isoSeconds(to),
            reason: reason || "Change freeze",
            timeZone: siteZone,
            source,
          });
        }
      }
    }
  }
  return out;
}
