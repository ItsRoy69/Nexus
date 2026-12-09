// Receipt feed sync: C2 GET /feed (oldest first) into Forge SQL, page by page, keeping the cursor
// in `sync_state`. Writes are idempotent by receipt ID, so re-reading a page is harmless.
import type { Receipt } from "@nexus/contracts";
import type { C2Client } from "../shared/c2-client";
import { type ReceiptRow, type ReceiptStore, sqlDateTime } from "./sql-store";

export const FEED_CURSOR = "receipt_feed";

export function receiptToRow(receipt: Receipt): ReceiptRow {
  const action = receipt.plan?.actions[0] ?? null;
  const approved = receipt.approvals.find((a) => a.decision === "approved");
  const gCO2e = receipt.actuals?.gCO2e ?? receipt.estimates?.est_gCO2e ?? null;
  return {
    receiptId: receipt.receiptId,
    auditId: receipt.auditId,
    taskId: receipt.taskId,
    issueKey: receipt.issueKey,
    projectKey: receipt.projectKey,
    action: action?.type ?? null,
    service: action ? (action.type === "run_suite" ? action.suite : action.service) : null,
    environment: action?.environment ?? null,
    version: action
      ? action.type === "rollback"
        ? (action.toVersion ?? null)
        : action.version
      : null,
    outcome: receipt.outcome,
    approvedBy: approved?.by ?? null,
    region: receipt.placement?.region ?? null,
    gCO2e: typeof gCO2e === "number" && Number.isFinite(gCO2e) ? gCO2e : null,
    sample: receipt.sample,
    chainIndex: receipt.chainIndex,
    receiptHash: receipt.hash,
    createdAt: sqlDateTime(receipt.createdAt),
  };
}

export interface FeedSyncOptions {
  client: Pick<C2Client, "getFeed">;
  store: ReceiptStore;
  now?: () => number;
  budgetMs?: number;
  pageSize?: number;
  maxPages?: number;
}

export interface FeedSyncSummary {
  pages: number;
  receipts: number;
  caughtUp: boolean;
}

export async function syncReceiptFeed(options: FeedSyncOptions): Promise<FeedSyncSummary> {
  const now = options.now ?? Date.now;
  const started = now();
  const budgetMs = options.budgetMs ?? 30_000;
  const maxPages = options.maxPages ?? 20;
  await options.store.migrate();
  let cursor = await options.store.getCursor(FEED_CURSOR);
  const summary: FeedSyncSummary = { pages: 0, receipts: 0, caughtUp: false };

  while (summary.pages < maxPages && now() - started <= budgetMs) {
    const page = await options.client.getFeed(cursor, options.pageSize ?? 50);
    summary.pages += 1;
    if (page.items.length > 0) {
      await options.store.upsertReceipts(page.items.map(receiptToRow));
      summary.receipts += page.items.length;
    }
    if (page.nextCursor === null) {
      // The end of the feed: keep the cursor, so the next run re-reads this page plus anything new.
      summary.caughtUp = true;
      break;
    }
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
    await options.store.setCursor(FEED_CURSOR, cursor, new Date(now()).toISOString());
  }
  return summary;
}
