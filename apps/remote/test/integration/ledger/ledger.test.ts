// C10 ledger in Postgres (migrations/0003_ledger.sql): parallel appends keep one chain per site
// (E8.1, advisory lock), a task is saved once, the table refuses UPDATE and DELETE except
// deleteSite's, tampering behind the trigger's back is found, and the SQL queries answer like the
// memory ledger.
import { canonicalize, type Receipt } from "@nexus/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLedger, type NexusLedger } from "../../../src/ledger/index.js";
import { openTestDb, type TestDb } from "../../helpers/db.js";
import { draft, KEY_ID, TEST_SEED } from "../../unit/ledger/_drafts.js";

let db: TestDb;
let ledger: NexusLedger;
beforeAll(async () => {
  db = await openTestDb({ files: ["0003_ledger.sql"] });
  ledger = createLedger({ db, signingSeed: TEST_SEED, keyId: KEY_ID });
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.truncateAll();
});

const NOW = new Date("2026-12-08T14:00:00Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const count = async (siteId: string) => {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM ledger.receipts WHERE site_id = $1",
    [siteId],
  );
  return rows[0]?.n ?? 0;
};
const withoutTrigger = async (sql: string, params: unknown[] = []) => {
  await db.query("ALTER TABLE ledger.receipts DISABLE TRIGGER receipts_append_only");
  try {
    await db.query(sql, params);
  } finally {
    await db.query("ALTER TABLE ledger.receipts ENABLE TRIGGER receipts_append_only");
  }
};

describe("ledger (Postgres)", () => {
  it("keeps one chain per site when receipts are saved in parallel (E8.1)", async () => {
    expect(ledger.engine).toBe("postgres");
    const saved = await Promise.all([
      ...Array.from({ length: 24 }, (_, i) => ledger.saveReceipt(draft(), at(i % 3))),
      ...Array.from({ length: 8 }, () => ledger.saveReceipt(draft({ siteId: "site-2" }), NOW)),
    ]);
    const site1 = saved
      .filter((r) => r.siteId === "site-1")
      .sort((a, b) => a.chainIndex - b.chainIndex);
    expect(site1.map((r) => r.chainIndex)).toEqual(Array.from({ length: 24 }, (_, i) => i));
    site1.forEach((r, i) => {
      expect(r.prevHash).toBe(i === 0 ? null : site1[i - 1]?.hash);
    });
    expect(await ledger.verifyChain("site-1")).toMatchObject({ ok: true, count: 24 });
    expect(await ledger.verifyChain("site-2")).toMatchObject({ ok: true, count: 8 });
  });

  it("saves a task's receipt once, even when it's saved several times at once", async () => {
    const d = draft();
    const results = await Promise.all([
      ledger.saveReceipt(d, NOW),
      ledger.saveReceipt(d, at(1)),
      ledger.saveReceipt({ ...d, outcome: "failed" }, at(2)),
    ]);
    expect(new Set(results.map((r) => r.receiptId)).size).toBe(1);
    expect(await count("site-1")).toBe(1);
    expect(await ledger.receiptsForTask("site-1", d.taskId)).toEqual([results[0]]);
  });

  it("stores the receipt's canonical JSON, exactly as hashed and signed, with its filter columns", async () => {
    const nul = String.fromCharCode(0);
    const r = await ledger.saveReceipt(draft({ reason: `Done${nul}.` }), NOW, {
      fixVersions: [`2.3${nul}`],
      savedGCO2e: 0.25,
    });
    expect(r.reason).toBe("Done.");
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT chain_index, prev_hash, hash, sample, issue_key, project_key, outcome, action_type,
              target, environment, version, fix_versions, g_co2e, saved_g_co2e, cpu_sec, body
         FROM ledger.receipts WHERE receipt_id = $1`,
      [r.receiptId],
    );
    expect(rows[0]).toEqual({
      chain_index: 0,
      prev_hash: null,
      hash: r.hash,
      sample: false,
      issue_key: "DEMO-1",
      project_key: "DEMO",
      outcome: "succeeded",
      action_type: "deploy",
      target: "checkout",
      environment: "staging",
      version: "2.3",
      fix_versions: ["2.3"],
      g_co2e: 0.38,
      saved_g_co2e: 0.25,
      cpu_sec: 24,
      body: canonicalize(r),
    });
    expect(await ledger.getReceipt("site-1", r.receiptId)).toEqual(r);
    expect(await ledger.getReceipt("site-2", r.receiptId)).toBeNull();
  });

  it("keeps samples out of the chain", async () => {
    const sample = await ledger.saveReceipt(draft({ sample: true }), at(-60));
    const real = await ledger.saveReceipt(draft(), NOW);
    expect(real).toMatchObject({ chainIndex: 0, prevHash: null });
    const { rows } = await db.query<{ chain_index: number | null }>(
      "SELECT chain_index FROM ledger.receipts WHERE receipt_id = $1",
      [sample.receiptId],
    );
    expect(rows[0]?.chain_index).toBeNull();
    expect(await ledger.verifyChain("site-1")).toMatchObject({ ok: true, count: 1 });
    expect((await ledger.rollup("site-1", "DEMO", null)).totals.requests).toBe(1);
  });

  it("refuses UPDATE and DELETE, whoever asks", async () => {
    await ledger.saveReceipt(draft(), NOW);
    await expect(db.query("UPDATE ledger.receipts SET outcome = 'failed'")).rejects.toThrow(
      /append-only \(UPDATE refused\)/,
    );
    await expect(
      db.query("DELETE FROM ledger.receipts WHERE site_id = $1", ["site-1"]),
    ).rejects.toThrow(/append-only \(DELETE refused\)/);
    // Another site's uninstall doesn't open this site's rows.
    await expect(
      db.tx(async (q) => {
        await q.query("SELECT set_config('nexus.ledger_delete_site', 'site-2', true)");
        await q.query("DELETE FROM ledger.receipts WHERE site_id = 'site-1'");
      }),
    ).rejects.toThrow(/append-only/);
    expect(await count("site-1")).toBe(1);
  });

  it("deletes one site's receipts on uninstall, inside that transaction only", async () => {
    await ledger.saveReceipt(draft({ siteId: "site-a" }), NOW);
    await ledger.saveReceipt(draft({ siteId: "site-a" }), at(1));
    await ledger.saveReceipt(draft({ siteId: "site-b" }), NOW);
    await ledger.deleteSite("site-a");
    expect(await count("site-a")).toBe(0);
    expect(await count("site-b")).toBe(1);
    await expect(
      db.query("DELETE FROM ledger.receipts WHERE site_id = $1", ["site-b"]),
    ).rejects.toThrow(/append-only/);
    expect((await ledger.saveReceipt(draft({ siteId: "site-a" }), at(2))).chainIndex).toBe(0);
  });

  it("finds a receipt changed or removed behind the trigger's back", async () => {
    const saved: Receipt[] = [];
    for (let i = 0; i < 3; i++) saved.push(await ledger.saveReceipt(draft(), at(i)));
    await withoutTrigger(
      `UPDATE ledger.receipts SET body = replace(body, '"outcome":"succeeded"', '"outcome":"failed"')
        WHERE site_id = 'site-1' AND chain_index = 1`,
    );
    expect(await ledger.verifyChain("site-1")).toMatchObject({
      ok: false,
      firstBadIndex: 1,
      detail: `Receipt 1 (${saved[1]?.auditId}) was changed after it was saved.`,
    });
    await withoutTrigger(
      "DELETE FROM ledger.receipts WHERE site_id = 'site-1' AND chain_index = 1",
    );
    expect(await ledger.verifyChain("site-1")).toMatchObject({
      ok: false,
      firstBadIndex: 1,
      detail: "Receipt 1 is missing from the chain.",
    });
  });

  it("answers queries like the memory ledger", async () => {
    const memory = createLedger({ db: null, signingSeed: TEST_SEED, keyId: KEY_ID });
    const shape = (s: {
      service: string | null;
      environment: string | null;
      version: string | null;
      outcome: string;
    }) => [s.service, s.environment, s.version, s.outcome].join(" ");
    const fill = async (l: NexusLedger) => {
      const steps: [Parameters<NexusLedger["saveReceipt"]>[0], number, string[]][] = [
        [draft(), 0, ["2.3"]],
        [
          draft(
            { issueKey: "DEMO-2", outcome: "failed" },
            {
              type: "deploy",
              service: "checkout",
              version: "2.3",
              environment: "production",
              strategy: "canary",
            },
          ),
          10,
          ["2.3"],
        ],
        [
          draft(
            { issueKey: "DEMO-3" },
            { type: "run_suite", suite: "regression", version: "2.3", environment: "staging" },
          ),
          20,
          ["2.3"],
        ],
        [
          draft(
            { issueKey: "DEMO-6" },
            { type: "rollback", service: "checkout", environment: "production", toVersion: "2.2" },
          ),
          30,
          ["2.2"],
        ],
        [
          draft(
            { issueKey: "OPS-1", projectKey: "OPS", outcome: "rejected" },
            {
              type: "deploy",
              service: "payments",
              version: "1.4",
              environment: "staging",
              strategy: "canary",
            },
          ),
          40,
          [],
        ],
      ];
      for (const [d, minutes, fixVersions] of steps) {
        await l.saveReceipt(
          { ...d, taskId: `${d.taskId}${l.engine === "memory" ? "M" : "P"}` },
          at(minutes),
          {
            fixVersions,
            savedGCO2e: 0.1,
          },
        );
      }
    };
    await fill(ledger);
    await fill(memory);
    for (const filter of [
      {},
      { service: "checkout" },
      { environment: "production" },
      { outcome: "succeeded" },
      { projectKey: "OPS" },
      { from: at(10).toISOString(), to: at(30).toISOString() },
    ]) {
      const pg = await ledger.listDeployments("site-1", filter, { limit: 50, cursor: null });
      const mem = await memory.listDeployments("site-1", filter, { limit: 50, cursor: null });
      expect(pg.items.map(shape)).toEqual(mem.items.map(shape));
    }
    const pages: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<NexusLedger["listDeployments"]>> =
        await ledger.listDeployments("site-1", {}, { limit: 2, cursor });
      pages.push(...page.items.map(shape));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages).toEqual(
      (await memory.listDeployments("site-1", {}, { limit: 50, cursor: null })).items.map(shape),
    );

    const f1 = await ledger.feed("site-1", { limit: 3, cursor: null });
    const f2 = await ledger.feed("site-1", { limit: 3, cursor: f1.nextCursor });
    expect([...f1.items, ...f2.items].map((r) => r.issueKey)).toEqual([
      "DEMO-1",
      "DEMO-2",
      "DEMO-3",
      "DEMO-6",
      "OPS-1",
    ]);
    expect(f2.nextCursor).toBeNull();
    await expect(ledger.feed("site-1", { limit: 3, cursor: "nope" })).rejects.toMatchObject({
      code: "INVALID",
    });

    for (const [project, fixVersion] of [
      ["DEMO", null],
      ["DEMO", "2.3"],
      ["DEMO", "2.2"],
      ["OPS", null],
    ] as const) {
      const pg = await ledger.rollup("site-1", project, fixVersion);
      const mem = await memory.rollup("site-1", project, fixVersion);
      expect(pg.totals).toEqual(mem.totals);
      expect(pg.services.map((s) => [s.service, s.environment, s.version, s.outcome])).toEqual(
        mem.services.map((s) => [s.service, s.environment, s.version, s.outcome]),
      );
    }
    for (const [service, env] of [
      ["checkout", "staging"],
      ["checkout", "production"],
      ["regression", "staging"],
    ] as const) {
      const pg = await ledger.history("site-1", service, env, at(60));
      const mem = await memory.history("site-1", service, env, at(60));
      expect({ ...pg, recentFailures: pg.recentFailures.length }).toEqual({
        ...mem,
        recentFailures: mem.recentFailures.length,
      });
    }
    expect((await ledger.receiptsForIssue("site-1", "DEMO-6")).map(shape)).toEqual([
      "checkout production 2.2 succeeded",
    ]);
  });
});
