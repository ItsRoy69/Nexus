// Posting one outbox comment to Jira as the app (C11), and what Jira's answer means for the outbox
// row. Nothing from the comment, the response or the token is logged or kept: failures are short
// codes, the same ones the Forge fallback acks with.
import { basesOf } from "../context/jira.js";

/** What a post's answer means for its outbox row. */
export type PostOutcome =
  | { kind: "posted"; status: number | null; commentId: string | null }
  /** The work item is gone or the app can't see it any more (E3.2): drop the comment. */
  | { kind: "dropped"; status: number; error: string }
  /** Jira refuses this comment as it is; retrying won't help. */
  | { kind: "failed"; status: number; error: string }
  /** Try again later; counts as an attempt. */
  | { kind: "retry"; status: number | null; error: string }
  /** Jira asked NEXUS to slow down (429): try again after retryAfterSec; not an attempt. */
  | { kind: "throttled"; status: 429; retryAfterSec: number };

export const DEFAULT_RETRY_AFTER_SEC = 30;
export const MAX_RETRY_AFTER_SEC = 3600;
export const POST_TIMEOUT_MS = 10_000;

const clampRetry = (sec: number) =>
  Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, Math.ceil(Number.isFinite(sec) ? sec : 30)));

/** Retry-After in seconds (a delay or an HTTP date), kept to 1 s–1 h; 30 s when absent or unreadable. */
export function retryAfterSec(header: string | null, now: Date): number {
  const v = header?.trim() ?? "";
  if (v === "") return DEFAULT_RETRY_AFTER_SEC;
  if (/^\d+$/.test(v)) return clampRetry(Number(v));
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_AFTER_SEC;
  return clampRetry((ms - now.getTime()) / 1000);
}

/** What an HTTP status from Jira (null: Jira wasn't reached) means for a comment. */
export function outcomeOf(
  status: number | null,
  opts: { retryAfterSec?: number | null; commentId?: string | null } = {},
): PostOutcome {
  if (status === null || status === 0) return { kind: "retry", status: null, error: "unreachable" };
  if (status >= 200 && status < 300) {
    return { kind: "posted", status, commentId: opts.commentId ?? null };
  }
  if (status === 429) {
    return {
      kind: "throttled",
      status: 429,
      retryAfterSec: clampRetry(opts.retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC),
    };
  }
  if (status === 404 || status === 410) return { kind: "dropped", status, error: "not_found" };
  if (status === 401 || status === 403) return { kind: "retry", status, error: "forbidden" };
  if (status === 408 || status >= 500) return { kind: "retry", status, error: "jira_error" };
  return { kind: "failed", status, error: status === 400 ? "rejected_by_jira" : "jira_error" };
}

/** Seconds to wait after the n-th counted failure: 30 s, doubling, at most an hour. */
export const backoffSec = (attempts: number): number =>
  Math.min(3600, 30 * 2 ** Math.max(0, attempts - 1));

export interface Postable {
  issueKey: string;
  issueId: string | null;
  body: Record<string, unknown>;
}

/** POST /rest/api/3/issue/{id}/comment, by ID when known so a moved work item still gets it. */
export function commentUrl(
  apiBaseUrl: string,
  item: Pick<Postable, "issueKey" | "issueId">,
): string {
  const { jira } = basesOf(apiBaseUrl);
  return `${jira}/rest/api/3/issue/${encodeURIComponent(item.issueId ?? item.issueKey)}/comment`;
}

/** Posts one comment as the app with the system token, which is used for this call only. */
export async function postComment(
  fetchImpl: typeof fetch,
  apiBaseUrl: string,
  systemToken: string,
  item: Postable,
  now: Date,
): Promise<PostOutcome> {
  const url = commentUrl(apiBaseUrl, item);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${systemToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ body: item.body }),
      redirect: "error",
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
  } catch {
    return { kind: "retry", status: null, error: "unreachable" };
  }
  let commentId: string | null = null;
  try {
    if (res.ok) {
      const json = (await res.json()) as { id?: unknown };
      if (typeof json.id === "string" && /^[0-9]{1,20}$/.test(json.id)) commentId = json.id;
    } else {
      await res.body?.cancel();
    }
  } catch {
    // The comment was posted (or refused) either way; its ID is only a convenience.
  }
  return outcomeOf(res.status, {
    commentId,
    retryAfterSec: res.status === 429 ? retryAfterSec(res.headers.get("retry-after"), now) : null,
  });
}
