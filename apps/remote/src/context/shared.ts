// Pieces both context readers use: residency from labels, the trigger text, UTC timestamps.
import type { SiteSettings, WorkContext } from "@nexus/contracts";
import { isoSeconds } from "../policy/time.js";
import { cleanText } from "./adf.js";

/**
 * Regions whose residencyLabels match the work item's labels or components (design.md: residency).
 * Each matching label is a constraint, so with several the allowed regions are those every one
 * allows; none in common leaves an empty list, and nothing can run (fail closed).
 */
export function residencyFor(
  labels: readonly string[],
  components: readonly string[],
  settings: SiteSettings,
): WorkContext["residency"] {
  const matchedLabels: string[] = [];
  let allowed: string[] | null = null;
  const seen = new Set<string>();
  for (const tag of [...labels, ...components]) {
    const t = tag.toLowerCase();
    if (seen.has(t)) continue;
    seen.add(t);
    const regions = settings.regions
      .filter((r) => r.residencyLabels.some((l) => l.toLowerCase() === t))
      .map((r) => r.name);
    if (regions.length === 0) continue;
    matchedLabels.push(tag);
    allowed = allowed === null ? regions : allowed.filter((r) => regions.includes(r));
  }
  return { allowedRegions: allowed, matchedLabels };
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The text that started the task (E2.5), or null when it only repeats the work item, as the
 * message of an assignment does. Untrusted, kept as data.
 */
export function triggerFor(
  trigger: string | null,
  summary: string,
  descriptionText: string,
): string | null {
  if (trigger === null) return null;
  const t = cleanText(trigger).trim();
  if (!t) return null;
  const issue = flat(`${summary}\n\n${descriptionText}`);
  return issue.length > 0 && issue.includes(flat(t)) ? null : t;
}

/** Jira's "2026-12-08T13:40:00.000+0000" as "2026-12-08T13:40:00Z"; null when unreadable. */
export function utcIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(ms) ? isoSeconds(ms) : null;
}

export const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
