import pg from "pg";

// Dates stay as written; money is numeric(18,2), which a JavaScript number holds exactly enough to print.
const types = new pg.TypeOverrides();
types.setTypeParser(1082, (value) => value);
types.setTypeParser(1700, Number);
types.setTypeParser(20, Number);

export interface Db {
  query<T>(sql: string, values?: unknown[]): Promise<T[]>;
  /** The first row, or undefined. */
  one<T>(sql: string, values?: unknown[]): Promise<T | undefined>;
  /** Runs a write and returns how many rows it changed. */
  run(sql: string, values?: unknown[]): Promise<number>;
  /** Commits when the callback returns and rolls back when it throws. */
  transaction<T>(work: (db: Db) => Promise<T>): Promise<T>;
}

type Queryable = Pick<pg.PoolClient, "query">;

const over = (target: Queryable, transaction: Db["transaction"]): Db => ({
  query: async <T>(sql: string, values?: unknown[]) => (await target.query(sql, values)).rows as T[],
  one: async <T>(sql: string, values?: unknown[]) => (await target.query(sql, values)).rows[0] as T | undefined,
  run: async (sql, values) => (await target.query(sql, values)).rowCount ?? 0,
  transaction,
});

export const createPool = (connectionString: string, max = 4) => new pg.Pool({ connectionString, max, types });

export const fromPool = (pool: pg.Pool): Db =>
  over({ query: pool.query.bind(pool) } as Queryable, async (work) => {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("begin");
      const nested: Db = over(client, (inner) => inner(nested));
      const result = await work(nested);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch((failure: Error) => (broken = failure));
      throw error;
    } finally {
      client.release(broken);
    }
  });

/** True when a write failed because a row with the same unique value exists. */
export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Error && (error as Error & { code?: string }).code === "23505";

/** Throws it again without the values that Postgres repeats in its detail. */
export const withoutDetail = (error: unknown): never => {
  if (error instanceof pg.DatabaseError) error.detail = undefined;
  throw error;
};

/** What went wrong, for a log. An error's message and detail are left out, because they can hold what is in a row. */
export const causeOf = (error: unknown): { error: string; code?: string; constraint?: string; table?: string } => {
  const name = error instanceof Error ? error.name : "unknown";
  if (!(error instanceof pg.DatabaseError)) return { error: name };
  const { code, constraint, table } = error;
  return { error: name, ...(code && /^[0-9A-Z]{5}$/.test(code) ? { code } : {}), ...(constraint ? { constraint } : {}), ...(table ? { table } : {}) };
};
