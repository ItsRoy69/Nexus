// D26: the Postgres work queue that drives the orchestrator. A restart loses nothing, and several
// instances can share the work. Claims use FOR UPDATE SKIP LOCKED under a short claim lock, and at
// most one item per task is claimed at a time, so a task's work never runs twice at once.
// Timers (hand-off, expiry, retries) are rows with a future run_at.
import type { Db, Queryable } from "../db/types.js";
import type { Clock, Logger } from "./types.js";

/** `advance` moves a task on from whatever state it is in (run events included); the rest are timers. */
export type WorkKind = "advance" | "handoff" | "expire_plan" | "expire_clarify";

export interface WorkItem {
  workId: number;
  siteId: string;
  taskId: string | null;
  kind: WorkKind;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  runAt: string;
}

export interface EnqueueInput {
  siteId: string;
  taskId: string | null;
  kind: WorkKind;
  payload?: Record<string, unknown>;
  runAt: string;
  maxAttempts?: number;
  /** One pending row per key (timers); a repeat is ignored. */
  dedupeKey?: string;
  /** Skip the insert when an unclaimed item of this kind for the task is already due by `runAt`.
   * A race can still add a second one; handlers are state-driven, so that one does nothing. */
  coalesce?: boolean;
}

export async function enqueue(q: Queryable, w: EnqueueInput, now: string): Promise<boolean> {
  if (w.coalesce && w.taskId) {
    const c = await q.query(
      `INSERT INTO core.work (site_id, task_id, kind, payload, run_at, max_attempts, created_at)
       SELECT $1, $2, $3, $4::jsonb, $5, $6, $7
        WHERE NOT EXISTS (
          SELECT 1 FROM core.work WHERE task_id = $2 AND kind = $3 AND dead_at IS NULL
             AND locked_by IS NULL AND run_at <= $5)`,
      [
        w.siteId,
        w.taskId,
        w.kind,
        JSON.stringify(w.payload ?? {}),
        w.runAt,
        w.maxAttempts ?? 5,
        now,
      ],
    );
    return (c.rowCount ?? 0) === 1;
  }
  const r = await q.query(
    `INSERT INTO core.work (site_id, task_id, kind, payload, run_at, max_attempts, dedupe_key, created_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
    [
      w.siteId,
      w.taskId,
      w.kind,
      JSON.stringify(w.payload ?? {}),
      w.runAt,
      w.maxAttempts ?? 5,
      w.dedupeKey ?? null,
      now,
    ],
  );
  return (r.rowCount ?? 0) === 1;
}

const LEASE_SEC = 300;

/** Claims due work: one item per task, never a task that already has a claimed item. */
export async function claimWork(
  db: Db,
  workerId: string,
  limit: number,
  now: Date,
): Promise<WorkItem[]> {
  const at = now.toISOString();
  const until = new Date(now.getTime() + LEASE_SEC * 1000).toISOString();
  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(hashtext('nexus.core.work.claim'))");
    const r = await q.query(
      `WITH due AS (
         SELECT DISTINCT ON (COALESCE(w.task_id, w.work_id::text)) w.work_id
           FROM core.work w
          WHERE w.dead_at IS NULL AND w.run_at <= $1
            AND (w.locked_until IS NULL OR w.locked_until < $1)
            AND NOT EXISTS (
              SELECT 1 FROM core.work o
               WHERE o.task_id = w.task_id AND o.work_id <> w.work_id AND o.dead_at IS NULL
                 AND o.locked_until IS NOT NULL AND o.locked_until >= $1)
          ORDER BY COALESCE(w.task_id, w.work_id::text), w.run_at, w.work_id
       ), picked AS (
         SELECT w.work_id FROM core.work w JOIN due USING (work_id)
          ORDER BY w.run_at, w.work_id
          LIMIT $3
          FOR UPDATE OF w SKIP LOCKED
       )
       UPDATE core.work w SET locked_until = $2, locked_by = $4, attempts = w.attempts + 1
         FROM picked WHERE w.work_id = picked.work_id
       RETURNING w.work_id, w.site_id, w.task_id, w.kind, w.payload, w.attempts, w.max_attempts, w.run_at`,
      [at, until, limit, workerId],
    );
    return r.rows.map((x) => ({
      workId: Number(x.work_id),
      siteId: x.site_id as string,
      taskId: (x.task_id as string | null) ?? null,
      kind: x.kind as WorkKind,
      payload: x.payload as Record<string, unknown>,
      attempts: x.attempts as number,
      maxAttempts: x.max_attempts as number,
      runAt: x.run_at as string,
    }));
  });
}

export async function completeWork(q: Queryable, workId: number): Promise<void> {
  await q.query("DELETE FROM core.work WHERE work_id = $1", [workId]);
}

export async function retryWork(
  q: Queryable,
  workId: number,
  runAt: string,
  error: string,
): Promise<void> {
  await q.query(
    `UPDATE core.work SET run_at = $2, locked_until = NULL, locked_by = NULL, last_error = $3 WHERE work_id = $1`,
    [workId, runAt, error.slice(0, 500)],
  );
}

export async function buryWork(
  q: Queryable,
  workId: number,
  error: string,
  now: string,
): Promise<void> {
  await q.query(
    `UPDATE core.work SET dead_at = $2, locked_until = NULL, last_error = $3 WHERE work_id = $1`,
    [workId, now, error.slice(0, 500)],
  );
}

export type WorkHandler = (item: WorkItem) => Promise<void>;

/** Only an error's class and Postgres code reach the logs: messages can carry row values. */
function errorFields(err: unknown): { error: string; code: string | null } {
  const code = (err as { code?: unknown } | null)?.code;
  return {
    error: err instanceof Error ? err.name : "error",
    code: typeof code === "string" ? code : null,
  };
}

export interface WorkerPoolOptions {
  db: Db;
  workerId: string;
  concurrency: number;
  pollMs: number;
  clock: Clock;
  log: Logger;
  handle: WorkHandler;
  /** Decides what a failure does: retry at a time, or give up (and the handler's onDead runs). */
  onError: (item: WorkItem, err: unknown) => Promise<void>;
}

/** Background workers: claim, run, repeat; woken early by nudge() after in-process enqueues. */
export class WorkerPool {
  private running = false;
  private inFlight = new Set<Promise<void>>();
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;

  constructor(private readonly o: WorkerPoolOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  nudge(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.nudge();
    await this.loop;
    await Promise.allSettled([...this.inFlight]);
  }

  /** Claims and runs every due item once (tests and shutdown drains). Returns how many ran. */
  async tick(): Promise<number> {
    const items = await claimWork(this.o.db, this.o.workerId, this.o.concurrency, this.o.clock());
    await Promise.all(items.map((item) => this.runOne(item)));
    return items.length;
  }

  private async runOne(item: WorkItem): Promise<void> {
    try {
      await this.o.handle(item);
    } catch (err) {
      await this.o
        .onError(item, err)
        .catch((e: unknown) =>
          this.o.log.error(
            { workId: item.workId, ...errorFields(e) },
            "work error handling failed",
          ),
        );
    }
  }

  private async run(): Promise<void> {
    while (this.running) {
      let claimed = 0;
      try {
        const free = this.o.concurrency - this.inFlight.size;
        if (free > 0) {
          const items = await claimWork(this.o.db, this.o.workerId, free, this.o.clock());
          claimed = items.length;
          for (const item of items) {
            const p = this.runOne(item).finally(() => {
              this.inFlight.delete(p);
              this.nudge();
            });
            this.inFlight.add(p);
          }
        }
      } catch (err) {
        this.o.log.error(errorFields(err), "work queue claim failed");
      }
      if (!this.running) break;
      if (claimed === 0 || this.inFlight.size >= this.o.concurrency) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.o.pollMs);
          this.wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.wake = null;
      }
    }
  }
}
