import type { OutboxAck, OutboxItem } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  commentRequestBody,
  createCommentPoster,
  issueRef,
  type JiraResponse,
} from "../../src/backend/jira-comments";
import {
  type CommentPoster,
  type DrainOptions,
  drainOutboxFallback,
  type PostedLedger,
  type PostResult,
} from "../../src/backend/outbox";
import { outboxItem } from "../fixtures";

const item = (n: number, patch: Partial<OutboxItem> = {}) =>
  outboxItem({
    outboxId: `obx_01JF3Z8Q4M5N6P7R8S9T0VWX${String(n).padStart(2, "0")}`,
    dedupeKey: `receipt:${n}`,
    ...patch,
  });

function memoryLedger(initial: string[] = []): PostedLedger & { keys: Set<string> } {
  const keys = new Set(initial);
  return {
    keys,
    has: async (k) => keys.has(k),
    record: async (e) => {
      keys.add(e.dedupeKey);
    },
  };
}

function setup(items: OutboxItem[], answers: Array<PostResult | Error>, ledger = memoryLedger()) {
  const acks: OutboxAck[] = [];
  const postedItems: string[] = [];
  const queue = [...answers];
  const post: CommentPoster = async (i) => {
    postedItems.push(i.outboxId);
    const next = queue.shift() ?? { status: 201, commentId: "c", retryAfterSec: null };
    if (next instanceof Error) throw next;
    return next;
  };
  const options: DrainOptions = {
    client: {
      getOutbox: async (limit) => {
        expect(limit).toBe(20);
        return items;
      },
      ackOutbox: async (ack) => {
        acks.push(ack);
      },
    },
    post,
    posted: ledger,
    now: () => 0,
  };
  return { options, acks, postedItems, ledger };
}

const created = (id: string): PostResult => ({ status: 201, commentId: id, retryAfterSec: null });

describe("drainOutboxFallback", () => {
  it("posts each waiting comment once, records it, and acks the results", async () => {
    const { options, acks, ledger } = setup([item(1), item(2)], [created("100"), created("101")]);
    const summary = await drainOutboxFallback(options);
    expect(summary).toMatchObject({ fetched: 2, attempted: 2, posted: 2, failed: 0, acked: true });
    expect([...ledger.keys]).toEqual(["receipt:1", "receipt:2"]);
    expect(acks).toEqual([
      {
        results: [
          { outboxId: item(1).outboxId, ok: true, status: 201 },
          { outboxId: item(2).outboxId, ok: true, status: 201 },
        ],
      },
    ]);
  });

  it("doesn't post again when an earlier ack was lost", async () => {
    const { options, acks, postedItems } = setup(
      [item(1), item(2)],
      [created("101")],
      memoryLedger(["receipt:1"]),
    );
    const summary = await drainOutboxFallback(options);
    expect(postedItems).toEqual([item(2).outboxId]);
    expect(summary).toMatchObject({ alreadyPosted: 1, posted: 1 });
    expect(acks[0]?.results[0]).toEqual({ outboxId: item(1).outboxId, ok: true });
  });

  it("stops at a 429 and reports Retry-After, leaving the rest for the next run", async () => {
    const { options, acks, postedItems } = setup(
      [item(1), item(2), item(3)],
      [created("100"), { status: 429, commentId: null, retryAfterSec: 30 }],
    );
    const summary = await drainOutboxFallback(options);
    expect(postedItems).toEqual([item(1).outboxId, item(2).outboxId]);
    expect(summary).toMatchObject({ attempted: 2, rateLimited: true, retryAfterSec: 30 });
    expect(acks[0]?.results).toEqual([
      { outboxId: item(1).outboxId, ok: true, status: 201 },
      {
        outboxId: item(2).outboxId,
        ok: false,
        status: 429,
        error: "rate_limited",
        retryAfterSec: 30,
      },
    ]);
  });

  it("reports a missing work item, a refusal and an unreachable Jira with short codes", async () => {
    const { options, acks } = setup(
      [item(1), item(2), item(3)],
      [
        { status: 404, commentId: null, retryAfterSec: null },
        { status: 403, commentId: null, retryAfterSec: null },
        new Error("ECONNRESET while posting <p>secret ticket text</p>"),
      ],
    );
    const summary = await drainOutboxFallback(options);
    expect(summary.failed).toBe(3);
    expect(acks[0]?.results).toEqual([
      { outboxId: item(1).outboxId, ok: false, status: 404, error: "not_found" },
      { outboxId: item(2).outboxId, ok: false, status: 403, error: "forbidden" },
      { outboxId: item(3).outboxId, ok: false, error: "unreachable" },
    ]);
    expect(JSON.stringify(acks)).not.toContain("secret");
  });

  it("acks nothing when nothing was attempted", async () => {
    const empty = setup([], []);
    expect(await drainOutboxFallback(empty.options)).toMatchObject({ fetched: 0, acked: false });
    expect(empty.acks).toEqual([]);

    let t = 0;
    const late = setup([item(1)], []);
    late.options.now = () => {
      t += 60_000;
      return t;
    };
    expect(await drainOutboxFallback({ ...late.options, budgetMs: 1000 })).toMatchObject({
      attempted: 0,
      acked: false,
    });
    expect(late.acks).toEqual([]);
  });

  it("never puts comment bodies into the ack", async () => {
    const secret = outboxItem({
      body: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "TOP-SECRET-TICKET" }] }],
      },
    });
    const { options, acks } = setup(
      [secret],
      [{ status: 500, commentId: null, retryAfterSec: null }],
    );
    await drainOutboxFallback(options);
    expect(JSON.stringify(acks)).not.toContain("TOP-SECRET-TICKET");
    expect(acks[0]?.results[0]?.error).toBe("jira_error");
  });
});

describe("Jira comment poster", () => {
  const response = (
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): JiraResponse => ({
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  });

  it("prefers the stable issue ID and refuses anything that isn't an ID or key", () => {
    expect(issueRef(outboxItem())).toBe("10001");
    expect(issueRef(outboxItem({ issueId: null }))).toBe("DEMO-1");
    expect(issueRef(outboxItem({ issueId: "../../x", issueKey: "DEMO-1" }))).toBe("DEMO-1");
    expect(issueRef(outboxItem({ issueId: null, issueKey: "DEMO-1/../../x" }))).toBeNull();
  });

  it("posts the cloud's ADF with a NEXUS property and reads the comment ID", async () => {
    const calls: Array<{ ref: string; body: string }> = [];
    const poster = createCommentPoster(async (ref, init) => {
      calls.push({ ref, body: init.body });
      return response(201, { id: "20000" });
    });
    await expect(poster(outboxItem())).resolves.toEqual({
      status: 201,
      commentId: "20000",
      retryAfterSec: null,
    });
    expect(calls[0]?.ref).toBe("10001");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual(
      JSON.parse(commentRequestBody(outboxItem())),
    );
    expect(JSON.parse(calls[0]?.body ?? "{}").properties).toEqual([
      { key: "nexus", value: { dedupeKey: outboxItem().dedupeKey, kind: "receipt" } },
    ]);
  });

  it("reads Retry-After on a 429 and doesn't call Jira for a bad reference", async () => {
    const poster = createCommentPoster(async () => response(429, {}, { "retry-after": "12" }));
    await expect(poster(outboxItem())).resolves.toEqual({
      status: 429,
      commentId: null,
      retryAfterSec: 12,
    });
    let called = false;
    const guarded = createCommentPoster(async () => {
      called = true;
      return response(201, {});
    });
    await expect(guarded(outboxItem({ issueId: null, issueKey: "nope" }))).resolves.toMatchObject({
      status: 404,
    });
    expect(called).toBe(false);
  });
});
