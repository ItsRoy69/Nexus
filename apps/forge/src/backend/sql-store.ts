// Forge SQL (the `main` mysql database in manifest.yml): a copy of the receipt feed for the graph
// connector, Rovo and offline reads, the feed cursor, and the outbox's posted ledger. The receipt
// itself stays in the cloud ledger; this copy holds the summary columns only.
import { migrationRunner, sql } from "@forge/sql";
import type { PostedLedger } from "./outbox";

/** Each migration runs once per installation, in order (migrationRunner keeps `__migrations`). */
export const MIGRATIONS: ReadonlyArray<readonly [name: string, statement: string]> = [
  [
    "v001_create_receipts",
    `CREATE TABLE IF NOT EXISTS receipts (
      receipt_id VARCHAR(40) NOT NULL,
      audit_id VARCHAR(16) NOT NULL,
      task_id VARCHAR(40) NOT NULL,
      issue_key VARCHAR(32) NULL,
      project_key VARCHAR(16) NULL,
      action VARCHAR(16) NULL,
      service VARCHAR(64) NULL,
      environment VARCHAR(64) NULL,
      version VARCHAR(64) NULL,
      outcome VARCHAR(16) NOT NULL,
      approved_by VARCHAR(128) NULL,
      region VARCHAR(64) NULL,
      g_co2e DECIMAL(14,3) NULL,
      sample BOOLEAN NOT NULL DEFAULT FALSE,
      chain_index BIGINT NOT NULL,
      receipt_hash CHAR(64) NOT NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (receipt_id),
      INDEX receipts_project_time (project_key, created_at)
    )`,
  ],
  [
    "v002_create_sync_state",
    `CREATE TABLE IF NOT EXISTS sync_state (
      name VARCHAR(32) NOT NULL,
      cursor_value VARCHAR(512) NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (name)
    )`,
  ],
  [
    "v003_create_outbox_posted",
    `CREATE TABLE IF NOT EXISTS outbox_posted (
      dedupe_key VARCHAR(255) NOT NULL,
      outbox_id VARCHAR(40) NOT NULL,
      comment_id VARCHAR(40) NULL,
      posted_at DATETIME(3) NOT NULL,
      PRIMARY KEY (dedupe_key)
    )`,
  ],
];

/** One receipts row; see receiptToRow in feed-sync.ts. */
export interface ReceiptRow {
  receiptId: string;
  auditId: string;
  taskId: string;
  issueKey: string | null;
  projectKey: string | null;
  action: string | null;
  service: string | null;
  environment: string | null;
  version: string | null;
  outcome: string;
  approvedBy: string | null;
  region: string | null;
  gCO2e: number | null;
  sample: boolean;
  chainIndex: number;
  receiptHash: string;
  /** DATETIME(3) text in UTC, e.g. 2026-12-08 10:08:05.000. */
  createdAt: string;
}

export interface ReceiptStore {
  migrate(): Promise<void>;
  getCursor(name: string): Promise<string | null>;
  setCursor(name: string, cursor: string | null, at: string): Promise<void>;
  upsertReceipts(rows: readonly ReceiptRow[]): Promise<void>;
}

/** The part of @forge/sql this store uses, so tests can pass a fake. */
export interface SqlLike {
  prepare(query: string): {
    bindParams(...params: unknown[]): { execute(): Promise<{ rows: unknown }> };
  };
}

export interface MigrationRunnerLike {
  enqueue(name: string, statement: string): MigrationRunnerLike;
  run(): Promise<string[]>;
}

export const UPSERT_RECEIPT = `INSERT INTO receipts (receipt_id, audit_id, task_id, issue_key, project_key, action, service,
  environment, version, outcome, approved_by, region, g_co2e, sample, chain_index, receipt_hash, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON DUPLICATE KEY UPDATE receipt_id = receipt_id`;

/** Formats a timestamp as DATETIME(3) text in UTC. */
export function sqlDateTime(iso: string | number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new RangeError("not a timestamp");
  return d.toISOString().replace("T", " ").replace("Z", "");
}

export function createReceiptStore(
  db: SqlLike = sql as unknown as SqlLike,
  runner: MigrationRunnerLike = migrationRunner as unknown as MigrationRunnerLike,
): ReceiptStore & PostedLedger {
  let migrated = false;
  return {
    async migrate() {
      if (migrated) return;
      let r = runner;
      for (const [name, statement] of MIGRATIONS) r = r.enqueue(name, statement);
      await r.run();
      migrated = true;
    },

    async getCursor(name) {
      const result = await db
        .prepare("SELECT cursor_value FROM sync_state WHERE name = ?")
        .bindParams(name)
        .execute();
      const rows = Array.isArray(result.rows)
        ? (result.rows as Array<{ cursor_value?: unknown }>)
        : [];
      const value = rows[0]?.cursor_value;
      return typeof value === "string" && value.length > 0 ? value : null;
    },

    async setCursor(name, cursor, at) {
      await db
        .prepare(
          `INSERT INTO sync_state (name, cursor_value, updated_at) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE cursor_value = VALUES(cursor_value), updated_at = VALUES(updated_at)`,
        )
        .bindParams(name, cursor, sqlDateTime(at))
        .execute();
    },

    async upsertReceipts(rows) {
      for (const r of rows) {
        await db
          .prepare(UPSERT_RECEIPT)
          .bindParams(
            r.receiptId,
            r.auditId,
            r.taskId,
            r.issueKey,
            r.projectKey,
            r.action,
            r.service,
            r.environment,
            r.version,
            r.outcome,
            r.approvedBy,
            r.region,
            r.gCO2e,
            r.sample,
            r.chainIndex,
            r.receiptHash,
            r.createdAt,
          )
          .execute();
      }
    },

    async has(dedupeKey) {
      const result = await db
        .prepare("SELECT dedupe_key FROM outbox_posted WHERE dedupe_key = ?")
        .bindParams(dedupeKey)
        .execute();
      return Array.isArray(result.rows) && result.rows.length > 0;
    },

    async record(entry) {
      await db
        .prepare(
          `INSERT INTO outbox_posted (dedupe_key, outbox_id, comment_id, posted_at) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE dedupe_key = dedupe_key`,
        )
        .bindParams(entry.dedupeKey, entry.outboxId, entry.commentId, sqlDateTime(Date.now()))
        .execute();
    },
  };
}
