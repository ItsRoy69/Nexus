// Time helpers shared by policy, EcoRoute, context and the ledger. Pure and deterministic: they
// read only their arguments (never the clock) and use Intl for time-zone arithmetic.

const formatters = new Map<string, Intl.DateTimeFormat>();

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    wallClockFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The zone to use: the given one when Intl knows it, otherwise UTC. */
export const safeTimeZone = (timeZone: string | null | undefined): string =>
  timeZone && isValidTimeZone(timeZone) ? timeZone : "UTC";

/** Milliseconds the zone is ahead of UTC at that instant (IST: +19 800 000). */
export function zoneOffsetMs(timeZone: string, at: Date): number {
  const parts = wallClockFormatter(safeTimeZone(timeZone)).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const hour = get("hour") === 24 ? 0 : get("hour");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    hour,
    get("minute"),
    get("second"),
  );
  return asUtc - (at.getTime() - at.getUTCMilliseconds());
}

/** A wall-clock time in a zone, as a UTC instant (handles DST by re-checking the offset). */
export function localToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  let t = wall - zoneOffsetMs(timeZone, new Date(wall));
  t = wall - zoneOffsetMs(timeZone, new Date(t));
  return new Date(t);
}

/** ISO 8601 UTC without milliseconds, e.g. 2026-12-08T20:30:00Z. */
export const isoSeconds = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The end of a calendar day (23:59:59) in the site's time zone, as UTC (design.md: Time). */
export function endOfDayUtc(dateOnly: string, timeZone: string): string | null {
  const m = DATE_ONLY.exec(dateOnly);
  if (!m) return null;
  const d = localToUtc(
    safeTimeZone(timeZone),
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    23,
    59,
    59,
  );
  return Number.isNaN(d.getTime()) ? null : isoSeconds(d.getTime());
}

/** Shifts a YYYY-MM-DD date by whole days. */
export function addDays(dateOnly: string, days: number): string {
  const m = DATE_ONLY.exec(dateOnly);
  if (!m) return dateOnly;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}

/** Abbreviations Intl doesn't give in en-US (it prints "GMT+5:30" for India). */
const ABBREVIATIONS: Record<string, string> = {
  "Asia/Kolkata": "IST",
  "Asia/Calcutta": "IST",
  UTC: "UTC",
  "Etc/UTC": "UTC",
  GMT: "GMT",
};

export function zoneAbbreviation(timeZone: string, at: Date): string {
  const tz = safeTimeZone(timeZone);
  const fixed = ABBREVIATIONS[tz];
  if (fixed) return fixed;
  const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? tz;
}

/** "Tue 8 Dec, 20:30 IST": how people see times, in the site's zone (E6.10). */
export function formatLocal(iso: string, timeZone: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = safeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}, ${get("hour")}:${get("minute")} ${zoneAbbreviation(tz, at)}`;
}

/** "20:30 IST": the clock time alone, for status lines about today or tonight. */
export function formatClock(iso: string, timeZone: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const tz = safeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")} ${zoneAbbreviation(tz, at)}`;
}

/** "a, b and c" for sentences people read. */
export function listSentence(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Upper-cases the first letter: "payments" → "Payments". */
export const capitalize = (s: string): string => (s ? s[0]?.toUpperCase() + s.slice(1) : s);
