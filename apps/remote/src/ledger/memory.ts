// The in-memory ledger (STUB_LEDGER=1): a labelled local implementation with the same chain,
// hashes, signatures and queries as Postgres, kept in this process only. Receipts are stored as
// their canonical JSON text, like the Postgres body column, so callers can't change them.
import { newId, type Receipt } from "@nexus/contracts";
import type { DeploymentFilter, ReceiptDraft } from "../ports.js";
import {
  actionOf,
  bodyOf,
  boundOf,
  clampLimit,
  decodeFeedCursor,
  decodeListCursor,
  encodeCursor,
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
} from "./receipts.js";
import type { NexusLedger } from "./types.js";

interface Entry {
  seq: number;
  receiptId: string;
  taskId: string;
  chainIndex: number | null;
  hash: string;
  body: string;
  createdAt: string;
  meta: Required<ReceiptMeta>;
}

export function createMemoryLedger(signer: Signer | null): NexusLedger {
  const sites = new Map<string, Entry[]>();
  let seq = 0;
  const entries = (siteId: string) => sites.get(siteId) ?? [];
  const newestFirst = (list: Entry[]) =>
    [...list].sort((a, b) =>
      a.createdAt === b.createdAt
        ? b.receiptId.localeCompare(a.receiptId)
        : b.createdAt.localeCompare(a.createdAt),
    );

  return {
    engine: "memory",

    // No awaits inside: each save runs to completion before the next starts, so the chain can't fork.
    async saveReceipt(draft: ReceiptDraft, now = new Date(), meta: ReceiptMeta = {}) {
      const list = sites.get(draft.siteId) ?? [];
      const existing = list.find((e) => e.taskId === draft.taskId);
      if (existing) return parseBody(existing.body);
      const chained = list.filter((e) => e.chainIndex !== null);
      const tail = chained[chained.length - 1];
      let auditId = newAuditId();
      while (list.some((e) => parseBody(e.body).auditId === auditId)) auditId = newAuditId();
      const receipt = seal(
        draft,
        {
          receiptId: newId("rcp", now.getTime()),
          auditId,
          chainIndex: draft.sample ? 0 : chained.length,
          prevHash: draft.sample || !tail ? null : tail.hash,
          createdAt: now.toISOString(),
        },
        signer,
      );
      list.push({
        seq: ++seq,
        receiptId: receipt.receiptId,
        taskId: receipt.taskId,
        chainIndex: draft.sample ? null : receipt.chainIndex,
        hash: receipt.hash,
        body: bodyOf(receipt),
        createdAt: receipt.createdAt,
        meta: { fixVersions: meta.fixVersions ?? [], savedGCO2e: meta.savedGCO2e ?? null },
      });
      sites.set(draft.siteId, list);
      return receipt;
    },

    async getReceipt(siteId, receiptId) {
      const e = entries(siteId).find((x) => x.receiptId === receiptId);
      return e ? parseBody(e.body) : null;
    },

    async receiptsForTask(siteId, taskId) {
      return entries(siteId)
        .filter((e) => e.taskId === taskId)
        .map((e) => parseBody(e.body));
    },

    async receiptsForIssue(siteId, issueKey) {
      return newestFirst(entries(siteId))
        .map((e) => parseBody(e.body))
        .filter((r) => r.issueKey === issueKey)
        .slice(0, 50)
        .map(summaryOf);
    },

    async listDeployments(siteId, filter: DeploymentFilter, page) {
      const from = boundOf(filter.from, "from");
      const to = boundOf(filter.to, "to");
      const after = decodeListCursor(page.cursor);
      const limit = clampLimit(page.limit);
      const matches = newestFirst(entries(siteId))
        .filter((e) => {
          if (!after) return true;
          return e.createdAt < after.at || (e.createdAt === after.at && e.receiptId < after.id);
        })
        .filter((e) => {
          const at = Date.parse(e.createdAt);
          return (from === null || at >= from) && (to === null || at <= to);
        })
        .map((e) => parseBody(e.body))
        .filter((r) => {
          const a = actionOf(r);
          return (
            (filter.projectKey === undefined || r.projectKey === filter.projectKey) &&
            (filter.service === undefined || targetOf(a) === filter.service) &&
            (filter.environment === undefined || a?.environment === filter.environment) &&
            (filter.outcome === undefined || r.outcome === filter.outcome)
          );
        });
      const items = matches.slice(0, limit);
      const last = items[items.length - 1];
      return {
        items: items.map(summaryOf),
        nextCursor:
          matches.length > limit && last ? encodeCursor([last.createdAt, last.receiptId]) : null,
      };
    },

    async feed(siteId, page) {
      const after = decodeFeedCursor(page.cursor);
      const limit = clampLimit(page.limit);
      const rest = entries(siteId).filter((e) => e.seq > after);
      const items = rest.slice(0, limit);
      const last = items[items.length - 1];
      return {
        items: items.map((e) => parseBody(e.body)),
        nextCursor: rest.length > limit && last ? encodeCursor([last.seq]) : null,
      };
    },

    async rollup(siteId, projectKey, fixVersion) {
      const rows = entries(siteId)
        .filter((e) => e.chainIndex !== null)
        .filter((e) => fixVersion === null || e.meta.fixVersions.includes(fixVersion))
        .map((e) => ({ receipt: parseBody(e.body), savedGCO2e: e.meta.savedGCO2e }))
        .filter((x) => x.receipt.projectKey === projectKey);
      return rollupFrom(projectKey, fixVersion, rows);
    },

    async verifyChain(siteId) {
      const rows = entries(siteId)
        .filter((e) => e.chainIndex !== null)
        .map((e) => ({ chainIndex: e.chainIndex as number, hash: e.hash, body: e.body }));
      return verifyRows(siteId, rows, signer, new Date());
    },

    async history(siteId, service, environment, now) {
      const receipts: Receipt[] = newestFirst(entries(siteId)).map((e) => parseBody(e.body));
      return historyFrom(receipts, service, environment, now);
    },

    async deleteSite(siteId) {
      sites.delete(siteId);
    },
  };
}
