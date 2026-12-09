// Deployments page: filters → C2 query, ReceiptSummary rows, the fix-version roll-up and the ledger
// check. Pure; dates are read in the viewer's time zone and sent as UTC timestamps.
import type { ChainVerification, Outcome, ReceiptSummary, Rollup } from "@nexus/contracts";
import type { DeploymentFilter } from "../shared/c2-client";
import { isIssueKey } from "../shared/query";
import { DASH, formatCarbon, formatDateTime, plural, type TimeOptions } from "./format";
import { type Label, outcomeLabel } from "./labels";

export const OUTCOMES: readonly Outcome[] = [
  "succeeded",
  "failed",
  "rolled_back",
  "rejected",
  "canceled",
  "expired",
  "noop",
];

export function hasFilters(draft: DeploymentFilterDraft): boolean {
  return [draft.service, draft.environment, draft.outcome, draft.from, draft.to].some(
    (v) => v.trim() !== "",
  );
}

/** An outcome from a Select option; anything unknown means "any outcome". */
export function parseOutcome(value: unknown): Outcome | "" {
  return typeof value === "string" && (OUTCOMES as readonly string[]).includes(value)
    ? (value as Outcome)
    : "";
}

/** A link to a work item on this site, only for an https site URL and a real issue key. */
export function issueLink(siteUrl: string | null | undefined, issueKey: string): string | null {
  if (!siteUrl || !isIssueKey(issueKey)) return null;
  let base: URL;
  try {
    base = new URL(siteUrl);
  } catch {
    return null;
  }
  if (base.protocol !== "https:") return null;
  return `${base.origin}/browse/${encodeURIComponent(issueKey)}`;
}

export interface DeploymentFilterDraft {
  service: string;
  environment: string;
  outcome: Outcome | "";
  /** YYYY-MM-DD from the date picker, or "". */
  from: string;
  to: string;
}

export const EMPTY_FILTERS: DeploymentFilterDraft = {
  service: "",
  environment: "",
  outcome: "",
  from: "",
  to: "",
};

const SERVICE = /^[a-z][a-z0-9-]{1,39}$/;
const ENVIRONMENT = /^[a-z][a-z0-9-]{1,31}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/** How far the zone is ahead of UTC at this instant, in ms. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - utcMs;
}

/** Midnight at the start of `date` (YYYY-MM-DD) in `timeZone`, as a UTC timestamp. */
export function startOfDayUtc(date: string, timeZone: string, addDays = 0): string | null {
  const m = DATE.exec(date);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null;
  }
  const zone = validZone(timeZone);
  const wall = Date.UTC(y, mo - 1, d + addDays);
  // Two passes settle the offset across a daylight-saving change.
  let utc = wall - zoneOffsetMs(wall, zone);
  utc = wall - zoneOffsetMs(utc, zone);
  return new Date(utc).toISOString().replace(".000Z", "Z");
}

export interface FilterResult {
  filter: DeploymentFilter;
  problems: string[];
}

/**
 * The draft as a C2 query. `from` is the start of the first day and `to` the start of the day after
 * the last, both in the viewer's zone, so the range covers whole days.
 */
export function filtersToQuery(
  projectKey: string,
  draft: DeploymentFilterDraft,
  timeZone: string,
  cursor: string | null = null,
  limit = 25,
): FilterResult {
  const problems: string[] = [];
  const service = draft.service.trim();
  const environment = draft.environment.trim().toLowerCase();
  if (service && !SERVICE.test(service)) {
    problems.push("A service name uses lowercase letters, digits and dashes, like checkout.");
  }
  if (environment && !ENVIRONMENT.test(environment)) {
    problems.push("An environment name uses lowercase letters, digits and dashes, like staging.");
  }
  const from = draft.from ? startOfDayUtc(draft.from, timeZone) : null;
  const to = draft.to ? startOfDayUtc(draft.to, timeZone, 1) : null;
  if (draft.from && !from) problems.push("The start date isn't a valid date.");
  if (draft.to && !to) problems.push("The end date isn't a valid date.");
  if (from && to && Date.parse(from) >= Date.parse(to)) {
    problems.push("The start date is after the end date.");
  }
  const filter: DeploymentFilter = { projectKey, limit };
  if (service) filter.service = service;
  if (environment) filter.environment = environment;
  if (draft.outcome) filter.outcome = draft.outcome;
  if (from) filter.from = from;
  if (to) filter.to = to;
  if (cursor) filter.cursor = cursor;
  return { filter, problems };
}

export interface DeploymentRow {
  receiptId: string;
  auditId: string;
  when: string;
  issueKey: string;
  action: string;
  service: string;
  environment: string;
  version: string;
  outcome: Label;
  approvedBy: string | null;
  region: string;
  carbon: string;
  sample: boolean;
}

const ACTION_TEXT: Record<string, string> = {
  deploy: "Deploy",
  run_suite: "Test suite",
  rollback: "Rollback",
};

export function deploymentRow(summary: ReceiptSummary, opts: TimeOptions): DeploymentRow {
  return {
    receiptId: summary.receiptId,
    auditId: summary.auditId,
    when: formatDateTime(summary.createdAt, opts),
    issueKey: summary.issueKey ?? DASH,
    action: summary.action ? (ACTION_TEXT[summary.action] ?? summary.action) : DASH,
    service: summary.service ?? DASH,
    environment: summary.environment ?? DASH,
    version: summary.version ?? DASH,
    outcome: outcomeLabel(summary.outcome),
    approvedBy: summary.approvedBy,
    region: summary.region ?? DASH,
    carbon: formatCarbon(summary.gCO2e),
    sample: summary.sample,
  };
}

export interface RollupView {
  title: string;
  totals: Array<{ label: string; value: string }>;
  services: Array<{
    key: string;
    service: string;
    environment: string;
    version: string;
    outcome: Label;
    at: string;
  }>;
  empty: boolean;
}

export function rollupView(rollup: Rollup, opts: TimeOptions): RollupView {
  const t = rollup.totals;
  return {
    title: rollup.fixVersion
      ? `Release ${rollup.fixVersion} in ${rollup.projectKey}`
      : `All requests in ${rollup.projectKey}`,
    totals: [
      { label: "Requests", value: String(t.requests) },
      { label: "Succeeded", value: String(t.succeeded) },
      { label: "Failed", value: String(t.failed) },
      { label: "Rolled back", value: String(t.rolledBack) },
      { label: "Rejected", value: String(t.rejected) },
      { label: "Canceled", value: String(t.canceled) },
      { label: "Carbon (estimate)", value: formatCarbon(t.gCO2e) },
      { label: "Saved by scheduling", value: formatCarbon(t.savedGCO2e) },
    ],
    services: rollup.services.map((s) => ({
      key: `${s.service}:${s.environment}:${s.version}:${s.at}`,
      service: s.service,
      environment: s.environment,
      version: s.version,
      outcome: outcomeLabel(s.outcome),
      at: formatDateTime(s.at, opts),
    })),
    empty: t.requests === 0 && rollup.services.length === 0,
  };
}

export interface VerificationView {
  appearance: "success" | "error";
  title: string;
  message: string;
  checked: string;
}

/** Sentences joined with spaces; the cloud's detail is shown as plain text after ours. */
const sentences = (...parts: Array<string | null | undefined>): string =>
  parts.filter((p): p is string => typeof p === "string" && p.trim().length > 0).join(" ");

export function verificationView(v: ChainVerification, opts: TimeOptions): VerificationView {
  const checked = `Checked ${formatDateTime(v.verifiedAt, opts)}`;
  if (v.ok) {
    return {
      appearance: "success",
      title: "Ledger verified",
      message: sentences(
        `${plural(v.count, "receipt")} checked and the chain is intact.`,
        v.detail,
      ),
      checked,
    };
  }
  return {
    appearance: "error",
    title: "Ledger check failed",
    message: sentences(
      v.firstBadIndex !== null
        ? `The chain breaks at receipt ${v.firstBadIndex}.`
        : "The chain doesn't verify.",
      v.detail,
    ),
    checked,
  };
}
