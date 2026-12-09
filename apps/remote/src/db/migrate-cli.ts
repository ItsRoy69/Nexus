// `npm run migrate -w rovo-agent-connector-remote-backend`: applies apps/remote/migrations to
// DATABASE_URL. Never prints the URL (it carries a password).
import { fileURLToPath } from "node:url";
import { runMigrations } from "./migrate.js";
import { createPgDb } from "./pg.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
const db = createPgDb({ connectionString: url, applicationName: "nexus-migrate", max: 1 });
try {
  const dir = fileURLToPath(new URL("../../migrations", import.meta.url));
  const r = await runMigrations(db, { dir, log: (m) => console.log(m) });
  console.log(
    `migrations: ${r.applied.length} applied, ${r.alreadyApplied.length} already applied`,
  );
} catch (err) {
  console.error(`migration failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
