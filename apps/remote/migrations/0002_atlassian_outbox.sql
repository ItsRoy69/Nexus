-- NEXUS Jira writer (C11, D5, D23): the comments NEXUS posts on work items as the app. A comment is
-- queued once per (site, dedupe key), so a repeat never posts twice, and is posted by the cloud's
-- drain when a request brings a system token, or by the Forge app's fallback through the panel's
-- outbox routes. A lease stops two posters taking the same row. 429s move next_at without counting
-- an attempt; other failures count, and a comment is given up after a bounded number. 404 drops it
-- (E3.2). Test mode records what would have been posted in local_comments instead.
-- Owner: nexus_cloud. Append-only file: change it with a new migration.

CREATE TABLE atlassian.outbox (
  outbox_id   text PRIMARY KEY,
  site_id     text NOT NULL,
  issue_key   text NOT NULL,
  issue_id    text NULL,
  kind        text NOT NULL CHECK (kind IN ('receipt', 'approval_request', 'status')),
  body        jsonb NOT NULL,
  dedupe_key  text NOT NULL,
  status      text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'posted', 'dropped', 'failed')),
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at     timestamptz NOT NULL,
  lease_until timestamptz NULL,
  last_status integer NULL,
  last_error  text NULL,
  comment_id  text NULL,
  created_at  timestamptz NOT NULL,
  posted_at   timestamptz NULL,
  UNIQUE (site_id, dedupe_key)
);
CREATE INDEX outbox_site_due ON atlassian.outbox (site_id, next_at, created_at)
  WHERE status = 'pending';

CREATE TABLE atlassian.local_comments (
  site_id    text NOT NULL,
  outbox_id  text NOT NULL,
  issue_key  text NOT NULL,
  dedupe_key text NOT NULL,
  kind       text NOT NULL,
  body       jsonb NOT NULL,
  posted_at  timestamptz NOT NULL,
  PRIMARY KEY (site_id, outbox_id)
);
CREATE INDEX local_comments_issue ON atlassian.local_comments (site_id, issue_key, posted_at);
