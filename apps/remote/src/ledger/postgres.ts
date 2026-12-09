// The Postgres ledger (ledger.receipts, migrations/0003_ledger.sql). Appends take a per-site
// advisory lock inside the transaction, read the chain's tail and insert the next link, so two
// receipts saved at the same moment still make one chain (E8.1). A repeat for a task returns the
// receipt it already has. The table refuses UPDATE and DELETE except deleteSite's.
import { newId } from "@nexus/contracts";
import type { Db } from "../db/types.js";
import type { DeploymentFilter, ReceiptDraft } from "../ports.js";
import {
  actionOf,
  bodyOf,
  boundOf,
  clampLimit,
  decodeFeedCursor,
  decodeListCursor,
  encodeCursor,
  gramsOf,
  historyFrom,
  newAuditId,
  parseBody,
  type ReceiptMeta,
  rollupFrom,
  type Signer,
  seal,
  summaryOf,
  targetOf,
  verifyRows,
  versionOf,
  withoutNul,
} from "./receipts.js";
import type { NexusLedger } from "./types.js";

/** The advisory-lock class for ledger appends; the second key is the site. */
const LOCK_CLASS = 0x4e584c; // "NXL"

export function createPostgresLedger(db: Db, signer: Signer | null): NexusLedger {
  const bodies = (rows: { body: string }[]) => rows.map((r) => parseBody(r.body));

  return {
    engine: "postgres",

    async saveReceipt(draft: ReceiptDraft, now = new Date(), meta: ReceiptMeta = {}) {
      return db.tx(async (q) => {
        await q.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [
          LOCK_CLASS,
          draft.siteId,
        ]);
        const existing = await q.query<{ body: string }>(
          "SELECT body FROM ledger.receipts WHERE site_id = $1 AND task_id = $2",
          [draft.siteId, draft.taskId],
        );
        if (existing.rows[0]) return parseBody(existing.rows[0].body);

        let chainIndex = 0;
        let prevHash: string | null = null;
        if (!draft.sample) {
          const tail = await q.query<{ chain_index: number; hash: string }>(
            `SELECT chain_index, hash FROM ledger.receipts
              WHERE site_id = $1 AND chain_index IS NOT NULL
              ORDER BY chain_index DESC LIMIT 1`,
            [draft.siteId],
          );
          if (tail.rows[0]) {
            chainIndex = tail.rows[0].chain_index + 1;
            prevHash = tail.rows[0].hash;
          }
        }
        let auditId = newAuditId();
        for (let i = 0; i < 5; i++) {
          const taken = await q.query(
            "SELECT 1 FROM ledger.receipts WHERE site_id = $1 AND audit_id = $2",
            [draft.siteId, auditId],
          );
          if (taken.rows.length === 0) break;
          auditId = newAuditId();
        }
        const receipt = seal(
          draft,
          {
            receiptId: newId("rcp", now.getTime()),
            auditId,
            chainIndex,
            prevHash,
            createdAt: now.toISOString(),
          },
          signer,
        );
        const a = actionOf(receipt);
        await q.query(
          `INSERT INTO ledger.receipts
             (site_id, receipt_id, task_id, audit_id, chain_index, prev_hash, hash, sample,
              issue_key, project_key, outcome, action_type, target, environment, version,
              fix_versions, g_co2e, saved_g_co2e, cpu_sec, created_at, body)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                   $19, $20, $21)`,
          [
            receipt.siteId,
            receipt.receiptId,
            receipt.taskId,
            receipt.auditId,
            receipt.sample ? null : receipt.chainIndex,
            receipt.sample ? null : receipt.prevHash,
            receipt.hash,
            receipt.sample,
            receipt.issueKey,
            receipt.projectKey,
            receipt.outcome,
            a?.type ?? null,
            targetOf(a),
            a?.environment ?? null,
            versionOf(a),
            (meta.fixVersions ?? []).map(withoutNul),
            gramsOf(receipt),
            meta.savedGCO2e ?? null,
            receipt.actuals?.cpuSec ?? null,
            receipt.createdAt,
            bodyOf(receipt),
          ],
        );
        return receipt;
      });
    },

    async getReceipt(siteId, receiptId) {
      const { rows } = await db.query<{ body: string }>(
        "SELECT body FROM ledger.receipts WHERE site_id = $1 AND receipt_id = $2",
        [siteId, receiptId],
      );
      return rows[0] ? parseBody(rows[0].body) : null;
    },

    async receiptsForTask(siteId, taskId) {
      const { rows } = await db.query<{ body: string }>(
        "SELECT body FROM ledger.receipts WHERE site_id = $1 AND task_id = $2 ORDER BY seq",
        [siteId, taskId],
      );
      return bodies(rows);
    },

    async receiptsForIssue(siteId, issueKey) {
      const { rows } = await db.query<{ body: string }>(
        `SELECT body FROM ledger.receipts WHERE site_id = $1 AND issue_key = $2
          ORDER BY created_at DESC, receipt_id DESC LIMIT 50`,
        [siteId, issueKey],
      );
      return bodies(rows).map(summaryOf);
    },

    async listDeployments(siteId, filter: DeploymentFilter, page) {
      const from = boundOf(filter.from, "from");
      const to = boundOf(filter.to, "to");
      const after = decodeListCursor(page.cursor);
      const limit = clampLimit(page.limit);
      const where = ["site_id = $1"];
      const params: unknown[] = [siteId];
      const add = (sql: string, value: unknown) => {
        params.push(value);
        where.push(sql.replace("?", `$${params.length}`));
      };
      if (filter.projectKey !== undefined) add("project_key = ?", filter.projectKey);
      if (filter.service !== undefined) add("target = ?", filter.service);
      if (filter.environment !== undefined) add("environment = ?", filter.environment);
      if (filter.outcome !== undefined) add("outcome = ?", filter.outcome);
      if (from !== null) add("created_at >= ?", new Date(from).toISOString());
      if (to !== null) add("created_at <= ?", new Date(to).toISOString());
      if (after) {
        params.push(after.at, after.id);
        where.push(
          `(created_at, receipt_id) < ($${params.length - 1}::timestamptz, $${params.length})`,
        );
      }
      params.push(limit + 1);
      const { rows } = await db.query<{ body: string }>(
        `SELECT body FROM ledger.receipts WHERE ${where.join(" AND ")}
          ORDER BY created_at DESC, receipt_id DESC LIMIT $${params.length}`,
        params,
      );
      const receipts = bodies(rows);
      const items = receipts.slice(0, limit);
      const last = items[items.length - 1];
      return {
        items: items.map(summaryOf),
        nextCursor:
          receipts.length > limit && last ? encodeCursor([last.createdAt, last.receiptId]) : null,
      };
    },

    async feed(siteId, page) {
      const after = decodeFeedCursor(page.cursor);
      const limit = clampLimit(page.limit);
      const { rows } = await db.query<{ seq: number; body: string }>(
        `SELECT seq, body FROM ledger.receipts WHERE site_id = $1 AND seq > $2
          ORDER BY seq LIMIT $3`,
        [siteId, after, limit + 1],
      );
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return {
        items: bodies(items),
        nextCursor: rows.length > limit && last ? encodeCursor([Number(last.seq)]) : null,
      };
    },

    async rollup(siteId, projectKey, fixVersion) {
      const { rows } = await db.query<{ body: string; saved_g_co2e: number | null }>(
        `SELECT body, saved_g_co2e FROM ledger.receipts
          WHERE site_id = $1 AND project_key = $2 AND NOT sample
            AND ($3::text IS NULL OR $3 = ANY (fix_versions))
          ORDER BY chain_index`,
        [siteId, projectKey, fixVersion],
      );
      return rollupFrom(
        projectKey,
        fixVersion,
        rows.map((r) => ({ receipt: parseBody(r.body), savedGCO2e: r.saved_g_co2e })),
      );
    },

    async verifyChain(siteId) {
      const { rows } = await db.query<{ chain_index: number; hash: string; body: string }>(
        `SELECT chain_index, hash, body FROM ledger.receipts
          WHERE site_id = $1 AND chain_index IS NOT NULL ORDER BY chain_index`,
        [siteId],
      );
      return verifyRows(
        siteId,
        rows.map((r) => ({ chainIndex: r.chain_index, hash: r.hash, body: r.body })),
        signer,
        new Date(),
      );
    },

    async history(siteId, service, environment, now) {
      const { rows } = await db.query<{ body: string }>(
        `SELECT body FROM ledger.receipts
          WHERE site_id = $1 AND target = $2 AND environment = $3
          ORDER BY created_at DESC, receipt_id DESC LIMIT 200`,
        [siteId, service, environment],
      );
      return historyFrom(bodies(rows), service, environment, now);
    },

    async deleteSite(siteId) {
      await db.tx(async (q) => {
        // The append-only trigger lets this one transaction delete this one site's receipts.
        await q.query("SELECT set_config('nexus.ledger_delete_site', $1, true)", [siteId]);
        await q.query("DELETE FROM ledger.receipts WHERE site_id = $1", [siteId]);
      });
    },
  };
}
