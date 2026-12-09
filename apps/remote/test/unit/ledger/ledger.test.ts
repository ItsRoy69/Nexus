// C10 ledger, in memory: the sealing, chain checks and queries the Postgres ledger shares
// (test/integration/ledger covers the SQL, the advisory lock and the append-only trigger).
import {
  type Action,
  canonicalize,
  check,
  Receipt,
  ReceiptSummary,
  Rollup,
} from "@nexus/contracts";
import { receiptHash, verifyCanonical } from "@nexus/contracts/crypto";
import { describe, expect, it } from "vitest";
import { createLedger, type NexusLedger, verifyRows } from "../../../src/ledger/index.js";
import {
  type ChainRow,
  encodeCursor,
  type Signer,
  signerFrom,
} from "../../../src/ledger/receipts.js";
import { draft, KEY_ID, TEST_SEED } from "./_drafts.js";

const NOW = new Date("2026-12-08T14:00:00Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const memory = (seed: string | null = TEST_SEED, keyId = KEY_ID) =>
  createLedger({ db: null, signingSeed: seed, keyId });
const signer = signerFrom(TEST_SEED, KEY_ID) as Signer;
const OTHER_SEED = Buffer.alloc(32, 9).toString("base64url");
const hashOf = (r: object) => receiptHash(r as Record<string, unknown>);
const rowsOf = (receipts: Receipt[]): ChainRow[] =>
  receipts.map((r) => ({ chainIndex: r.chainIndex, hash: r.hash, body: canonicalize(r) }));
const ids = (xs: { receiptId: string }[]) => xs.map((x) => x.receiptId);
const actual = (cpuSec: number, gCO2e: number | null) => ({
  cpuSec,
  wallSec: 60,
  energy_kWh: 0.001,
  gCO2e,
});
const deploy = (service: string, version: string, environment: string): Action => ({
  type: "deploy",
  service,
  version,
  environment,
  strategy: "canary",
});

async function chainOf3(ledger: NexusLedger): Promise<[Receipt, Receipt, Receipt]> {
  const a = await ledger.saveReceipt(draft(), at(0));
  const b = await ledger.saveReceipt(draft(), at(1));
  const c = await ledger.saveReceipt(draft(), at(2));
  return [a, b, c];
}

describe("sealing receipts", () => {
  it("adds IDs, the chain link, an RFC 8785 hash and an Ed25519 signature over the hash", async () => {
    const ledger = memory();
    expect(ledger.engine).toBe("memory");
    const r = await ledger.saveReceipt(draft(), NOW);
    expect(check(Receipt, r)).toBe(true);
    expect(r.receiptId).toMatch(/^rcp_[0-9A-Z]{26}$/);
    expect(r.auditId).toMatch(/^NX-[0-9A-Z]{4}-[0-9A-Z]{2}$/);
    expect(r).toMatchObject({
      chainIndex: 0,
      prevHash: null,
      createdAt: "2026-12-08T14:00:00.000Z",
    });
    expect(hashOf(r)).toBe(r.hash);
    expect(r.signature).toMatchObject({ alg: "Ed25519", keyId: KEY_ID });
    const { signature, ...signed } = r;
    const sig = signature?.sig ?? "";
    expect(verifyCanonical(signed, sig, signer.publicKey)).toBe(true);
    // The signature covers the hash, so a swapped hash fails too.
    expect(verifyCanonical({ ...signed, hash: "0".repeat(64) }, sig, signer.publicKey)).toBe(false);

    const next = await ledger.saveReceipt(draft(), at(1));
    expect(next).toMatchObject({ chainIndex: 1, prevHash: r.hash });
    expect(next.auditId).not.toBe(r.auditId);
  });

  it("leaves receipts unsigned when no signing key is set", async () => {
    const ledger = memory(null);
    const r = await ledger.saveReceipt(draft(), NOW);
    expect(r.signature).toBeNull();
    expect(await ledger.verifyChain("site-1")).toMatchObject({ ok: true, count: 1 });
  });

  it("returns the saved receipt when a task's receipt is saved again", async () => {
    const ledger = memory();
    const d = draft();
    const first = await ledger.saveReceipt(d, NOW);
    const again = await ledger.saveReceipt({ ...d, outcome: "failed" }, at(5));
    expect(again).toEqual(first);
    expect(await ledger.receiptsForTask("site-1", d.taskId)).toEqual([first]);
    expect((await ledger.verifyChain("site-1")).count).toBe(1);
  });

  it("keeps one chain when receipts are saved at the same moment (E8.1)", async () => {
    const ledger = memory();
    const saved = await Promise.all(
      Array.from({ length: 20 }, () => ledger.saveReceipt(draft(), NOW)),
    );
    expect(saved.map((r) => r.chainIndex).sort((x, y) => x - y)).toEqual(
      Array.from({ length: 20 }, (_, i) => i),
    );
    expect(new Set(saved.map((r) => r.auditId)).size).toBe(20);
    expect(await ledger.verifyChain("site-1")).toMatchObject({ ok: true, count: 20 });
  });

  it("hands out copies: changing a returned receipt changes nothing stored", async () => {
    const ledger = memory();
    const r = await ledger.saveReceipt(draft(), NOW);
    r.outcome = "failed";
    r.approvals.length = 0;
    expect(await ledger.getReceipt("site-1", r.receiptId)).toMatchObject({
      outcome: "succeeded",
      approvals: [{ decision: "approved" }],
    });
    expect((await ledger.verifyChain("site-1")).ok).toBe(true);
  });

  it("strips NUL characters before hashing (Postgres text can't hold them)", async () => {
    const nul = String.fromCharCode(0);
    const r = await memory().saveReceipt(draft({ reason: `Deployed${nul} checkout${nul}` }), NOW);
    expect(r.reason).toBe("Deployed checkout");
    expect(hashOf(r)).toBe(r.hash);
  });

  it("refuses drafts that aren't receipts or aren't plain JSON, and saves nothing", async () => {
    const ledger = memory();
    await expect(
      ledger.saveReceipt(draft({ outcome: "exploded" as Receipt["outcome"] }), NOW),
    ).rejects.toMatchObject({ code: "INVALID", retryable: false });
    await expect(
      ledger.saveReceipt(draft({ actuals: actual(Number.NaN, null) }), NOW),
    ).rejects.toMatchObject({
      code: "INVALID",
      message: "The receipt can't be saved: it isn't plain JSON.",
    });
    expect((await ledger.verifyChain("site-1")).count).toBe(0);
  });

  it("keeps sample history out of the chain and the totals, but in service history", async () => {
    const ledger = memory();
    const sample = await ledger.saveReceipt(
      draft({ sample: true, actuals: actual(30, 5) }),
      day(-3),
    );
    expect(sample).toMatchObject({ sample: true, chainIndex: 0, prevHash: null });
    const real = await ledger.saveReceipt(draft({ actuals: actual(10, 1) }), NOW);
    expect(real).toMatchObject({ chainIndex: 0, prevHash: null });
    expect(await ledger.verifyChain("site-1")).toMatchObject({ ok: true, count: 1 });
    const roll = await ledger.rollup("site-1", "DEMO", null);
    expect(roll.totals).toMatchObject({ requests: 1, succeeded: 1, gCO2e: 1 });
    const h = await ledger.history("site-1", "checkout", "staging", NOW);
    expect(h.medianCpuSeconds).toBe(20);
    const feed = await ledger.feed("site-1", { limit: 10, cursor: null });
    expect(feed.items.map((r) => r.sample)).toEqual([true, false]);
  });

  it("keeps each site's chain and receipts apart", async () => {
    const ledger = memory();
    const a = await ledger.saveReceipt(draft({ siteId: "site-a" }), NOW);
    const b = await ledger.saveReceipt(draft({ siteId: "site-b" }), NOW);
    expect([a.chainIndex, b.chainIndex]).toEqual([0, 0]);
    expect(await ledger.getReceipt("site-b", a.receiptId)).toBeNull();
    expect(await ledger.getReceipt("site-a", a.receiptId)).toEqual(a);
    expect(await ledger.receiptsForTask("site-b", a.taskId)).toEqual([]);
    expect(ids(await ledger.receiptsForIssue("site-b", "DEMO-1"))).toEqual([b.receiptId]);
    const listed = await ledger.listDeployments("site-a", {}, { limit: 50, cursor: null });
    expect(ids(listed.items)).toEqual([a.receiptId]);
    // The same task ID on another site is another task.
    const c = await ledger.saveReceipt(draft({ siteId: "site-b", taskId: a.taskId }), at(1));
    expect(c).toMatchObject({ siteId: "site-b", chainIndex: 1, prevHash: b.hash });
  });

  it("deletes one site's receipts and nothing else; a reinstall starts a new chain", async () => {
    const ledger = memory();
    await ledger.saveReceipt(draft({ siteId: "site-a" }), NOW);
    const b = await ledger.saveReceipt(draft({ siteId: "site-b" }), NOW);
    await ledger.deleteSite("site-a");
    expect(await ledger.verifyChain("site-a")).toMatchObject({ ok: true, count: 0 });
    expect((await ledger.feed("site-a", { limit: 10, cursor: null })).items).toEqual([]);
    expect(await ledger.getReceipt("site-b", b.receiptId)).toEqual(b);
    expect((await ledger.saveReceipt(draft({ siteId: "site-a" }), at(1))).chainIndex).toBe(0);
  });
});

describe("verifying a chain", () => {
  it("checks every hash, link and signature", async () => {
    const ledger = memory();
    await chainOf3(ledger);
    expect(await ledger.verifyChain("site-1")).toMatchObject({
      siteId: "site-1",
      ok: true,
      count: 3,
      firstBadIndex: null,
      detail: "All 3 receipts check out.",
    });
    expect(await memory().verifyChain("site-1")).toMatchObject({
      ok: true,
      count: 0,
      detail: "No receipts yet.",
    });
  });

  it("finds a receipt changed after it was saved", async () => {
    const [a, b, c] = await chainOf3(memory());
    const rows = rowsOf([a, b, c]);
    rows[1] = { chainIndex: 1, hash: b.hash, body: canonicalize({ ...b, outcome: "failed" }) };
    expect(verifyRows("site-1", rows, signer, NOW)).toMatchObject({
      ok: false,
      count: 3,
      firstBadIndex: 1,
      detail: `Receipt 1 (${b.auditId}) was changed after it was saved.`,
      verifiedAt: NOW.toISOString(),
    });
    // The stored hash column must match too.
    const swapped = rowsOf([a, b, c]);
    swapped[0] = { chainIndex: 0, hash: "f".repeat(64), body: canonicalize(a) };
    expect(verifyRows("site-1", swapped, signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 0,
    });
  });

  it("finds a change whose hash was recomputed: by its signature, or without a key by the next link", async () => {
    const [a, b, c] = await chainOf3(memory());
    const forged = { ...b, reason: "Nothing happened here." };
    const hash = hashOf(forged);
    const rows = rowsOf([a, b, c]);
    rows[1] = { chainIndex: 1, hash, body: canonicalize({ ...forged, hash }) };
    expect(verifyRows("site-1", rows, signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 1,
      detail: `Receipt 1 (${b.auditId})'s signature doesn't match it.`,
    });
    expect(verifyRows("site-1", rows, null, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 2,
      detail: `Receipt 2 (${c.auditId}) doesn't follow the receipt before it.`,
    });
  });

  it("finds missing, forked, unreadable and foreign receipts", async () => {
    const [a, b, c] = await chainOf3(memory());
    expect(verifyRows("site-1", rowsOf([a, c]), signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 1,
      detail: "Receipt 1 is missing from the chain.",
    });
    const fork = { ...b, receiptId: "rcp_01KEQ00000000000000000FORK" };
    expect(verifyRows("site-1", rowsOf([a, b, fork, c]), signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 1,
      detail: "Two receipts claim position 1: the chain forked.",
    });
    const unreadable = rowsOf([a, b, c]);
    unreadable[2] = { chainIndex: 2, hash: c.hash, body: "{" };
    expect(verifyRows("site-1", unreadable, signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 2,
      detail: "Receipt 2 can't be read any more.",
    });
    expect(verifyRows("site-2", rowsOf([a, b, c]), signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 0,
      detail: `Receipt 0 (${a.auditId}) isn't a valid receipt for this chain any more.`,
    });
  });

  it("needs every receipt signed with the key this NEXUS holds", async () => {
    const unsigned = await chainOf3(memory(null));
    expect(verifyRows("site-1", rowsOf(unsigned), signer, NOW)).toMatchObject({
      ok: false,
      firstBadIndex: 0,
      detail: `Receipt 0 (${unsigned[0].auditId}) isn't signed.`,
    });
    const otherKeyId = await chainOf3(memory(OTHER_SEED, "old-key"));
    expect(verifyRows("site-1", rowsOf(otherKeyId), signer, NOW)).toMatchObject({
      ok: false,
      detail: `Receipt 0 (${otherKeyId[0].auditId}) is signed with a key this NEXUS doesn't hold.`,
    });
    const sameIdOtherKey = await chainOf3(memory(OTHER_SEED));
    expect(verifyRows("site-1", rowsOf(sameIdOtherKey), signer, NOW)).toMatchObject({
      ok: false,
      detail: `Receipt 0 (${sameIdOtherKey[0].auditId})'s signature doesn't match it.`,
    });
  });
});

/** Five receipts across two projects, ten minutes apart. */
async function fiveReceipts(ledger: NexusLedger) {
  const r0 = await ledger.saveReceipt(
    draft({ actuals: actual(24, 0.38) }, deploy("checkout", "2.3", "staging")),
    at(0),
    { fixVersions: ["2.3"], savedGCO2e: 0.2 },
  );
  const r1 = await ledger.saveReceipt(
    draft(
      { issueKey: "DEMO-2", issueId: "10002", outcome: "failed", actuals: actual(12, 0.5) },
      deploy("checkout", "2.3", "production"),
    ),
    at(10),
    { fixVersions: ["2.3"], savedGCO2e: 0.5 },
  );
  const r2 = await ledger.saveReceipt(
    draft(
      { issueKey: "DEMO-3", issueId: "10003", actuals: actual(60, 0.1) },
      { type: "run_suite", suite: "regression", version: "2.3", environment: "staging" },
    ),
    at(20),
    { fixVersions: ["2.3"] },
  );
  const r3 = await ledger.saveReceipt(
    draft(
      {
        issueKey: "DEMO-6",
        issueId: "10006",
        actuals: actual(8, 0.2),
        approvals: [
          {
            by: "acct-demo-requester",
            decision: "approved",
            via: "card",
            at: "2026-12-08T14:25:00Z",
            note: null,
          },
          {
            by: "acct-demo-approver",
            decision: "approved",
            via: "panel",
            at: "2026-12-08T14:28:00Z",
            note: "Rollback is fine.",
          },
        ],
      },
      { type: "rollback", service: "checkout", environment: "production", toVersion: "2.2" },
    ),
    at(30),
    { fixVersions: ["2.2"] },
  );
  const r4 = await ledger.saveReceipt(
    draft(
      {
        issueKey: "OPS-1",
        issueId: "20001",
        projectKey: "OPS",
        outcome: "rejected",
        run: null,
        actuals: null,
        approvals: [
          {
            by: "acct-demo-approver",
            decision: "rejected",
            via: "panel",
            at: "2026-12-08T14:39:00Z",
            note: null,
          },
        ],
      },
      deploy("payments", "1.4", "staging"),
    ),
    at(40),
  );
  return [r0, r1, r2, r3, r4] as const;
}

describe("reading receipts", () => {
  it("summarises receipts for the panel, newest first", async () => {
    const ledger = memory();
    const [r0, , , r3, r4] = await fiveReceipts(ledger);
    const [demo6] = await ledger.receiptsForIssue("site-1", "DEMO-6");
    expect(demo6).toEqual({
      receiptId: r3.receiptId,
      auditId: r3.auditId,
      taskId: r3.taskId,
      issueKey: "DEMO-6",
      projectKey: "DEMO",
      action: "rollback",
      service: "checkout",
      environment: "production",
      version: "2.2",
      outcome: "succeeded",
      approvedBy: "acct-demo-approver",
      region: "eu-1",
      gCO2e: 0.2,
      createdAt: at(30).toISOString(),
      sample: false,
    });
    const [ops] = await ledger.receiptsForIssue("site-1", "OPS-1");
    // Rejected: nobody approved, and with no run the estimate stands in for grams.
    expect(ops).toMatchObject({ receiptId: r4.receiptId, approvedBy: null, gCO2e: 0.456 });
    const all = await ledger.listDeployments("site-1", {}, { limit: 50, cursor: null });
    expect(all.items.every((s) => check(ReceiptSummary, s))).toBe(true);
    expect(all.items.at(-1)?.receiptId).toBe(r0.receiptId);
    expect(all.nextCursor).toBeNull();
  });

  it("filters deployments by project, target, environment, outcome and time", async () => {
    const ledger = memory();
    const [r0, r1, r2, r3, r4] = await fiveReceipts(ledger);
    const list = async (filter: Parameters<NexusLedger["listDeployments"]>[1]) =>
      ids((await ledger.listDeployments("site-1", filter, { limit: 50, cursor: null })).items);
    expect(await list({})).toEqual(ids([r4, r3, r2, r1, r0]));
    expect(await list({ service: "checkout" })).toEqual(ids([r3, r1, r0]));
    expect(await list({ service: "regression" })).toEqual(ids([r2]));
    expect(await list({ environment: "production" })).toEqual(ids([r3, r1]));
    expect(await list({ outcome: "succeeded" })).toEqual(ids([r3, r2, r0]));
    expect(await list({ projectKey: "OPS" })).toEqual(ids([r4]));
    expect(await list({ from: at(10).toISOString(), to: at(30).toISOString() })).toEqual(
      ids([r3, r2, r1]),
    );
    expect(await list({ to: "2026-12-08" })).toHaveLength(5);
    expect(await list({ from: "2026-12-09" })).toEqual([]);
    await expect(list({ from: "last week" })).rejects.toMatchObject({ code: "INVALID" });
  });

  it("pages deployments with a cursor, and refuses a cursor it didn't make", async () => {
    const ledger = memory();
    const [r0, r1, r2, r3, r4] = await fiveReceipts(ledger);
    const p1 = await ledger.listDeployments("site-1", {}, { limit: 2, cursor: null });
    expect(ids(p1.items)).toEqual(ids([r4, r3]));
    const p2 = await ledger.listDeployments("site-1", {}, { limit: 2, cursor: p1.nextCursor });
    expect(ids(p2.items)).toEqual(ids([r2, r1]));
    const p3 = await ledger.listDeployments("site-1", {}, { limit: 2, cursor: p2.nextCursor });
    expect(ids(p3.items)).toEqual(ids([r0]));
    expect(p3.nextCursor).toBeNull();
    for (const cursor of ["nope", encodeCursor([3]), encodeCursor(["yesterday", r0.receiptId])]) {
      await expect(
        ledger.listDeployments("site-1", {}, { limit: 2, cursor }),
      ).rejects.toMatchObject({ code: "INVALID", message: "The cursor is not valid." });
    }
  });

  it("pages through receipts saved in the same millisecond without losing or repeating one", async () => {
    const ledger = memory();
    for (let i = 0; i < 5; i++) await ledger.saveReceipt(draft(), NOW);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<NexusLedger["listDeployments"]>> =
        await ledger.listDeployments("site-1", {}, { limit: 2, cursor });
      seen.push(...ids(page.items));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(new Set(seen).size).toBe(5);
    const whole = await ledger.listDeployments("site-1", {}, { limit: 50, cursor: null });
    expect(seen).toEqual(ids(whole.items));
  });

  it("feeds receipts oldest first in append order, with a cursor", async () => {
    const ledger = memory();
    const [r0, r1, r2, r3, r4] = await fiveReceipts(ledger);
    const f1 = await ledger.feed("site-1", { limit: 2, cursor: null });
    expect(ids(f1.items)).toEqual(ids([r0, r1]));
    expect(f1.items[0]).toEqual(r0);
    const f2 = await ledger.feed("site-1", { limit: 2, cursor: f1.nextCursor });
    expect(ids(f2.items)).toEqual(ids([r2, r3]));
    const f3 = await ledger.feed("site-1", { limit: 2, cursor: f2.nextCursor });
    expect(ids(f3.items)).toEqual(ids([r4]));
    expect(f3.nextCursor).toBeNull();
    expect((await ledger.feed("site-1", { limit: 0, cursor: null })).items).toHaveLength(1);
    await expect(ledger.feed("site-1", { limit: 2, cursor: "nope" })).rejects.toMatchObject({
      code: "INVALID",
    });
  });

  it("rolls up a project or one release, without samples, latest version per service", async () => {
    const ledger = memory();
    await fiveReceipts(ledger);
    await ledger.saveReceipt(draft({ sample: true, actuals: actual(5, 9) }), at(50), {
      fixVersions: ["2.3"],
      savedGCO2e: 3,
    });
    const demo = await ledger.rollup("site-1", "DEMO", null);
    expect(check(Rollup, demo)).toBe(true);
    expect(demo).toEqual({
      projectKey: "DEMO",
      fixVersion: null,
      totals: {
        requests: 4,
        succeeded: 3,
        failed: 1,
        rolledBack: 0,
        rejected: 0,
        canceled: 0,
        gCO2e: 1.18,
        savedGCO2e: 0.2,
      },
      services: [
        {
          service: "checkout",
          environment: "production",
          version: "2.2",
          outcome: "succeeded",
          at: at(30).toISOString(),
        },
        {
          service: "checkout",
          environment: "staging",
          version: "2.3",
          outcome: "succeeded",
          at: at(0).toISOString(),
        },
        {
          service: "regression",
          environment: "staging",
          version: "2.3",
          outcome: "succeeded",
          at: at(20).toISOString(),
        },
      ],
    });
    const release = await ledger.rollup("site-1", "DEMO", "2.3");
    expect(release.totals).toMatchObject({ requests: 3, succeeded: 2, failed: 1, savedGCO2e: 0.2 });
    expect(release.totals.gCO2e).toBe(0.98);
    expect(release.services.map((s) => [s.service, s.environment, s.version])).toEqual([
      ["checkout", "production", "2.3"],
      ["checkout", "staging", "2.3"],
      ["regression", "staging", "2.3"],
    ]);
    const ops = await ledger.rollup("site-1", "OPS", null);
    expect(ops.totals).toMatchObject({ requests: 1, rejected: 1, gCO2e: 0 });
    expect(await ledger.rollup("site-1", "NOPE", null)).toMatchObject({
      totals: { requests: 0 },
      services: [],
    });
  });
});

describe("service history", () => {
  const run = (version: string, outcome: Receipt["outcome"], cpuSec: number) =>
    draft({ outcome, actuals: actual(cpuSec, 0.1) }, deploy("checkout", version, "staging"));

  it("gives the last good version, failures in the last 7 days and the median CPU of 5 runs (E6.9)", async () => {
    const ledger = memory();
    await ledger.saveReceipt(run("2.1", "succeeded", 1000), day(-20));
    await ledger.saveReceipt(run("2.2", "succeeded", 10), day(-10));
    await ledger.saveReceipt(run("2.2", "succeeded", 50), day(-9));
    await ledger.saveReceipt(run("2.3", "failed", 5), day(-8));
    await ledger.saveReceipt(run("2.3", "succeeded", 20), day(-6));
    const rolled = await ledger.saveReceipt(run("2.3", "rolled_back", 7), day(-2));
    await ledger.saveReceipt(run("2.3", "succeeded", 40), day(-1.5));
    const failed = await ledger.saveReceipt(run("2.4", "failed", 9), day(-1));
    await ledger.saveReceipt(run("2.3", "succeeded", 30), day(-0.5));
    // Other environments and services don't count.
    await ledger.saveReceipt(
      draft({ actuals: actual(500, 1) }, deploy("checkout", "2.4", "production")),
      day(-0.25),
    );
    await ledger.saveReceipt(
      draft({ actuals: actual(500, 1) }, deploy("payments", "1.4", "staging")),
      day(-0.25),
    );
    expect(await ledger.history("site-1", "checkout", "staging", NOW)).toEqual({
      service: "checkout",
      environment: "staging",
      lastGoodVersion: "2.3",
      recentFailures: [
        { receiptId: failed.receiptId, outcome: "failed", at: day(-1).toISOString() },
        { receiptId: rolled.receiptId, outcome: "rolled_back", at: day(-2).toISOString() },
      ],
      medianCpuSeconds: 30,
    });
  });

  it("takes a successful rollback's target version as the last good one", async () => {
    const ledger = memory();
    await ledger.saveReceipt(run("2.2", "succeeded", 10), day(-3));
    await ledger.saveReceipt(run("2.3", "rolled_back", 10), day(-2));
    // A rollback without a version says nothing about which version is good.
    await ledger.saveReceipt(
      draft({}, { type: "rollback", service: "checkout", environment: "staging" }),
      day(-1.5),
    );
    expect((await ledger.history("site-1", "checkout", "staging", NOW)).lastGoodVersion).toBe(
      "2.2",
    );
    await ledger.saveReceipt(
      draft(
        {},
        { type: "rollback", service: "checkout", environment: "staging", toVersion: "2.1" },
      ),
      day(-1),
    );
    expect((await ledger.history("site-1", "checkout", "staging", NOW)).lastGoodVersion).toBe(
      "2.1",
    );
  });

  it("averages the middle pair for an even count, and knows nothing without history", async () => {
    const ledger = memory();
    for (const [i, cpu] of [10, 20, 30, 40].entries()) {
      await ledger.saveReceipt(run("2.3", "succeeded", cpu), day(-1 - i));
    }
    expect((await ledger.history("site-1", "checkout", "staging", NOW)).medianCpuSeconds).toBe(25);
    expect(await ledger.history("site-1", "payments", "staging", NOW)).toEqual({
      service: "payments",
      environment: "staging",
      lastGoodVersion: null,
      recentFailures: [],
      medianCpuSeconds: null,
    });
  });
});
