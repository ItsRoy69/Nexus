-- NEXUS core schema (orchestrator, D4, D9, D16, D26): settings, tasks, contexts, plans, approvals,
-- runs, run steps, run events, status lines and the work queue. Every table is keyed by site and
-- every query filters by it. Owner: nexus_cloud. Append-only: change it with a new migration.

CREATE TABLE core.sites (
  site_id      text PRIMARY KEY,
  installed_at timestamptz NOT NULL,
  last_event   text NOT NULL CHECK (last_event IN ('installed', 'upgraded', 'uninstalling')),
  updated_at   timestamptz NOT NULL
);

CREATE TABLE core.settings (
  site_id    text PRIMARY KEY,
  version    integer NOT NULL CHECK (version >= 0),
  settings   jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by text NULL
);

CREATE TABLE core.tasks (
  task_id          text PRIMARY KEY,
  site_id          text NOT NULL,
  context_id       text NOT NULL,
  message_id       text NULL,
  issue_key        text NULL,
  issue_id         text NULL,
  state            text NOT NULL CHECK (state IN (
                     'received', 'reading', 'planning', 'clarifying', 'rejected', 'awaiting_card',
                     'awaiting_panel', 'approved', 'handed_off', 'scheduled', 'running',
                     'finalizing', 'done', 'canceled', 'failed', 'expired')),
  invocation       text NOT NULL,
  requester_id     text NOT NULL,
  requester_type   text NOT NULL,
  -- The Request contract object. Its text is untrusted ticket text: stored, never logged.
  request          jsonb NOT NULL,
  status_line      text NOT NULL,
  a2ui             boolean NOT NULL DEFAULT false,
  plan_id          text NULL,
  run_id           text NULL,
  planner_result   jsonb NULL,
  clarify          jsonb NULL,
  pending_terminal jsonb NULL,
  cancel_requested boolean NOT NULL DEFAULT false,
  cancel_reason    text NULL,
  outcome          text NULL,
  receipt_id       text NULL,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  finished_at      timestamptz NULL
);
-- A repeated A2A message returns the first task.
CREATE UNIQUE INDEX tasks_site_message ON core.tasks (site_id, message_id) WHERE message_id IS NOT NULL;
-- One active task per work item (E2.1).
CREATE UNIQUE INDEX tasks_one_active_per_issue ON core.tasks (site_id, issue_key)
  WHERE issue_key IS NOT NULL AND state NOT IN ('done', 'rejected', 'canceled', 'failed', 'expired');
CREATE INDEX tasks_site_issue ON core.tasks (site_id, issue_key, created_at DESC);
CREATE INDEX tasks_site_context ON core.tasks (site_id, context_id, created_at DESC);
CREATE INDEX tasks_site_created ON core.tasks (site_id, created_at DESC, task_id DESC);

CREATE TABLE core.task_contexts (
  task_id text PRIMARY KEY REFERENCES core.tasks (task_id) ON DELETE CASCADE,
  site_id text NOT NULL,
  context jsonb NOT NULL,
  read_at timestamptz NOT NULL
);

CREATE TABLE core.plans (
  plan_id    text PRIMARY KEY,
  site_id    text NOT NULL,
  task_id    text NOT NULL REFERENCES core.tasks (task_id) ON DELETE CASCADE,
  -- The Plan contract object; plan_hash binds approvals to it (D3).
  plan       jsonb NOT NULL,
  plan_hash  text NOT NULL CHECK (plan_hash ~ '^[a-f0-9]{64}$'),
  status     text NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected', 'expired', 'superseded', 'executed')),
  extras     jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX plans_site_task ON core.plans (site_id, task_id, created_at DESC);

CREATE TABLE core.approvals (
  approval_id text PRIMARY KEY,
  site_id     text NOT NULL,
  task_id     text NOT NULL REFERENCES core.tasks (task_id) ON DELETE CASCADE,
  plan_id     text NOT NULL REFERENCES core.plans (plan_id) ON DELETE CASCADE,
  plan_hash   text NOT NULL,
  decision    text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  by_account  text NOT NULL,
  via         text NOT NULL CHECK (via IN ('card', 'panel', 'auto', 'policy')),
  note        text NULL,
  at          timestamptz NOT NULL,
  -- The same person deciding twice returns the first decision (E1.7).
  UNIQUE (plan_id, by_account)
);
CREATE INDEX approvals_site_task ON core.approvals (site_id, task_id, at);

CREATE TABLE core.runs (
  run_id              text PRIMARY KEY,
  site_id             text NOT NULL,
  task_id             text NOT NULL REFERENCES core.tasks (task_id) ON DELETE CASCADE,
  plan_id             text NOT NULL REFERENCES core.plans (plan_id) ON DELETE CASCADE,
  fleet_status        text NOT NULL CHECK (fleet_status IN ('creating', 'queued', 'scheduled', 'ready', 'active', 'canceling', 'closed')),
  phase               text NOT NULL CHECK (phase IN ('forward', 'compensating', 'closing', 'closed')),
  compensation_reason text NULL CHECK (compensation_reason IN ('rollback', 'cancel')),
  failure_reason      text NULL,
  queue_position      integer NULL,
  not_before          timestamptz NULL,
  outcome             text NULL CHECK (outcome IN ('succeeded', 'failed', 'rolled_back', 'canceled')),
  outcome_certain     boolean NOT NULL DEFAULT true,
  close_reason        text NULL,
  warnings            jsonb NOT NULL DEFAULT '[]',
  offline_nodes       jsonb NOT NULL DEFAULT '[]',
  last_seq            integer NOT NULL DEFAULT 0,
  cpu_ms              bigint NOT NULL DEFAULT 0,
  started_at          timestamptz NULL,
  finished_at         timestamptz NULL,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL
);
CREATE INDEX runs_site_task ON core.runs (site_id, task_id);

CREATE TABLE core.run_steps (
  run_id            text NOT NULL REFERENCES core.runs (run_id) ON DELETE CASCADE,
  step_id           text NOT NULL,
  site_id           text NOT NULL,
  status            text NOT NULL,
  attempts          integer NOT NULL DEFAULT 0,
  uncertain_retries integer NOT NULL DEFAULT 0,
  applied           text NOT NULL DEFAULT 'no' CHECK (applied IN ('yes', 'no', 'unknown')),
  final             boolean NOT NULL DEFAULT false,
  warning           boolean NOT NULL DEFAULT false,
  retry_at          timestamptz NULL,
  dispatch_id       text NULL,
  execution_id      text NULL,
  error_code        text NULL,
  classification    text NULL,
  started_at        timestamptz NULL,
  finished_at       timestamptz NULL,
  PRIMARY KEY (run_id, step_id)
);

-- Fleet webhook events: stored first, then processed in seq order; repeats dropped (C8).
CREATE TABLE core.run_events (
  run_id       text NOT NULL,
  seq          integer NOT NULL CHECK (seq >= 1),
  site_id      text NOT NULL,
  type         text NOT NULL,
  event        jsonb NOT NULL,
  received_at  timestamptz NOT NULL,
  processed_at timestamptz NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE core.status_lines (
  id      bigserial PRIMARY KEY,
  site_id text NOT NULL,
  task_id text NOT NULL REFERENCES core.tasks (task_id) ON DELETE CASCADE,
  at      timestamptz NOT NULL,
  level   text NOT NULL CHECK (level IN ('info', 'success', 'warning', 'error')),
  text    text NOT NULL,
  step_id text NULL
);
CREATE INDEX status_lines_task ON core.status_lines (task_id, id);

-- D26: the work queue. Claimed with FOR UPDATE SKIP LOCKED, at most one claimed item per task, so
-- a task's work never runs twice at once. Timers (hand-off, expiry, retries) are rows with run_at.
CREATE TABLE core.work (
  work_id      bigserial PRIMARY KEY,
  site_id      text NOT NULL,
  task_id      text NULL,
  kind         text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}',
  run_at       timestamptz NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  locked_until timestamptz NULL,
  locked_by    text NULL,
  last_error   text NULL,
  dedupe_key   text NULL,
  dead_at      timestamptz NULL,
  created_at   timestamptz NOT NULL
);
CREATE UNIQUE INDEX work_dedupe ON core.work (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX work_due ON core.work (run_at, work_id) WHERE dead_at IS NULL;
CREATE INDEX work_task ON core.work (task_id) WHERE dead_at IS NULL;
