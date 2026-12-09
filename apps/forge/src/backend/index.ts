// Forge function handlers named in manifest.yml. Logs are one JSON line of counts and error codes;
// never tokens, comment bodies, ticket text or response bodies.
import type { C2Client } from "../shared/c2-client";
import { isPanelApiError } from "../shared/errors";
import { syncReceiptFeed } from "./feed-sync";
import { createCommentPoster } from "./jira-comments";
import { lifecycleEventFor } from "./lifecycle";
import { type CommentPoster, drainOutboxFallback, type PostedLedger } from "./outbox";
import { createFunctionClient } from "./remote";
import { createReceiptStore, type ReceiptStore } from "./sql-store";

export type Log = (line: Record<string, unknown>) => void;

const log: Log = (line) => {
  console.log(JSON.stringify(line));
};

/** Only the error's class and code: messages can carry upstream text. */
export function errorFields(err: unknown): Record<string, unknown> {
  if (isPanelApiError(err)) return { error: err.code, status: err.status };
  return { error: err instanceof Error ? err.name : "unknown" };
}

export interface ScheduledDeps {
  client: Pick<C2Client, "getOutbox" | "ackOutbox" | "getFeed">;
  store: ReceiptStore & PostedLedger;
  post: CommentPoster;
  now: () => number;
  log: Log;
}

/**
 * Every five minutes: the outbox fallback first (comments people are waiting for), then the
 * receipt feed. Each half runs even if the other fails.
 */
export async function runScheduledSync(deps: ScheduledDeps): Promise<{ ok: boolean }> {
  let ok = true;
  try {
    await deps.store.migrate();
    const outbox = await drainOutboxFallback({
      client: deps.client,
      post: deps.post,
      posted: deps.store,
      now: deps.now,
      budgetMs: 45_000,
    });
    deps.log({ event: "outbox_drain", ...outbox });
  } catch (err) {
    ok = false;
    deps.log({ event: "outbox_drain_failed", ...errorFields(err) });
  }
  try {
    const feed = await syncReceiptFeed({
      client: deps.client,
      store: deps.store,
      now: deps.now,
      budgetMs: 45_000,
    });
    deps.log({ event: "feed_sync", ...feed });
  } catch (err) {
    ok = false;
    deps.log({ event: "feed_sync_failed", ...errorFields(err) });
  }
  return { ok };
}

export async function scheduledSync(): Promise<{ ok: boolean }> {
  return runScheduledSync({
    client: createFunctionClient(),
    store: createReceiptStore(),
    post: createCommentPoster(),
    now: Date.now,
    log,
  });
}

/** avi:forge:installed:app and avi:forge:upgraded:app. A failure is rethrown so Forge records it. */
export async function lifecycle(event: unknown): Promise<void> {
  const c3 = lifecycleEventFor(event);
  if (!c3) {
    log({ event: "lifecycle_ignored" });
    return;
  }
  try {
    await createFunctionClient().notifyLifecycle(c3);
    log({ event: "lifecycle_sent", lifecycle: c3 });
  } catch (err) {
    log({ event: "lifecycle_failed", lifecycle: c3, ...errorFields(err) });
    throw err;
  }
}

/** Runs before the app is removed (55 s). Uninstall goes ahead whatever the cloud answers. */
export async function preUninstall(): Promise<void> {
  try {
    await createFunctionClient().notifyLifecycle("uninstalling");
    log({ event: "lifecycle_sent", lifecycle: "uninstalling" });
  } catch (err) {
    log({ event: "lifecycle_failed", lifecycle: "uninstalling", ...errorFields(err) });
  }
}
