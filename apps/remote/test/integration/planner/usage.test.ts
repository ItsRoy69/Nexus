// C5 model budgets in Postgres (E10.4): reservations made in parallel never pass a cap, a site at
// its daily cap doesn't use the monthly budget, the 80% alert fires once, and uninstall removes a
// site's counts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type BudgetAlert,
  createModelBudget,
  deleteModelUsage,
} from "../../../src/planner/index.js";
import { openTestDb, type TestDb } from "../../helpers/db.js";

let db: TestDb;
beforeAll(async () => {
  db = await openTestDb({ files: ["0004_core_model_usage.sql"] });
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.truncateAll();
});

const NOW = new Date("2026-12-08T14:00:00Z");
const settle = (n: number, f: () => Promise<void>) =>
  Promise.allSettled(Array.from({ length: n }, f));
const count = async (scope: string, period: string, site: string) => {
  const { rows } = await db.query<{ calls: number }>(
    "SELECT calls FROM core.model_usage WHERE scope = $1 AND period = $2 AND site_id = $3",
    [scope, period, site],
  );
  return rows[0]?.calls ?? 0;
};

describe("model budget (Postgres)", () => {
  it("never passes the daily cap when one site's planners run in parallel", async () => {
    const budget = createModelBudget({ db, limits: { monthlyCalls: 1000, dailyCallsPerSite: 5 } });
    const results = await settle(20, () => budget.reserve("site-a", NOW));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused).toHaveLength(15);
    for (const r of refused) {
      expect(r.reason).toMatchObject({ code: "RATE_LIMITED", retryable: false });
      expect(String(r.reason.message)).toMatch(/^Demo quota reached/);
    }
    expect(await count("site_day", "2026-12-08", "site-a")).toBe(5);
    // A refused daily reservation rolls its monthly unit back.
    expect(await count("month", "2026-12", "*")).toBe(5);
  });

  it("never passes the monthly cap across sites", async () => {
    const budget = createModelBudget({ db, limits: { monthlyCalls: 7, dailyCallsPerSite: 100 } });
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) => budget.reserve(`site-${i % 3}`, NOW)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(7);
    expect(await count("month", "2026-12", "*")).toBe(7);
    const { rows } = await db.query<{ total: number }>(
      "SELECT sum(calls)::int AS total FROM core.model_usage WHERE scope = 'site_day'",
    );
    expect(rows[0]?.total).toBe(7);
  });

  it("starts again the next UTC day and month", async () => {
    const budget = createModelBudget({ db, limits: { monthlyCalls: 2, dailyCallsPerSite: 1 } });
    await budget.reserve("site-a", NOW);
    await expect(budget.reserve("site-a", NOW)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await budget.reserve("site-a", new Date("2026-12-09T00:00:00Z"));
    await expect(budget.reserve("site-b", new Date("2026-12-10T00:00:00Z"))).rejects.toMatchObject({
      code: "RATE_LIMITED",
      details: { scope: "month" },
    });
    await expect(
      budget.reserve("site-b", new Date("2027-01-01T00:00:00Z")),
    ).resolves.toBeUndefined();
  });

  it("alerts once per period at 80% of a cap", async () => {
    const alerts: BudgetAlert[] = [];
    const budget = createModelBudget({
      db,
      limits: { monthlyCalls: 10, dailyCallsPerSite: 5 },
      onAlert: (a) => alerts.push(a),
    });
    await settle(10, () => budget.reserve("site-a", NOW));
    expect(alerts).toEqual([
      { scope: "site_day", siteId: "site-a", period: "2026-12-08", used: 4, cap: 5 },
    ]);
    await settle(5, () => budget.reserve("site-b", NOW));
    // Parallel reservations may report in either order.
    expect(alerts.slice(1)).toHaveLength(2);
    expect(alerts.slice(1)).toEqual(
      expect.arrayContaining([
        { scope: "month", siteId: null, period: "2026-12", used: 8, cap: 10 },
        { scope: "site_day", siteId: "site-b", period: "2026-12-08", used: 4, cap: 5 },
      ]),
    );
  });

  it("deletes a site's daily counts on uninstall and keeps the monthly total", async () => {
    const budget = createModelBudget({ db, limits: { monthlyCalls: 100, dailyCallsPerSite: 10 } });
    await budget.reserve("site-a", NOW);
    await budget.reserve("site-b", NOW);
    await deleteModelUsage(db, "site-a");
    expect(await count("site_day", "2026-12-08", "site-a")).toBe(0);
    expect(await count("site_day", "2026-12-08", "site-b")).toBe(1);
    expect(await count("month", "2026-12", "*")).toBe(2);
  });

  it("rejects malformed rows at the table", async () => {
    await expect(
      db.query(
        "INSERT INTO core.model_usage (scope, period, site_id, calls, updated_at) VALUES ('month', '2026-12', 'site-a', 1, now())",
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "INSERT INTO core.model_usage (scope, period, site_id, calls, updated_at) VALUES ('site_day', 'Dec 8', 'site-a', 1, now())",
      ),
    ).rejects.toThrow();
  });
});
