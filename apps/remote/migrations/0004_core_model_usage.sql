-- Planner model budgets (C5, E10.4): a monthly cap on model calls for the whole service (site_id
-- '*') and a daily cap per site. Periods are UTC: '2026-12' for a month, '2026-12-08' for a day.
-- Reservations are conditional upserts in one transaction (src/planner/usage.ts), so planners
-- running in parallel never pass a cap. Holds counts only, no ticket text. Owner: nexus_cloud.

CREATE TABLE core.model_usage (
  scope      text NOT NULL CHECK (scope IN ('month', 'site_day')),
  period     text NOT NULL CHECK (period ~ '^[0-9]{4}-[0-9]{2}(-[0-9]{2})?$'),
  site_id    text NOT NULL,
  calls      integer NOT NULL CHECK (calls >= 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (scope, period, site_id),
  CHECK ((scope = 'month') = (site_id = '*'))
);
CREATE INDEX model_usage_site ON core.model_usage (site_id);
