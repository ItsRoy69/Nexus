// Postgres implementation of the Db seam. Rows map straight onto the contracts: timestamptz comes
// back as an ISO-8601 UTC string and int8 as a number (refused outside the safe-integer range).
import pg from "pg";
import type { Db, Queryable, QueryResult } from "./types.js";

export interface PgDbOptions {
  connectionString: string;
  applicationName?: string;
  max?: number;
  /** Per-statement timeout in ms (bounded work, no runaway queries). */
  statementTimeoutMs?: number;
}

export interface PgDb extends Db {
  readonly pool: pg.Pool;
  close(): Promise<void>;
}

const OID_INT8 = 20;
const OID_TIMESTAMPTZ = 1184;

function getTypeParser(oid: number, format?: "text" | "binary"): (value: string) => unknown {
  if (oid === OID_TIMESTAMPTZ) {
    const base = pg.types.getTypeParser(OID_TIMESTAMPTZ, "text");
    return (v: string) => {
      const d = base(v);
      return d instanceof Date ? d.toISOString() : String(d);
    };
  }
  if (oid === OID_INT8) {
    return (v: string) => {
      const n = Number(v);
      if (!Number.isSafeInteger(n)) throw new Error("int8 value outside the safe-integer range");
      return n;
    };
  }
  return pg.types.getTypeParser(oid, format ?? "text") as (value: string) => unknown;
}

export function createPgDb(opts: PgDbOptions): PgDb {
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    application_name: opts.applicationName ?? "nexus-cloud",
    max: opts.max ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: opts.statementTimeoutMs ?? 15_000,
    types: { getTypeParser } as pg.CustomTypesConfig,
  });
  // An idle client's network error must not crash the process; the pool replaces the client.
  pool.on("error", () => {});

  const query = <R>(runner: pg.Pool | pg.PoolClient, text: string, params?: readonly unknown[]) =>
    runner.query(text, params as unknown[] | undefined) as unknown as Promise<QueryResult<R>>;

  return {
    pool,
    query: <R = Record<string, unknown>>(text: string, params?: readonly unknown[]) =>
      query<R>(pool, text, params),
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const q: Queryable = {
          query: <R = Record<string, unknown>>(text: string, params?: readonly unknown[]) =>
            query<R>(client, text, params),
        };
        const out = await fn(q);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackErr) {
          broken = rollbackErr as Error;
        }
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
