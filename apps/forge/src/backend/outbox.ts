// C11 outbox fallback: comments the cloud couldn't post itself are posted here as the app, then
// acknowledged. A Forge SQL ledger of posted dedupe keys stops a double post when an ack is lost.
// Nothing from a comment body, an issue or a token is logged or put in an ack.
import type { OutboxAck, OutboxItem } from "@nexus/contracts";
import type { C2Client } from "../shared/c2-client";

export interface PostResult {
  /** The Jira HTTP status, or 0 when Jira wasn't reached. */
  status: number;
  commentId: string | null;
  retryAfterSec: number | null;
}

/** Posts one outbox item as a Jira comment (src/backend/jira-comments.ts). */
export type CommentPoster = (item: OutboxItem) => Promise<PostResult>;

/** Dedupe keys already posted on this site (Forge SQL table `outbox_posted`). */
export interface PostedLedger {
  has(dedupeKey: string): Promise<boolean>;
  record(entry: { dedupeKey: string; outboxId: string; commentId: string | null }): Promise<void>;
}

export interface DrainOptions {
  client: Pick<C2Client, "getOutbox" | "ackOutbox">;
  post: CommentPoster;
  posted: PostedLedger;
  now?: () => number;
  /** Stop starting new posts after this long, leaving time to ack. */
  budgetMs?: number;
  limit?: number;
}

export interface DrainSummary {
  fetched: number;
  attempted: number;
  posted: number;
  alreadyPosted: number;
  failed: number;
  rateLimited: boolean;
  retryAfterSec: number | null;
  acked: boolean;
}

type AckResult = OutboxAck["results"][number];

function failure(item: OutboxItem, status: number, error: string): AckResult {
  return status > 0
    ? { outboxId: item.outboxId, ok: false, status, error }
    : { outboxId: item.outboxId, ok: false, error };
}

/** A short code for a failed post; never the response text, which could echo ticket content. */
export function failureCode(status: number): string {
  if (status === 0) return "unreachable";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 400) return "rejected_by_jira";
  if (status === 429) return "rate_limited";
  return "jira_error";
}

export async function drainOutboxFallback(options: DrainOptions): Promise<DrainSummary> {
  const now = options.now ?? Date.now;
  const started = now();
  const budgetMs = options.budgetMs ?? 45_000;
  const items = await options.client.getOutbox(options.limit ?? 20);
  const results: AckResult[] = [];
  const summary: DrainSummary = {
    fetched: items.length,
    attempted: 0,
    posted: 0,
    alreadyPosted: 0,
    failed: 0,
    rateLimited: false,
    retryAfterSec: null,
    acked: false,
  };

  for (const item of items) {
    if (now() - started > budgetMs) break;
    summary.attempted += 1;

    if (await options.posted.has(item.dedupeKey)) {
      // Posted on an earlier run whose ack was lost: acknowledge without posting again.
      summary.alreadyPosted += 1;
      results.push({ outboxId: item.outboxId, ok: true });
      continue;
    }

    let result: PostResult;
    try {
      result = await options.post(item);
    } catch {
      result = { status: 0, commentId: null, retryAfterSec: null };
    }

    if (result.status >= 200 && result.status < 300) {
      await options.posted.record({
        dedupeKey: item.dedupeKey,
        outboxId: item.outboxId,
        commentId: result.commentId,
      });
      summary.posted += 1;
      results.push({ outboxId: item.outboxId, ok: true, status: result.status });
      continue;
    }

    summary.failed += 1;
    if (result.status === 429) {
      // Jira asked us to slow down: report it and leave the rest for the next run.
      summary.rateLimited = true;
      summary.retryAfterSec = result.retryAfterSec;
      results.push({
        outboxId: item.outboxId,
        ok: false,
        status: 429,
        error: failureCode(429),
        ...(result.retryAfterSec !== null ? { retryAfterSec: result.retryAfterSec } : {}),
      });
      break;
    }
    results.push(failure(item, result.status, failureCode(result.status)));
  }

  if (results.length > 0) {
    await options.client.ackOutbox({ results });
    summary.acked = true;
  }
  return summary;
}
