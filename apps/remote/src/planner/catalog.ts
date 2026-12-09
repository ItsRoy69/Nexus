// C5 helpers over the site's catalog and environments: names, aliases, versions and near misses.
// Everything here reads trusted settings; ticket text only ever comes in as a word to look up.
import type { ActionType, CatalogEntry, SiteSettings } from "@nexus/contracts";

/** Suites run; services (and scheduled workloads) deploy and roll back. */
export const kindFits = (entry: CatalogEntry, type: ActionType): boolean =>
  type === "run_suite" ? entry.kind === "suite" : entry.kind !== "suite";

/** Numeric-aware version order: 2.10 after 2.9; non-numeric parts compare as text. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+_-]/);
  const pb = b.split(/[.+_-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : Number.NaN;
    const ny = /^\d+$/.test(y) ? Number(y) : Number.NaN;
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

export const versionsOf = (entry: CatalogEntry): string[] =>
  [...new Set(entry.versions.map((v) => v.version))].sort(compareVersions);

export const newestVersion = (entry: CatalogEntry): string | null => {
  const all = versionsOf(entry);
  return all[all.length - 1] ?? null;
};

export function findEntry(settings: SiteSettings, word: string): CatalogEntry | null {
  const w = word.toLowerCase();
  for (const e of settings.services) {
    if (e.name === w || e.displayName?.toLowerCase() === w) return e;
  }
  return null;
}

/** Environment by name or alias, case-insensitive. */
export function findEnvironment(settings: SiteSettings, word: string): string | null {
  const w = word.toLowerCase();
  for (const env of settings.environments) {
    if (env.name === w || env.aliases.some((a) => a.toLowerCase() === w)) return env.name;
  }
  return null;
}

/** "v2.3" → "2.3"; a version as the catalog writes it when one matches, case-insensitive. */
export function cleanVersion(word: string, entry: CatalogEntry | null): string {
  const raw = word.trim();
  const known = entry ? versionsOf(entry) : [];
  const exact = known.find((v) => v.toLowerCase() === raw.toLowerCase());
  if (exact) return exact;
  const stripped = /^v\d/i.test(raw) ? raw.slice(1) : raw;
  return known.find((v) => v.toLowerCase() === stripped.toLowerCase()) ?? stripped;
}

export const LATEST_WORDS = new Set(["latest", "newest"]);

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(up + 1, (prev[j - 1] ?? 0) + 1, diag + cost);
      diag = up;
    }
  }
  return prev[b.length] ?? 0;
}

/** A catalog name the word is probably a typo of (E4.6): one edit for short names, two for long. */
export function nearMiss(
  settings: SiteSettings,
  word: string,
  type: ActionType | null,
): string | null {
  const w = word.toLowerCase();
  if (w.length < 4) return null;
  let best: { name: string; d: number } | null = null;
  for (const e of settings.services) {
    if (type !== null && !kindFits(e, type)) continue;
    if (e.name.length < 5) continue;
    const allowed = e.name.length >= 8 ? 2 : 1;
    const d = levenshtein(w, e.name);
    if (d > 0 && d <= allowed && (best === null || d < best.d)) best = { name: e.name, d };
  }
  return best?.name ?? null;
}

export const targetsFor = (settings: SiteSettings, type: ActionType | null): string[] =>
  settings.services
    .filter((e) => type === null || kindFits(e, type))
    .map((e) => e.name)
    .sort();
