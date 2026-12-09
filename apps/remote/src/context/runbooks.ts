// Runbook pages (design.md: C4 runbook; E12.1). A page labelled with the runbook label whose title
// names a service gives that service's health checks. Only paths are kept: a full URL, a host, a
// scheme or a port is rejected, because the node probes the path against the service's own
// instance. Nothing else from the page is kept. With no usable path, the catalog's healthPath is
// used, expecting 200.
import {
  type CatalogEntry,
  DEFAULT_HEALTH_CHECK,
  type HealthCheck,
  type SiteSettings,
} from "@nexus/contracts";
import { adfTables, adfToText } from "./adf.js";

const MAX_CHECKS = 5;
const PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;

/** A health-check path NEXUS will probe: a plain absolute path, nothing that leaves the service. */
export function isSafeHealthPath(p: string): boolean {
  return PATH.test(p) && !p.startsWith("//") && !p.split("/").some((seg) => seg === "..");
}

const PATH_HEADERS = ["path", "health check", "healthcheck", "health", "endpoint", "check", "url"];
const STATUS_HEADERS = ["expect", "expected", "expected status", "status", "code", "status code"];
const normHeader = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** The health checks a runbook page gives, or the catalog's default when it gives none. */
export function healthChecksFrom(doc: unknown, entry: CatalogEntry): HealthCheck[] {
  const found: { path: string; expect: number }[] = [];
  const add = (raw: string, expect: number) => {
    const path = raw.trim().replace(/[.,;:)]+$/, "");
    if (!isSafeHealthPath(path) || found.some((f) => f.path === path)) return;
    if (found.length < MAX_CHECKS) found.push({ path, expect });
  };

  for (const rows of adfTables(doc)) {
    const header = (rows[0] ?? []).map(normHeader);
    const pathCol = header.findIndex((h) => PATH_HEADERS.includes(h));
    if (pathCol < 0) continue;
    const statusCol = header.findIndex((h) => STATUS_HEADERS.includes(h));
    for (const cells of rows.slice(1)) {
      const status = statusCol >= 0 ? Number((cells[statusCol] ?? "").trim()) : 200;
      const expect = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200;
      add(cells[pathCol] ?? "", expect);
    }
  }
  if (found.length === 0) {
    const { text } = adfToText(doc, 20_000);
    for (const line of text.split("\n")) {
      const m =
        /\bhealth[ -]?checks?\b[^:=\n]{0,40}[:=]\s*(\S+)/i.exec(line) ?? /\bGET\s+(\S+)/.exec(line);
      if (m?.[1]) add(m[1], 200);
    }
  }
  if (found.length === 0) return [DEFAULT_HEALTH_CHECK(entry.healthPath)];
  return found.map((f) => ({ ...DEFAULT_HEALTH_CHECK(f.path), expectStatus: f.expect }));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namedIn = (text: string, word: string) =>
  new RegExp(`(^|[^a-z0-9-])${escapeRe(word.toLowerCase())}($|[^a-z0-9-])`).test(
    text.toLowerCase(),
  );

/** Catalog services (not suites) a page title names, by name or display name. */
export function servicesNamedIn(title: string, settings: SiteSettings): CatalogEntry[] {
  return settings.services.filter(
    (e) =>
      e.kind !== "suite" &&
      (namedIn(title, e.name) || (e.displayName !== undefined && namedIn(title, e.displayName))),
  );
}

/** Services the work item is about: named in its text, or matching a component or label. */
export function servicesMentioned(
  texts: string[],
  tags: string[],
  settings: SiteSettings,
): string[] {
  const lowerTags = new Set(tags.map((t) => t.toLowerCase()));
  return settings.services
    .filter(
      (e) =>
        e.kind !== "suite" &&
        (lowerTags.has(e.name) ||
          texts.some(
            (t) => namedIn(t, e.name) || (e.displayName !== undefined && namedIn(t, e.displayName)),
          )),
    )
    .map((e) => e.name);
}
