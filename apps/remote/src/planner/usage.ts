// C5 model budgets (E10.4): a monthly cap on model calls for the whole service, and a daily cap per
// site so one site can't use it all. Each model call reserves one unit first; past a cap the task
// ends with "Demo quota reached". Periods are UTC days and months. In Postgres the reservation is
// one transaction of conditional upserts, so planners running in parallel never pass a cap.
import { NexusError } from "@nexus/contracts";
import type { Db, Queryable } from "../db/types.js";

export interface BudgetAlert {
  scope: "month" | "site_day";
  /** null for the service-wide monthly budget. */
  siteId: string | null;
  period: string;
  used: number;
  cap: number;
}

export interface ModelBudget {
  /** Reserves one model call, or throws NexusError RATE_LIMITED "Demo quota reached…". */
  reserve(siteId: string, now: Date): Promise<void>;
}

export interface ModelBudgetOptions {
  db: Db | null;
  limits: { monthlyCalls: number; dailyCallsPerSite: number };
  /** Called once per period when use reaches 80% of a cap: page on-call. */
  onAlert?: (alert: BudgetAlert) => void;
}

export const ALERT_SHARE = 0.8;
const ALL_SITES = "*";

export function quotaReached(scope: BudgetAlert["scope"]): NexusError {
  return new NexusError(
    "RATE_LIMITED",
    scope === "month"
      ? "Demo quota reached: the model budget for this month is used up."
      : "Demo quota reached: this site has used today's planning budget. Try again tomorrow.",
    { retryable: false, details: { scope } },
  );
}

const periods = (now: Date) => {
  const iso = now.toISOString();
  return { month: iso.slice(0, 7), day: iso.slice(0, 10) };
};

export function createModelBudget(opts: ModelBudgetOptions): ModelBudget {
  const { monthlyCalls, dailyCallsPerSite } = opts.limits;
  const alertAt = (cap: number) => Math.max(1, Math.ceil(cap * ALERT_SHARE));
  const alert = (a: BudgetAlert) => {
    if (a.used === alertAt(a.cap)) {
      try {
        opts.onAlert?.(a);
      } catch {
        // An alert hook must never fail a plan.
      }
    }
  };

  if (!opts.db) {
    const used = new Map<string, number>();
    return {
      async reserve(siteId, now) {
        const p = periods(now);
        const monthKey = `month|${p.month}`;
        const dayKey = `day|${p.day}|${siteId}`;
        const month = used.get(monthKey) ?? 0;
        const day = used.get(dayKey) ?? 0;
        if (month >= monthlyCalls) throw quotaReached("month");
        if (day >= dailyCallsPerSite) throw quotaReached("site_day");
        used.set(monthKey, month + 1);
        used.set(dayKey, day + 1);
        alert({
          scope: "month",
          siteId: null,
          period: p.month,
          used: month + 1,
          cap: monthlyCalls,
        });
        alert({ scope: "site_day", siteId, period: p.day, used: day + 1, cap: dailyCallsPerSite });
      },
    };
  }

  const db = opts.db;
  return {
    async reserve(siteId, now) {
      if (monthlyCalls <= 0) throw quotaReached("month");
      if (dailyCallsPerSite <= 0) throw quotaReached("site_day");
      const p = periods(now);
      const counts = await db.tx(async (q) => {
        const month = await take(q, "month", p.month, ALL_SITES, monthlyCalls);
        if (month === null) throw quotaReached("month");
        const day = await take(q, "site_day", p.day, siteId, dailyCallsPerSite);
        if (day === null) throw quotaReached("site_day"); // rolls the monthly unit back too
        return { month, day };
      });
      alert({
        scope: "month",
        siteId: null,
        period: p.month,
        used: counts.month,
        cap: monthlyCalls,
      });
      alert({ scope: "site_day", siteId, period: p.day, used: counts.day, cap: dailyCallsPerSite });
    },
  };
}

/** Adds one call unless the row is at its cap; returns the new count, or null at the cap. */
async function take(
  q: Queryable,
  scope: BudgetAlert["scope"],
  period: string,
  siteId: string,
  cap: number,
): Promise<number | null> {
  const { rows } = await q.query<{ calls: number }>(
    `INSERT INTO core.model_usage AS u (scope, period, site_id, calls, updated_at)
     VALUES ($1, $2, $3, 1, now())
     ON CONFLICT (scope, period, site_id)
       DO UPDATE SET calls = u.calls + 1, updated_at = now()
       WHERE u.calls < $4
     RETURNING calls`,
    [scope, period, siteId, cap],
  );
  return rows[0]?.calls ?? null;
}

/** Uninstall clean-up for the lifecycle module: this site's daily counts. */
export async function deleteModelUsage(db: Db, siteId: string): Promise<void> {
  await db.query("DELETE FROM core.model_usage WHERE site_id = $1", [siteId]);
}
