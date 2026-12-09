-- Fleet schema (owner: fleet service, D9). Nodes, enrolment tokens, runs, steps, jobs and the
-- run-event outbox. Tokens are stored only as SHA-256 hashes; no private keys live here.

CREATE TABLE fleet.sites (
  site_id             text PRIMARY KEY,
  sandbox_attached_at timestamptz,
  baseline            jsonb NOT NULL DEFAULT '[]'::jsonb,
  services            jsonb NOT NULL DEFAULT '[]'::jsonb,
  deleting_since      timestamptz,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL
);

CREATE TABLE fleet.nodes (
  node_id           text PRIMARY KEY,
  name              text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('sandbox', 'enrolled')),
  site_id           text,
  region            text NOT NULL,
  grid_zone         text NOT NULL,
  environments      text[] NOT NULL,
  power_idle_w      double precision NOT NULL,
  power_max_w       double precision NOT NULL,
  cost_per_hour     double precision NOT NULL,
  capabilities      jsonb NOT NULL,
  agent_version     text NOT NULL,
  services          jsonb NOT NULL DEFAULT '[]'::jsonb,
  load1             double precision NOT NULL DEFAULT 0,
  running           integer NOT NULL DEFAULT 0,
  reported_status   text NOT NULL DEFAULT 'ready',
  drain             boolean NOT NULL DEFAULT false,
  last_heartbeat_at timestamptz,
  offline_since     timestamptz,
  cert_serial       text NOT NULL,
  cert_not_after    timestamptz NOT NULL,
  revoked_at        timestamptz,
  created_at        timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL,
  CHECK ((kind = 'sandbox') = (site_id IS NULL))
);
CREATE UNIQUE INDEX nodes_live_sandbox_name ON fleet.nodes (name) WHERE kind = 'sandbox' AND revoked_at IS NULL;
CREATE INDEX nodes_site ON fleet.nodes (site_id);

CREATE TABLE fleet.enrolment_tokens (
  token_id     text PRIMARY KEY,
  token_sha256 text NOT NULL UNIQUE,
  site_id      text NOT NULL,
  name         text,
  region       text NOT NULL,
  grid_zone    text NOT NULL,
  environments text[] NOT NULL,
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  node_id      text,
  created_at   timestamptz NOT NULL
);
CREATE INDEX enrolment_tokens_site ON fleet.enrolment_tokens (site_id);

CREATE TABLE fleet.runs (
  run_id         text PRIMARY KEY,
  site_id        text NOT NULL,
  task_id        text NOT NULL,
  issue_key      text,
  plan_hash      text NOT NULL,
  request_sha256 text NOT NULL,
  environment    text NOT NULL,
  lock_key       text NOT NULL,
  status         text NOT NULL CHECK (status IN ('queued', 'scheduled', 'ready', 'active', 'canceling', 'closed')),
  holds_lock     boolean NOT NULL DEFAULT false,
  queued_at      timestamptz,
  queue_position bigint,
  not_before     timestamptz,
  callback_url   text NOT NULL,
  steps          jsonb NOT NULL,
  outcome        text CHECK (outcome IN ('succeeded', 'failed', 'rolled_back', 'canceled')),
  close_reason   text,
  cancel_reason  text,
  cpu_ms         bigint NOT NULL DEFAULT 0,
  last_seq       bigint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL,
  closed_at      timestamptz,
  CHECK (NOT holds_lock OR status IN ('ready', 'active', 'canceling'))
);
-- E7.2: at most one admitted run per site, service and environment, enforced by the database.
CREATE UNIQUE INDEX runs_lock_holder ON fleet.runs (lock_key) WHERE holds_lock;
CREATE INDEX runs_open ON fleet.runs (status) WHERE status <> 'closed';
CREATE INDEX runs_site ON fleet.runs (site_id);

CREATE TABLE fleet.step_states (
  run_id            text NOT NULL REFERENCES fleet.runs (run_id) ON DELETE CASCADE,
  step_id           text NOT NULL,
  position          integer NOT NULL,
  status            text NOT NULL,
  attempts          integer NOT NULL DEFAULT 0,
  last_execution_id text,
  started_at        timestamptz,
  finished_at       timestamptz,
  PRIMARY KEY (run_id, step_id)
);

CREATE TABLE fleet.dispatches (
  dispatch_id    text PRIMARY KEY,
  run_id         text NOT NULL REFERENCES fleet.runs (run_id) ON DELETE CASCADE,
  request_sha256 text NOT NULL,
  response       jsonb NOT NULL,
  created_at     timestamptz NOT NULL
);

CREATE TABLE fleet.jobs (
  job_id              text PRIMARY KEY,
  execution_id        text NOT NULL UNIQUE,
  run_id              text NOT NULL REFERENCES fleet.runs (run_id) ON DELETE CASCADE,
  site_id             text NOT NULL,
  step_id             text NOT NULL,
  node_id             text NOT NULL,
  attempt             integer NOT NULL,
  dispatch_id         text NOT NULL,
  kind                text NOT NULL,
  idempotent          boolean NOT NULL,
  signed_job          text NOT NULL,
  state               text NOT NULL CHECK (state IN ('queued', 'delivered', 'started', 'finished', 'withdrawn')),
  not_before          timestamptz NOT NULL,
  not_after           timestamptz NOT NULL,
  delivered_at        timestamptz,
  started_at          timestamptz,
  finished_at         timestamptz,
  node_final_at       timestamptz,
  cancel_requested_at timestamptz,
  result              jsonb,
  created_at          timestamptz NOT NULL,
  UNIQUE (run_id, step_id, attempt)
);
CREATE INDEX jobs_node_queue ON fleet.jobs (node_id, created_at) WHERE state = 'queued';
CREATE INDEX jobs_outstanding ON fleet.jobs (node_id) WHERE state IN ('queued', 'delivered', 'started');

CREATE TABLE fleet.job_events (
  job_id      text NOT NULL REFERENCES fleet.jobs (job_id) ON DELETE CASCADE,
  seq         integer NOT NULL,
  type        text NOT NULL,
  body        jsonb NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, seq)
);

-- The run-event outbox: written in the same transaction as the state it describes (commit
-- before emit), delivered in seq order per run.
CREATE TABLE fleet.run_events (
  run_id           text NOT NULL REFERENCES fleet.runs (run_id) ON DELETE CASCADE,
  seq              bigint NOT NULL,
  body             text NOT NULL,
  callback_url     text NOT NULL,
  created_at       timestamptz NOT NULL,
  attempts         integer NOT NULL DEFAULT 0,
  first_attempt_at timestamptz,
  next_attempt_at  timestamptz NOT NULL,
  lease_until      timestamptz,
  delivered_at     timestamptz,
  given_up_at      timestamptz,
  last_error       text,
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX run_events_pending ON fleet.run_events (run_id, seq) WHERE delivered_at IS NULL AND given_up_at IS NULL;
