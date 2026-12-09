// Append-only SQL migrations for the cloud's schemas (core, atlassian, ledger). Files are
// apps/remote/migrations/NNNN_name.sql, applied in order inside one transaction under an advisory
// lock, so several instances starting together apply each file once. A file that changed after it
// was applied stops the service (fail closed): add a new migration instead of editing an old one.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Db } from "./types.js";

export const MIGRATION_FILE = /^[0-9]{4}_[a-z0-9_]+\.sql$/;

export interface MigrateOptions {
  dir: string;
  /** Apply only these files (a module's own tests); others are left alone. */
  only?: (file: string) => boolean;
  log?: (message: string) => void;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

export async function runMigrations(db: Db, opts: MigrateOptions): Promise<MigrateResult> {
  const files = (await readdir(opts.dir)).filter((f) => MIGRATION_FILE.test(f)).sort();
  const wanted = opts.only ? files.filter(opts.only) : files;
  const sources = await Promise.all(
    wanted.map(async (file) => {
      const sql = await readFile(path.join(opts.dir, file), "utf8");
      return { file, sql, sha256: createHash("sha256").update(sql).digest("hex") };
    }),
  );

  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(hashtext('nexus.cloud.migrations'))");
    await q.query(
      `CREATE TABLE IF NOT EXISTS core.schema_migrations (
         id text PRIMARY KEY,
         sha256 text NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const { rows } = await q.query<{ id: string; sha256: string }>(
      "SELECT id, sha256 FROM core.schema_migrations",
    );
    const done = new Map(rows.map((r) => [r.id, r.sha256]));
    const result: MigrateResult = { applied: [], alreadyApplied: [] };
    for (const m of sources) {
      const prior = done.get(m.file);
      if (prior !== undefined) {
        if (prior !== m.sha256) {
          throw new Error(`migration ${m.file} changed after it was applied; add a new migration`);
        }
        result.alreadyApplied.push(m.file);
        continue;
      }
      await q.query(m.sql);
      await q.query("INSERT INTO core.schema_migrations (id, sha256) VALUES ($1, $2)", [
        m.file,
        m.sha256,
      ]);
      opts.log?.(`applied ${m.file}`);
      result.applied.push(m.file);
    }
    return result;
  });
}
