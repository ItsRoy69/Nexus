// Query strings and path segments for C2 calls. Values are always encoded; empty ones are dropped.
import { idPattern } from "@nexus/contracts";
import { PanelApiError } from "./errors";

export type QueryValue = string | number | boolean | null | undefined;

export function buildQuery(params: Record<string, QueryValue>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

/** Clamps a page size to the shared paging limits (default 50, at most 200). */
export function pageLimit(limit: number | undefined, fallback = 50): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(200, Math.max(1, Math.trunc(limit)));
}

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,9}$/;

function invalid(message: string): PanelApiError {
  return new PanelApiError({ code: "INVALID", message, status: 0, retryable: false });
}

/** A path segment for a Jira issue key; anything else is refused before a request is made. */
export function issueKeySegment(issueKey: string): string {
  if (!ISSUE_KEY.test(issueKey)) throw invalid("That isn't a Jira work item key.");
  return encodeURIComponent(issueKey);
}

export function isIssueKey(value: string): boolean {
  return ISSUE_KEY.test(value);
}

export function isProjectKey(value: string): boolean {
  return PROJECT_KEY.test(value);
}

/** A path segment for a NEXUS ID with the given prefix (run_, tsk_, rcp_ …). */
export function idSegment(prefix: "run" | "tsk" | "rcp" | "pln", id: string): string {
  if (!new RegExp(idPattern(prefix)).test(id)) throw invalid(`That isn't a NEXUS ${prefix} ID.`);
  return encodeURIComponent(id);
}
