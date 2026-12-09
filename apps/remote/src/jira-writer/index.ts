// C11 Jira writer and outbox (D5, D23; migrations/0002_atlassian_outbox.sql). Comments are queued
// once per dedupe key and posted as the app: by drainOutbox when a request brings a system token,
// or by the Forge fallback through pending/ack (C2). A lease stops two posters taking one comment;
// 429 waits Retry-After without counting an attempt; 404 drops the comment (E3.2); other failures
// back off and give up after maxAttempts. "local-sink" (test mode only) records comments in
// atlassian.local_comments instead of posting them: a labelled local stand-in, not Jira.
import { isId, NexusError, newId, type OutboxAck, type OutboxItem } from "@nexus/contracts";
import type { Db, Queryable } from "../db/types.js";
import type { EnqueueCommentInput, JiraWriter } from "../ports.js";
import { outcomeOf, type PostOutcome, postComment } from "./post.js";

export interface JiraWriterOptions {
  db: Db;
  /** "local-sink" records comments instead of posting them (test mode only, D23). */
  mode: "jira" | "local-sink";
  fetchImpl?: typeof fetch;
  /** Counted failures before a comment is given up; 429s don't count. Default 10. */
  maxAttempts?: number;
  clock?: () => Date;
}

/** Jira refuses comment bodies past 32 767 characters; the ADF JSON stays under this. */
export const MAX_BODY_CHARS = 32_000;
const KINDS = new Set<string>(["receipt", "approval_request", "status"]);
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,9}-[0-9]{1,9}$/;
const ISSUE_ID = /^[0-9]{1,18}$/;
const DEDUPE_KEY = /^[A-Za-z0-9:._-]{1,200}$/;
/** How long a claimed comment stays with its poster: the cloud's drain, or the Forge fallback. */
const DRAIN_LEASE_SEC = 60;
const PENDING_LEASE_SEC = 120;

interface Row {
  outbox_id: string;
  issue_key: string;
  issue_id: string | null;
  kind: OutboxItem["kind"];
  body: Record<string, unknown>;
  dedupe_key: string;
  attempts: number;
  created_at: string;
}

const iso = (v: unknown) => new Date(v as string).toISOString();
const itemOf = (r: Row): OutboxItem => ({
  outboxId: r.outbox_id,
  issueKey: r.issue_key,
  issueId: r.issue_id,
  kind: r.kind,
  body: r.body,
  dedupeKey: r.dedupe_key,
  attempts: r.attempts,
  createdAt: iso(r.created_at),
});

const NUL = String.fromCharCode(0);
/** jsonb can't hold NUL, and no comment needs one. */
function withoutNul(value: unknown): unknown {
  if (typeof value === "string") return value.split(NUL).join("");
  if (Array.isArray(value)) return value.map(withoutNul);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k.split(NUL).join(""), withoutNul(v)]),
    );
  }
  return value;
}

const invalid = (message: string) => new NexusError("INVALID", message, { retryable: false });

/** Takes due comments for this poster for leaseSec, oldest first. */
async function claim(
  q: Queryable,
  siteId: string,
  now: Date,
  leaseSec: number,
  limit: number,
): Promise<Row[]> {
  const { rows } = await q.query<Row>(
    `UPDATE atlassian.outbox SET lease_until = $2::timestamptz + make_interval(secs => $3)
      WHERE outbox_id IN (
        SELECT outbox_id FROM atlassian.outbox
         WHERE site_id = $1 AND status = 'pending' AND next_at <= $2::timestamptz
           AND (lease_until IS NULL OR lease_until <= $2::timestamptz)
         ORDER BY created_at, outbox_id
         LIMIT $4
         FOR UPDATE SKIP LOCKED)
      RETURNING outbox_id, issue_key, issue_id, kind, body, dedupe_key, attempts, created_at`,
    [siteId, now.toISOString(), leaseSec, limit],
  );
  return rows.sort(
    (a, b) =>
      iso(a.created_at).localeCompare(iso(b.created_at)) || a.outbox_id.localeCompare(b.outbox_id),
  );
}

/** Records what happened to one comment. Returns the row's status afterwards. */
async function settle(
  q: Queryable,
  siteId: string,
  outboxId: string,
  outcome: PostOutcome,
  now: Date,
  maxAttempts: number,
): Promise<string | null> {
  const at = now.toISOString();
  let sql: string;
  let params: unknown[];
  switch (outcome.kind) {
    case "posted":
      sql = `UPDATE atlassian.outbox SET status = 'posted', posted_at = $3, lease_until = NULL,
               last_status = $4, last_error = NULL, comment_id = $5`;
      params = [at, outcome.status, outcome.commentId];
      break;
    case "dropped":
      sql = `UPDATE atlassian.outbox SET status = 'dropped', lease_until = NULL,
               last_status = $4, last_error = $5, posted_at = NULL, next_at = $3`;
      params = [at, outcome.status, outcome.error];
      break;
    case "failed":
      sql = `UPDATE atlassian.outbox SET status = 'failed', attempts = attempts + 1,
               lease_until = NULL, last_status = $4, last_error = $5, next_at = $3`;
      params = [at, outcome.status, outcome.error];
      break;
    case "throttled":
      sql = `UPDATE atlassian.outbox SET next_at = $3::timestamptz + make_interval(secs => $4),
               lease_until = NULL, last_status = 429, last_error = 'rate_limited'`;
      params = [at, outcome.retryAfterSec];
      break;
    case "retry":
      sql = `UPDATE atlassian.outbox SET attempts = attempts + 1,
               status = CASE WHEN attempts + 1 >= $6 THEN 'failed' ELSE 'pending' END,
               next_at = $3::timestamptz
                 + make_interval(secs => LEAST(3600, 30 * power(2, attempts))),
               lease_until = NULL, last_status = $4, last_error = $5`;
      params = [at, outcome.status, outcome.error, maxAttempts];
      break;
  }
  const { rows } = await q.query<{ status: string }>(
    `${sql} WHERE site_id = $1 AND outbox_id = $2 AND status = 'pending' RETURNING status`,
    [siteId, outboxId, ...params],
  );
  return rows[0]?.status ?? null;
}

/** Hands comments this poster took but didn't try back, not before `notBefore` when given. */
async function release(q: Queryable, siteId: string, ids: string[], notBefore: Date | null) {
  if (ids.length === 0) return;
  await q.query(
    `UPDATE atlassian.outbox SET lease_until = NULL,
            next_at = GREATEST(next_at, coalesce($3::timestamptz, next_at))
      WHERE site_id = $1 AND outbox_id = ANY($2::text[]) AND status = 'pending'`,
    [siteId, ids, notBefore?.toISOString() ?? null],
  );
}

export function createJiraWriter(opts: JiraWriterOptions): JiraWriter {
  const { db, mode } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const clock = opts.clock ?? (() => new Date());
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 10);

  async function drainToSink(siteId: string, now: Date, limit: number) {
    return db.tx(async (q) => {
      const rows = await claim(q, siteId, now, DRAIN_LEASE_SEC, limit);
      for (const r of rows) {
        await q.query(
          `INSERT INTO atlassian.local_comments
             (site_id, outbox_id, issue_key, dedupe_key, kind, body, posted_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT DO NOTHING`,
          [
            siteId,
            r.outbox_id,
            r.issue_key,
            r.dedupe_key,
            r.kind,
            JSON.stringify(r.body),
            now.toISOString(),
          ],
        );
        const sunk: PostOutcome = { kind: "posted", status: null, commentId: null };
        await settle(q, siteId, r.outbox_id, sunk, now, maxAttempts);
      }
      return { posted: rows.length, failed: 0, deferred: 0 };
    });
  }

  return {
    mode,

    async enqueueComment(input: EnqueueCommentInput) {
      if (typeof input.siteId !== "string" || input.siteId === "" || input.siteId.length > 200) {
        throw invalid("siteId is required.");
      }
      if (!ISSUE_KEY.test(input.issueKey)) throw invalid("issueKey isn't a Jira work item key.");
      if (input.issueId !== null && !ISSUE_ID.test(input.issueId)) {
        throw invalid("issueId isn't a Jira work item ID.");
      }
      if (!KINDS.has(input.kind))
        throw invalid("kind must be receipt, approval_request or status.");
      if (!DEDUPE_KEY.test(input.dedupeKey)) throw invalid("dedupeKey isn't valid.");
      const body = withoutNul(input.body) as Record<string, unknown>;
      if (body?.type !== "doc" || !Array.isArray(body.content)) {
        throw invalid("The comment must be an Atlassian Document Format document.");
      }
      const json = JSON.stringify(body);
      if (json.length > MAX_BODY_CHARS) throw invalid("The comment is too long for Jira.");
      const now = clock();
      const inserted = await db.query<{ outbox_id: string }>(
        `INSERT INTO atlassian.outbox
           (outbox_id, site_id, issue_key, issue_id, kind, body, dedupe_key, next_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $8)
         ON CONFLICT (site_id, dedupe_key) DO NOTHING
         RETURNING outbox_id`,
        [
          newId("obx", now.getTime()),
          input.siteId,
          input.issueKey,
          input.issueId,
          input.kind,
          json,
          input.dedupeKey,
          now.toISOString(),
        ],
      );
      const fresh = inserted.rows[0];
      if (fresh) return { outboxId: fresh.outbox_id, duplicate: false };
      const { rows } = await db.query<{ outbox_id: string }>(
        "SELECT outbox_id FROM atlassian.outbox WHERE site_id = $1 AND dedupe_key = $2",
        [input.siteId, input.dedupeKey],
      );
      const existing = rows[0];
      if (!existing) throw new NexusError("CONFLICT", "The comment couldn't be queued; try again.");
      return { outboxId: existing.outbox_id, duplicate: true };
    },

    async drainOutbox(input) {
      const now = input.now ?? clock();
      if (mode === "local-sink") {
        return drainToSink(input.siteId, now, Math.min(500, Math.max(1, input.limit ?? 500)));
      }
      if (!input.apiBaseUrl || !input.systemToken) return { posted: 0, failed: 0, deferred: 0 };
      const limit = Math.min(50, Math.max(1, input.limit ?? 20));
      const rows = await claim(db, input.siteId, now, DRAIN_LEASE_SEC, limit);
      const out = { posted: 0, failed: 0, deferred: 0 };
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i] as Row;
        const outcome = await postComment(
          fetchImpl,
          input.apiBaseUrl,
          input.systemToken,
          { issueKey: r.issue_key, issueId: r.issue_id, body: r.body },
          now,
        );
        const status = await settle(db, input.siteId, r.outbox_id, outcome, now, maxAttempts);
        if (status === "posted") out.posted += 1;
        else if (status === "pending") out.deferred += 1;
        else if (status !== null) out.failed += 1;
        // Rate limited, or the token isn't accepted: leave the rest for later, uncounted.
        const stop =
          outcome.kind === "throttled" || (outcome.kind === "retry" && outcome.status === 401);
        if (stop) {
          const rest = rows.slice(i + 1).map((x) => x.outbox_id);
          const notBefore =
            outcome.kind === "throttled"
              ? new Date(now.getTime() + outcome.retryAfterSec * 1000)
              : null;
          await release(db, input.siteId, rest, notBefore);
          out.deferred += rest.length;
          break;
        }
      }
      return out;
    },

    async pending(siteId, limit) {
      const rows = await claim(
        db,
        siteId,
        clock(),
        PENDING_LEASE_SEC,
        Math.min(50, Math.max(1, Math.trunc(limit) || 1)),
      );
      return rows.map(itemOf);
    },

    async ack(siteId, ack: OutboxAck) {
      const now = clock();
      for (const r of ack.results) {
        if (!isId("obx", r.outboxId)) continue;
        const outcome: PostOutcome = r.ok
          ? { kind: "posted", status: r.status ?? null, commentId: null }
          : outcomeOf(r.status ?? null, { retryAfterSec: r.retryAfterSec ?? null });
        await settle(db, siteId, r.outboxId, outcome, now, maxAttempts);
      }
    },

    async localComments(siteId, issueKey) {
      if (mode !== "local-sink") {
        throw new NexusError("NOT_FOUND", "Local comments exist only in test mode.", {
          retryable: false,
        });
      }
      const { rows } = await db.query<{
        dedupe_key: string;
        kind: string;
        body: Record<string, unknown>;
        posted_at: string;
      }>(
        `SELECT dedupe_key, kind, body, posted_at FROM atlassian.local_comments
          WHERE site_id = $1 AND issue_key = $2 ORDER BY posted_at, outbox_id LIMIT 500`,
        [siteId, issueKey],
      );
      return rows.map((r) => ({
        dedupeKey: r.dedupe_key,
        kind: r.kind,
        body: r.body,
        postedAt: iso(r.posted_at),
      }));
    },

    async deleteSite(siteId) {
      await db.tx(async (q) => {
        await q.query("DELETE FROM atlassian.local_comments WHERE site_id = $1", [siteId]);
        await q.query("DELETE FROM atlassian.outbox WHERE site_id = $1", [siteId]);
      });
    },
  };
}

export {
  backoffSec,
  commentUrl,
  DEFAULT_RETRY_AFTER_SEC,
  outcomeOf,
  type PostOutcome,
  postComment,
  retryAfterSec,
} from "./post.js";
export { type ApprovalRequestInput, renderApprovalRequestAdf } from "./render.js";
