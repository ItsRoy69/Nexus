// Integration-test database: TEST_DATABASE_URL from scripts/test-db.sh (a fresh, isolated DB).
//   set -a; eval "$(scripts/test-db.sh nexus_test_x)"; set +a; npm run test:integration -w …
// Each module's tests apply only the migrations they need, so modules can be tested on their own.
import { fileURLToPath } from "node:url";
import { runMigrations } from "../../src/db/migrate.js";
import { createPgDb, type PgDb } from "../../src/db/pg.js";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

export interface TestDb extends PgDb {
  /** Empties every table in core, atlassian and ledger (not the migration record). */
  truncateAll(): Promise<void>;
}

export async function openTestDb(opts: { files?: string[] } = {}): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL is not set: set -a; eval "$(scripts/test-db.sh nexus_test_<name>)"; set +a',
    );
  }
  const db = createPgDb({ connectionString: url, applicationName: "nexus-test", max: 8 });
  const only = opts.files;
  await runMigrations(db, {
    dir: MIGRATIONS_DIR,
    only: only ? (f) => only.includes(f) : undefined,
  });
  return Object.assign(db, {
    async truncateAll() {
      const { rows } = await db.query<{ t: string }>(
        `SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables
          WHERE schemaname IN ('core', 'atlassian', 'ledger') AND tablename <> 'schema_migrations'`,
      );
      if (rows.length > 0) {
        await db.query(`TRUNCATE ${rows.map((r) => r.t).join(", ")} RESTART IDENTITY CASCADE`);
      }
    },
  });
}
