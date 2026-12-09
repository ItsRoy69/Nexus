import type { PageOf, Receipt } from "@nexus/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { FEED_CURSOR, receiptToRow, syncReceiptFeed } from "../../src/backend/feed-sync";
import { errorFields, type Log, runScheduledSync } from "../../src/backend/index";
import { lifecycleEventFor } from "../../src/backend/lifecycle";
import {
  createFunctionClient,
  createFunctionTransport,
  REMOTE_KEY,
} from "../../src/backend/remote";
import {
  createReceiptStore,
  MIGRATIONS,
  type MigrationRunnerLike,
  type ReceiptRow,
  type ReceiptStore,
  type SqlLike,
  sqlDateTime,
  UPSERT_RECEIPT,
} from "../../src/backend/sql-store";
import { PanelApiError } from "../../src/shared/errors";
import { outboxItem, RECEIPT_HASH, receipt } from "../fixtures";

function memoryStore(cursor: string | null = null) {
  const rows = new Map<string, ReceiptRow>();
  const cursors: Array<string | null> = [];
  let current = cursor;
  let migrations = 0;
  const store: ReceiptStore = {
    migrate: async () => {
      migrations += 1;
    },
    getCursor: async (name) => {
      expect(name).toBe(FEED_CURSOR);
      return current;
    },
    setCursor: async (_name, value) => {
      current = value;
      cursors.push(value);
    },
    upsertReceipts: async (list) => {
      for (const r of list) rows.set(r.receiptId, r);
    },
  };
  return { store, rows, cursors, migrations: () => migrations, current: () => current };
}

const withId = (n: number): Receipt =>
  receipt({ receiptId: `rcp_01JF3Z8Q4M5N6P7R8S9T0VWX${String(n).padStart(2, "0")}` });

describe("receiptToRow", () => {
  it("keeps the summary columns of a deploy receipt", () => {
    expect(receiptToRow(receipt())).toEqual({
      receiptId: receipt().receiptId,
      auditId: "NX-7F3K-2Q",
      taskId: receipt().taskId,
      issueKey: "DEMO-1",
      projectKey: "DEMO",
      action: "deploy",
      service: "checkout",
      environment: "production",
      version: "2.3",
      outcome: "succeeded",
      approvedBy: "acc-approver",
      region: "eu-1",
      gCO2e: 1.1,
      sample: false,
      chainIndex: 4,
      receiptHash: RECEIPT_HASH,
      createdAt: "2026-12-08 10:08:05.000",
    });
  });

  it("handles suites, rollbacks, missing plans and estimate-only carbon", () => {
    const suite = receiptToRow(
      receipt({
        plan: {
          planId: "pln_x",
          planHash: RECEIPT_HASH,
          summary: "s",
          actions: [
            { type: "run_suite", suite: "regression", version: "4.2", environment: "staging" },
          ],
        },
        actuals: null,
      }),
    );
    expect([suite.service, suite.version, suite.gCO2e]).toEqual(["regression", "4.2", 1.2]);
    const rollback = receiptToRow(
      receipt({
        plan: {
          planId: "pln_x",
          planHash: RECEIPT_HASH,
          summary: "s",
          actions: [{ type: "rollback", service: "checkout", environment: "production" }],
        },
      }),
    );
    expect([rollback.action, rollback.version]).toEqual(["rollback", null]);
    const rejected = receiptToRow(
      receipt({
        plan: null,
        placement: null,
        approvals: [],
        estimates: null,
        actuals: null,
        outcome: "rejected",
      }),
    );
    expect([
      rejected.action,
      rejected.service,
      rejected.approvedBy,
      rejected.region,
      rejected.gCO2e,
    ]).toEqual([null, null, null, null, null]);
  });
});

describe("syncReceiptFeed", () => {
  it("follows the cursor page by page and keeps it at the end of the feed", async () => {
    const pages: Record<string, PageOf<Receipt>> = {
      start: { items: [withId(1), withId(2)], nextCursor: "c2" },
      c2: { items: [withId(3)], nextCursor: "c3" },
      c3: { items: [], nextCursor: null },
    };
    const asked: Array<string | null> = [];
    const mem = memoryStore();
    const summary = await syncReceiptFeed({
      client: {
        getFeed: async (cursor, limit) => {
          asked.push(cursor);
          expect(limit).toBe(50);
          return pages[cursor ?? "start"] as PageOf<Receipt>;
        },
      },
      store: mem.store,
      now: () => 0,
    });
    expect(asked).toEqual([null, "c2", "c3"]);
    expect(summary).toEqual({ pages: 3, receipts: 3, caughtUp: true });
    expect(mem.rows.size).toBe(3);
    expect(mem.cursors).toEqual(["c2", "c3"]);
    expect(mem.current()).toBe("c3");
    expect(mem.migrations()).toBe(1);
  });

  it("resumes from the stored cursor and stops at the page limit", async () => {
    let n = 0;
    const mem = memoryStore("c7");
    const summary = await syncReceiptFeed({
      client: {
        getFeed: async (cursor) => {
          n += 1;
          return { items: [withId(n)], nextCursor: `${cursor}-next` };
        },
      },
      store: mem.store,
      now: () => 0,
      maxPages: 2,
    });
    expect(summary).toEqual({ pages: 2, receipts: 2, caughtUp: false });
    expect(mem.cursors).toEqual(["c7-next", "c7-next-next"]);
  });
});

describe("Forge SQL store", () => {
  function fakeDb(rowsFor: (query: string) => unknown[] = () => []) {
    const calls: Array<{ query: string; params: unknown[] }> = [];
    const db: SqlLike = {
      prepare: (query) => ({
        bindParams: (...params) => ({
          execute: async () => {
            calls.push({ query, params });
            return { rows: rowsFor(query) };
          },
        }),
      }),
    };
    return { db, calls };
  }

  function fakeRunner() {
    const enqueued: string[] = [];
    let runs = 0;
    const runner: MigrationRunnerLike = {
      enqueue(name) {
        enqueued.push(name);
        return runner;
      },
      run: async () => {
        runs += 1;
        return [];
      },
    };
    return { runner, enqueued, runs: () => runs };
  }

  it("runs the migrations once per invocation, in order", async () => {
    const { db } = fakeDb();
    const r = fakeRunner();
    const store = createReceiptStore(db, r.runner);
    await store.migrate();
    await store.migrate();
    expect(r.enqueued).toEqual(MIGRATIONS.map(([name]) => name));
    expect(r.runs()).toBe(1);
    for (const [, statement] of MIGRATIONS)
      expect(statement).toMatch(/^CREATE TABLE IF NOT EXISTS/);
  });

  it("binds every value as a parameter, never into the SQL text", async () => {
    const { db, calls } = fakeDb((q) =>
      q.startsWith("SELECT cursor_value") ? [{ cursor_value: "c9" }] : [],
    );
    const store = createReceiptStore(db, fakeRunner().runner);
    const row = receiptToRow(receipt({ issueKey: "DEMO-1'; DROP TABLE receipts; --" }));
    await store.upsertReceipts([row]);
    expect(calls[0]?.query).toBe(UPSERT_RECEIPT);
    expect(calls[0]?.query).not.toContain("DROP");
    expect(calls[0]?.params).toHaveLength(17);
    expect(calls[0]?.params[3]).toBe("DEMO-1'; DROP TABLE receipts; --");
    await expect(store.getCursor(FEED_CURSOR)).resolves.toBe("c9");
    await store.setCursor(FEED_CURSOR, "c10", "2026-12-08T10:00:00Z");
    expect(calls.at(-1)?.params).toEqual([FEED_CURSOR, "c10", "2026-12-08 10:00:00.000"]);
  });

  it("keeps the outbox posted ledger", async () => {
    const { db, calls } = fakeDb((q) =>
      q.startsWith("SELECT dedupe_key") ? [{ dedupe_key: "k" }] : [],
    );
    const store = createReceiptStore(db, fakeRunner().runner);
    await expect(store.has("k")).resolves.toBe(true);
    await store.record({ dedupeKey: "k2", outboxId: "obx_1", commentId: "100" });
    expect(calls.at(-1)?.params.slice(0, 3)).toEqual(["k2", "obx_1", "100"]);
    expect(() => sqlDateTime("not a date")).toThrow(RangeError);
  });
});

describe("lifecycle", () => {
  it("maps the Forge lifecycle events onto C3 events", () => {
    expect(lifecycleEventFor({ eventType: "avi:forge:installed:app" })).toBe("installed");
    expect(lifecycleEventFor({ eventType: "avi:forge:upgraded:app" })).toBe("upgraded");
    expect(lifecycleEventFor({ eventType: "avi:jira:created:issue" })).toBeNull();
    expect(lifecycleEventFor(null)).toBeNull();
  });
});

describe("function transport", () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  afterEach(() => {
    delete globals.__forge_fetch__;
  });

  it("calls the nexus-cloud remote through @forge/api and parses JSON", async () => {
    const seen: Array<{ payload: unknown; path: string; init: RequestInit }> = [];
    globals.__forge_fetch__ = async (payload: unknown, path: string, init: RequestInit) => {
      seen.push({ payload, path, init });
      return new Response(null, { status: 204 });
    };
    await createFunctionClient().notifyLifecycle("installed");
    expect(seen[0]?.payload).toEqual({ type: "frc", remote: REMOTE_KEY });
    expect(seen[0]?.path).toBe("/forge/v1/lifecycle");
    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.init.body).toBe('{"event":"installed"}');
  });

  it("checks function responses against the full contract", async () => {
    globals.__forge_fetch__ = async () =>
      new Response(JSON.stringify({ items: [{ ...outboxItem(), attempts: "three" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    await expect(createFunctionClient().getOutbox()).rejects.toMatchObject({ code: "UPSTREAM" });
  });

  it("turns a platform failure into an unreachable error", async () => {
    globals.__forge_fetch__ = async () =>
      new Response("x", { status: 500, headers: { "forge-proxy-error": "REMOTE_UNAVAILABLE" } });
    await expect(createFunctionClient().verifyLedger()).rejects.toMatchObject({
      code: "UNAVAILABLE",
      status: 0,
    });
    const transport = createFunctionTransport(async () => ({
      status: 200,
      headers: { forEach: (cb) => cb("text/plain", "Content-Type") },
      text: async () => "plain words",
    }));
    await expect(transport({ method: "GET", path: "/x", headers: {} })).resolves.toEqual({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "plain words",
    });
  });
});

describe("scheduled sync", () => {
  it("runs the feed even when the outbox fails, and logs only counts and codes", async () => {
    const lines: string[] = [];
    const log: Log = (line) => lines.push(JSON.stringify(line));
    const mem = memoryStore();
    const result = await runScheduledSync({
      client: {
        getOutbox: async () => {
          throw new PanelApiError({
            code: "UPSTREAM",
            message: "upstream said <ticket text>",
            status: 502,
            retryable: true,
          });
        },
        ackOutbox: async () => undefined,
        getFeed: async () => ({ items: [receipt()], nextCursor: null }),
      },
      store: { ...mem.store, has: async () => false, record: async () => undefined },
      post: async () => ({ status: 201, commentId: "1", retryAfterSec: null }),
      now: () => 0,
      log,
    });
    expect(result.ok).toBe(false);
    expect(mem.rows.size).toBe(1);
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(["outbox_drain_failed", "feed_sync"]);
    expect(lines.join("\n")).not.toContain("ticket text");
    expect(errorFields(new TypeError("secret"))).toEqual({ error: "TypeError" });
  });
});
