-- NEXUS ledger (C10, D10, D21): one hash-chained, signed receipt per finished request, one chain
-- per site. `body` is the receipt's RFC 8785 JSON exactly as hashed and signed; the other columns
-- are copies for filtering. Appends are serialised per site with an advisory lock
-- (src/ledger/postgres.ts, E8.1); a unique chain index per site means a fork can't be stored.
-- Append-only: a trigger refuses UPDATE and DELETE, except DELETE of one site's rows inside the
-- uninstall transaction that sets nexus.ledger_delete_site to that site. Sample history from the
-- demo pack has no chain index: it stays out of the chain and the carbon totals.
-- Owner: nexus_cloud. Append-only file: change it with a new migration.

CREATE TABLE ledger.receipts (
  site_id      text NOT NULL,
  receipt_id   text NOT NULL,
  task_id      text NOT NULL,
  audit_id     text NOT NULL CHECK (audit_id ~ '^NX-[0-9A-Z]{4}-[0-9A-Z]{2}$'),
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  chain_index  integer NULL CHECK (chain_index >= 0),
  prev_hash    text NULL CHECK (prev_hash ~ '^[a-f0-9]{64}$'),
  hash         text NOT NULL CHECK (hash ~ '^[a-f0-9]{64}$'),
  sample       boolean NOT NULL,
  issue_key    text NULL,
  project_key  text NULL,
  outcome      text NOT NULL,
  action_type  text NULL,
  target       text NULL,
  environment  text NULL,
  version      text NULL,
  fix_versions text[] NOT NULL DEFAULT '{}',
  g_co2e       double precision NULL,
  saved_g_co2e double precision NULL,
  cpu_sec      double precision NULL,
  created_at   timestamptz NOT NULL,
  body         text NOT NULL,
  PRIMARY KEY (site_id, receipt_id),
  UNIQUE (site_id, task_id),
  UNIQUE (site_id, audit_id),
  UNIQUE (site_id, chain_index),
  CHECK (sample = (chain_index IS NULL)),
  CHECK (chain_index IS NULL OR (chain_index = 0) = (prev_hash IS NULL))
);
CREATE INDEX receipts_site_seq ON ledger.receipts (site_id, seq);
CREATE INDEX receipts_site_created ON ledger.receipts (site_id, created_at DESC, receipt_id DESC);
CREATE INDEX receipts_site_issue ON ledger.receipts (site_id, issue_key, created_at DESC);
CREATE INDEX receipts_site_target ON ledger.receipts (site_id, target, environment, created_at DESC);
CREATE INDEX receipts_site_project ON ledger.receipts (site_id, project_key, created_at DESC);

CREATE FUNCTION ledger.receipts_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('nexus.ledger_delete_site', true), '') = OLD.site_id THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'ledger.receipts is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER receipts_append_only
  BEFORE UPDATE OR DELETE ON ledger.receipts
  FOR EACH ROW EXECUTE FUNCTION ledger.receipts_append_only();
