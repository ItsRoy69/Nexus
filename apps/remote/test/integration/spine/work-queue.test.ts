// D26 on real Postgres: concurrent claims never hand out the same item twice or two items of one
// task at once; coalescing never loses a wakeup; timers, retries and dead items behave.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buryWork,
  claimWork,
  completeWork,
  enqueue,
  retryWork,
} from "../../../src/orchestrator/work-queue.js";
import { openTestDb, type TestDb } from "../../helpers/db.js";

let db: TestDb;
beforeAll(async () => {
  db = await openTestDb({ files: ["0001_core.sql"] });
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.truncateAll();
});

const NOW = new Date("2026-12-08T10:00:00Z");
const at = (sec: number) => new Date(NOW.getTime() + sec * 1000).toISOString();

describe("work queue", () => {
  it("never claims an item twice across concurrent workers", async () => {
    for (let i = 0; i < 40; i++) {
      await enqueue(db, { siteId: "s", taskId: `tsk_${i}`, kind: "advance", runAt: at(0) }, at(0));
    }
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, w) => claimWork(db, `w${w}`, 10, NOW)),
    );
    const ids = claims.flat().map((c) => c.workId);
    expect(ids).toHaveLength(40);
    expect(new Set(ids).size).toBe(40);
    const { rows } = await db.query<{ n: string }>(
      "SELECT count(DISTINCT locked_by) AS n FROM core.work WHERE locked_by IS NOT NULL",
    );
    expect(Number(rows[0]?.n)).toBeGreaterThan(1);
  });

  it("claims at most one item per task at a time", async () => {
    await enqueue(db, { siteId: "s", taskId: "tsk_a", kind: "advance", runAt: at(0) }, at(0));
    await enqueue(db, { siteId: "s", taskId: "tsk_a", kind: "handoff", runAt: at(0) }, at(0));
    await enqueue(db, { siteId: "s", taskId: "tsk_b", kind: "advance", runAt: at(0) }, at(0));
    const first = await claimWork(db, "w1", 10, NOW);
    expect(first.map((w) => w.taskId).sort()).toEqual(["tsk_a", "tsk_b"]);
    // tsk_a's second item waits while the first is claimed, whoever asks.
    expect(await claimWork(db, "w2", 10, NOW)).toEqual([]);
    const a = first.find((w) => w.taskId === "tsk_a");
    await completeWork(db, a?.workId as number);
    const next = await claimWork(db, "w2", 10, NOW);
    expect(next.map((w) => [w.taskId, w.kind])).toEqual([["tsk_a", "handoff"]]);
  });

  it("coalesces advance requests without losing a wakeup during a claim", async () => {
    const e = (runAt = at(0)) =>
      enqueue(db, { siteId: "s", taskId: "tsk_c", kind: "advance", runAt, coalesce: true }, at(0));
    expect(await e()).toBe(true);
    expect(await e()).toBe(false);
    const [claimed] = await claimWork(db, "w1", 5, NOW);
    expect(claimed?.taskId).toBe("tsk_c");
    // A new event while the first is running: it must queue another pass.
    expect(await e()).toBe(true);
    expect(await e()).toBe(false);
    await completeWork(db, claimed?.workId as number);
    expect((await claimWork(db, "w1", 5, NOW)).map((w) => w.taskId)).toEqual(["tsk_c"]);
  });

  it("keeps one timer per dedupe key, and runs it only when due", async () => {
    const timer = () =>
      enqueue(
        db,
        {
          siteId: "s",
          taskId: "tsk_t",
          kind: "expire_plan",
          runAt: at(60),
          dedupeKey: "expire:pln_1",
        },
        at(0),
      );
    expect(await timer()).toBe(true);
    expect(await timer()).toBe(false);
    expect(await claimWork(db, "w", 5, NOW)).toEqual([]);
    const due = await claimWork(db, "w", 5, new Date(NOW.getTime() + 61_000));
    expect(due.map((w) => w.kind)).toEqual(["expire_plan"]);
  });

  it("retries later, buries dead items, and re-claims an item whose lease ran out", async () => {
    await enqueue(db, { siteId: "s", taskId: "tsk_r", kind: "advance", runAt: at(0) }, at(0));
    const [item] = await claimWork(db, "w", 5, NOW);
    expect(item?.attempts).toBe(1);
    await retryWork(db, item?.workId as number, at(30), "NexusError UPSTREAM");
    expect(await claimWork(db, "w", 5, NOW)).toEqual([]);
    const [again] = await claimWork(db, "w", 5, new Date(NOW.getTime() + 31_000));
    expect(again?.attempts).toBe(2);
    await buryWork(db, again?.workId as number, "NexusError UPSTREAM", at(31));
    expect(await claimWork(db, "w", 5, new Date(NOW.getTime() + 3_600_000))).toEqual([]);

    await enqueue(db, { siteId: "s", taskId: "tsk_l", kind: "advance", runAt: at(0) }, at(0));
    expect(await claimWork(db, "crashed", 5, NOW)).toHaveLength(1);
    expect(await claimWork(db, "w", 5, new Date(NOW.getTime() + 60_000))).toEqual([]);
    const recovered = await claimWork(db, "w", 5, new Date(NOW.getTime() + 301_000));
    expect(recovered.map((w) => w.taskId)).toEqual(["tsk_l"]);
  });
});
