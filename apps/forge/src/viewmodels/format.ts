// Formatting for people: times in the viewer's time zone, short durations, carbon, money, hashes.
// Pure functions; the caller passes the clock, the time zone and the locale.
import type { Money } from "@nexus/contracts";

export interface TimeOptions {
  timeZone: string;
  locale: string;
}

export const DASH = "—";

function validDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "8 Dec 2026, 20:30 UTC" style, in the viewer's zone. Falls back to UTC for an unknown zone. */
export function formatDateTime(iso: string | null | undefined, opts: TimeOptions): string {
  const d = validDate(iso);
  if (!d) return DASH;
  const fmt = (timeZone: string) =>
    new Intl.DateTimeFormat(opts.locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
      timeZoneName: "short",
    }).format(d);
  try {
    return fmt(opts.timeZone);
  } catch {
    return fmt("UTC");
  }
}

/** "just now", "5 min ago", "in 2 h", "3 days ago". */
export function formatRelative(iso: string | null | undefined, nowMs: number): string {
  const d = validDate(iso);
  if (!d) return DASH;
  const diffSec = Math.round((nowMs - d.getTime()) / 1000);
  const future = diffSec < 0;
  const abs = Math.abs(diffSec);
  if (abs < 45) return future ? "in a few seconds" : "just now";
  let text: string;
  if (abs < 3600) text = `${Math.max(1, Math.round(abs / 60))} min`;
  else if (abs < 86_400) text = `${Math.round(abs / 3600)} h`;
  else {
    const days = Math.round(abs / 86_400);
    text = `${days} ${days === 1 ? "day" : "days"}`;
  }
  return future ? `in ${text}` : `${text} ago`;
}

/** "45 s", "3 min", "1 h 5 min". */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return DASH;
  }
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** First characters of a hash, for display next to the full value in a tooltip. */
export function shortHash(hex: string | null | undefined, length = 8): string {
  if (!hex) return DASH;
  return hex.length <= length ? hex : hex.slice(0, length);
}

/** "12.3 g CO2e", "1.25 kg CO2e"; null means it wasn't measured or estimated. */
export function formatCarbon(grams: number | null | undefined): string {
  if (grams === null || grams === undefined || !Number.isFinite(grams)) return "Not measured";
  if (Math.abs(grams) >= 1000) return `${(grams / 1000).toFixed(2)} kg CO2e`;
  if (Math.abs(grams) >= 10) return `${grams.toFixed(1)} g CO2e`;
  return `${grams.toFixed(2)} g CO2e`;
}

export function formatEnergy(kWh: number | null | undefined): string {
  if (kWh === null || kWh === undefined || !Number.isFinite(kWh)) return DASH;
  if (kWh < 1) return `${(kWh * 1000).toFixed(1)} Wh`;
  return `${kWh.toFixed(2)} kWh`;
}

export function formatMoney(money: Money | null | undefined): string {
  if (!money || !Number.isFinite(money.amount)) return DASH;
  const digits = Math.abs(money.amount) < 1 ? 4 : 2;
  return `$${money.amount.toFixed(digits)}`;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Joins non-empty parts with a middle dot. */
export function joinParts(parts: Array<string | null | undefined | false>): string {
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).join(" · ");
}
