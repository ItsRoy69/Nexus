// C11 outbox in Postgres (migrations/0002_atlassian_outbox.sql) against a fake Jira: one comment per
// dedupe key, drains that post each comment once, 429 waits without counting, 404 drops, bounded
// attempts, the Forge fallback's pending/ack, the test-mode sink, and uninstall.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createJiraWriter, type JiraWriterOptions } from "../../../src/jira-writer/index.js";
import type { EnqueueCommentInput } from "../../../src/ports.js";
import { openTestDb, type TestDb } from "../../helpers/db.js";

let db: TestDb;
beforeAll(async () => {
  db = await openTestDb({ files: ["0002_atlassian_outbox.sql"] });
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.truncateAll();
});

const T0 = new Date("2026-12-08T14:00:00Z");
const sec = (s: number) => new Date(T0.getTime() + s * 1000);
const BASE = "https://api.atlassian.com/ex/jira/cloud-1";
const TOKEN = "system-token-for-tests-only";
const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

/** A fake Jira: answers each call with the next status (default 201). */
function fakeJira(statuses: (number | { status: number; retryAfter?: string })[] = []) {
  const calls: { url: string; body: unknown }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const next = statuses.shift() ?? 201;
    const { status, retryAfter } = typeof next === "number" ? { status: next } : next;
    if (status === 201) return Response.json({ id: String(10_000 + calls.length) }, { status });
    return new Response("{}", {
      status,
      headers: retryAfter ? { "retry-after": retryAfter } : {},
    });
  }) as typeof fetch;
  return { impl, calls };
}

function writer(over: Partial<JiraWriterOptions> & { clockAt?: () => Date } = {}) {
  let tick = 0;
  return createJiraWriter({
    db,
    mode: "jira",
    // Each call a millisecond later, so the outbox order is the order comments were queued.
    clock: over.clockAt ?? (() => sec(tick++ / 1000)),
    ...over,
  });
}
const comment = (n: number, over: Partial<EnqueueCommentInput> = {}): EnqueueCommentInput => ({
  siteId: "site-1",
  issueKey: `DEMO-${n}`,
  issueId: String(10_000 + n),
  kind: "receipt",
  body: adf(`Receipt ${n}`),
  dedupeKey: `receipt:rcp_${n}`,
  ...over,
});
const rows = async (siteId = "site-1") =>
  (
    await db.query<{ dedupe_key: string; status: string; attempts: number; next_at: string }>(
      `SELECT dedupe_key, status, attempts, next_at FROM atlassian.outbox
        WHERE site_id = $1 ORDER BY created_at, outbox_id`,
      [siteId],
    )
  ).rows.map((r) => ({ ...r, next_at: new Date(r.next_at).toISOString() }));
const drain = (w: ReturnType<typeof writer>, now: Date, limit?: number) =>
  w.drainOutbox({ siteId: "site-1", apiBaseUrl: BASE, systemToken: TOKEN, now, limit });

describe("outbox (Postgres)", () => {
  it("queues one comment per dedupe key, even when queued at the same moment", async () => {
    const w = writer();
    const first = await w.enqueueComment(comment(1));
    expect(first.duplicate).toBe(false);
    expect(first.outboxId).toMatch(/^obx_[0-9A-Z]{26}$/);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => w.enqueueComment(comment(1, { body: adf("changed") }))),
    );
    expect(results.every((r) => r.duplicate && r.outboxId === first.outboxId)).toBe(true);
    expect(await rows()).toHaveLength(1);
    // The same key on another site is another comment.
    expect((await w.enqueueComment(comment(1, { siteId: "site-2" }))).duplicate).toBe(false);
  });

  it("refuses comments Jira can't take", async () => {
    const w = writer();
    const bad: Partial<EnqueueCommentInput>[] = [
      { issueKey: "demo-1" },
      { issueId: "abc" },
      { kind: "note" as EnqueueCommentInput["kind"] },
      { dedupeKey: "has spaces" },
      { body: { type: "paragraph", content: [] } },
      { body: adf("x".repeat(40_000)) },
    ];
    for (const over of bad) {
      await expect(w.enqueueComment(comment(1, over))).rejects.toMatchObject({ code: "INVALID" });
    }
    expect(await rows()).toEqual([]);
  });

  it("posts queued comments once, oldest first, as the app", async () => {
    const jira = fakeJira();
    const w = writer({ fetchImpl: jira.impl });
    for (const n of [1, 2, 3]) await w.enqueueComment(comment(n));
    expect(await drain(w, sec(1))).toEqual({ posted: 3, failed: 0, deferred: 0 });
    expect(jira.calls.map((c) => c.url)).toEqual(
      [10_001, 10_002, 10_003].map((id) => `${BASE}/rest/api/3/issue/${id}/comment`),
    );
    expect(jira.calls[0]?.body).toEqual({ body: adf("Receipt 1") });
    expect((await rows()).map((r) => r.status)).toEqual(["posted", "posted", "posted"]);
    const { rows: ids } = await db.query<{ comment_id: string }>(
      "SELECT comment_id FROM atlassian.outbox ORDER BY created_at",
    );
    expect(ids.map((r) => r.comment_id)).toEqual(["10001", "10002", "10003"]);
    expect(await drain(w, sec(2))).toEqual({ posted: 0, failed: 0, deferred: 0 });
    expect(jira.calls).toHaveLength(3);
  });

  it("does nothing in Jira mode without a system token or address", async () => {
    const jira = fakeJira();
    const w = writer({ fetchImpl: jira.impl });
    await w.enqueueComment(comment(1));
    for (const [apiBaseUrl, systemToken] of [
      [null, TOKEN],
      [BASE, null],
    ] as const) {
      expect(
        await w.drainOutbox({ siteId: "site-1", apiBaseUrl, systemToken, now: sec(1) }),
      ).toEqual({ posted: 0, failed: 0, deferred: 0 });
    }
    expect(jira.calls).toHaveLength(0);
    expect((await rows())[0]?.status).toBe("pending");
  });

  it("waits out a 429 without counting it, and holds the rest of the batch too", async () => {
    const jira = fakeJira([{ status: 429, retryAfter: "120" }]);
    const w = writer({ fetchImpl: jira.impl });
    for (const n of [1, 2, 3]) await w.enqueueComment(comment(n));
    expect(await drain(w, sec(1))).toEqual({ posted: 0, failed: 0, deferred: 3 });
    expect(jira.calls).toHaveLength(1);
    expect(await rows()).toEqual(
      [1, 2, 3].map((n) => ({
        dedupe_key: `receipt:rcp_${n}`,
        status: "pending",
        attempts: 0,
        next_at: sec(121).toISOString(),
      })),
    );
    expect(await drain(w, sec(60))).toEqual({ posted: 0, failed: 0, deferred: 0 });
    expect(jira.calls).toHaveLength(1);
    expect(await drain(w, sec(121))).toEqual({ posted: 3, failed: 0, deferred: 0 });
  });

  it("drops a comment whose work item is gone (E3.2) and carries on", async () => {
    const jira = fakeJira([404]);
    const w = writer({ fetchImpl: jira.impl });
    for (const n of [1, 2]) await w.enqueueComment(comment(n));
    expect(await drain(w, sec(1))).toEqual({ posted: 1, failed: 1, deferred: 0 });
    expect((await rows()).map((r) => r.status)).toEqual(["dropped", "posted"]);
    expect(await drain(w, sec(3600))).toEqual({ posted: 0, failed: 0, deferred: 0 });
    expect(jira.calls).toHaveLength(2);
  });

  it("backs off after failures and gives up after the last attempt", async () => {
    const jira = fakeJira([500, 503, 502, 500]);
    const w = writer({ fetchImpl: jira.impl, maxAttempts: 3 });
    await w.enqueueComment(comment(1));
    expect(await drain(w, sec(1))).toEqual({ posted: 0, failed: 0, deferred: 1 });
    expect((await rows())[0]).toMatchObject({ attempts: 1, next_at: sec(31).toISOString() });
    expect(await drain(w, sec(30))).toEqual({ posted: 0, failed: 0, deferred: 0 });
    expect(await drain(w, sec(31))).toEqual({ posted: 0, failed: 0, deferred: 1 });
    expect((await rows())[0]).toMatchObject({ attempts: 2, next_at: sec(91).toISOString() });
    expect(await drain(w, sec(91))).toEqual({ posted: 0, failed: 1, deferred: 0 });
    expect((await rows())[0]).toMatchObject({ status: "failed", attempts: 3 });
    expect(await drain(w, sec(10_000))).toEqual({ posted: 0, failed: 0, deferred: 0 });
    expect(jira.calls).toHaveLength(3);
  });

  it("stops a batch when the token isn't accepted, counting only the comment it tried", async () => {
    const jira = fakeJira([401]);
    const w = writer({ fetchImpl: jira.impl });
    for (const n of [1, 2, 3]) await w.enqueueComment(comment(n));
    expect(await drain(w, sec(1))).toEqual({ posted: 0, failed: 0, deferred: 3 });
    expect((await rows()).map((r) => r.attempts)).toEqual([1, 0, 0]);
    expect(await drain(w, sec(2))).toEqual({ posted: 2, failed: 0, deferred: 0 });
  });

  it("never posts a comment twice when two drains run at once", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const slow = (async (url: string | URL | Request) => {
      calls.push(String(url));
      await gate;
      return Response.json({ id: "1" }, { status: 201 });
    }) as typeof fetch;
    const w = writer({ fetchImpl: slow });
    for (const n of [1, 2, 3, 4]) await w.enqueueComment(comment(n));
    const both = Promise.all([drain(w, sec(1), 2), drain(w, sec(1), 2), drain(w, sec(1), 2)]);
    setTimeout(release, 50);
    const results = await both;
    expect(results.reduce((s, r) => s + r.posted, 0)).toBe(4);
    expect(new Set(calls).size).toBe(4);
    expect(calls).toHaveLength(4);
  });

  it("serves the Forge fallback with a lease, and takes its acks", async () => {
    let now = sec(0);
    const w = writer({ clockAt: () => now });
    for (const n of [1, 2, 3, 4]) {
      now = sec(n);
      await w.enqueueComment(comment(n));
    }
    now = sec(10);
    const items = await w.pending("site-1", 10);
    expect(items.map((i) => i.dedupeKey)).toEqual([1, 2, 3, 4].map((n) => `receipt:rcp_${n}`));
    expect(items[0]).toMatchObject({
      issueKey: "DEMO-1",
      issueId: "10001",
      kind: "receipt",
      body: adf("Receipt 1"),
      attempts: 0,
      createdAt: sec(1).toISOString(),
    });
    expect(await w.pending("site-1", 10)).toEqual([]);
    const [a, b, c, d] = items.map((i) => i.outboxId);
    await w.ack("site-1", {
      results: [
        { outboxId: a as string, ok: true, status: 201 },
        {
          outboxId: b as string,
          ok: false,
          status: 429,
          retryAfterSec: 300,
          error: "rate_limited",
        },
        { outboxId: c as string, ok: false, status: 404, error: "not_found" },
        { outboxId: d as string, ok: false, error: "unreachable" },
      ],
    });
    // Another site's ack can't touch these.
    await w.ack("site-2", { results: [{ outboxId: d as string, ok: true }] });
    expect((await rows()).map((r) => [r.status, r.attempts, r.next_at])).toEqual([
      ["posted", 0, sec(1).toISOString()],
      ["pending", 0, sec(310).toISOString()],
      ["dropped", 0, sec(10).toISOString()],
      ["pending", 1, sec(40).toISOString()],
    ]);
    now = sec(200);
    expect((await w.pending("site-1", 10)).map((i) => i.outboxId)).toEqual([d]);
  });

  it("records comments in test mode instead of posting them", async () => {
    const jira = fakeJira();
    const sink = writer({ mode: "local-sink", fetchImpl: jira.impl });
    expect(sink.mode).toBe("local-sink");
    await sink.enqueueComment(comment(1));
    await sink.enqueueComment(
      comment(1, { kind: "approval_request", dedupeKey: "approval:pln_1" }),
    );
    await sink.enqueueComment(comment(2));
    expect(
      await sink.drainOutbox({
        siteId: "site-1",
        apiBaseUrl: null,
        systemToken: null,
        now: sec(5),
      }),
    ).toEqual({ posted: 3, failed: 0, deferred: 0 });
    expect(jira.calls).toHaveLength(0);
    expect(await sink.localComments("site-1", "DEMO-1")).toEqual([
      {
        dedupeKey: "receipt:rcp_1",
        kind: "receipt",
        body: adf("Receipt 1"),
        postedAt: sec(5).toISOString(),
      },
      {
        dedupeKey: "approval:pln_1",
        kind: "approval_request",
        body: adf("Receipt 1"),
        postedAt: sec(5).toISOString(),
      },
    ]);
    expect(await sink.localComments("site-2", "DEMO-1")).toEqual([]);
    await expect(writer().localComments("site-1", "DEMO-1")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("deletes one site's comments on uninstall", async () => {
    const sink = writer({ mode: "local-sink" });
    await sink.enqueueComment(comment(1));
    await sink.enqueueComment(comment(1, { siteId: "site-2" }));
    await sink.drainOutbox({ siteId: "site-1", apiBaseUrl: null, systemToken: null, now: sec(5) });
    await sink.enqueueComment(comment(2));
    await sink.deleteSite("site-1");
    expect(await rows("site-1")).toEqual([]);
    expect(await sink.localComments("site-1", "DEMO-1")).toEqual([]);
    expect(await rows("site-2")).toHaveLength(1);
  });
});
