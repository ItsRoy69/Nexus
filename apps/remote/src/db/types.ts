// The database seam every cloud module uses. apps/remote/src/db/pg.ts implements it with pg.
// Each module writes only its own schema (D9): core (M2), atlassian (M1), ledger (M4).

export interface QueryResult<R> {
  rows: R[];
  rowCount: number | null;
}

export interface Queryable {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export interface Db extends Queryable {
  /** Runs fn in one transaction: commit on return, roll back on throw. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
}
