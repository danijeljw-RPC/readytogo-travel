import { createHash } from "node:crypto";
import pg from "pg";
import type { Db } from "../src/lib/db.ts";

export const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
/** One for each checkout, because runs in two of them can have different migrations. */
export const template = `rtgt_test_template_${createHash("sha256").update(import.meta.dirname).digest("hex").slice(0, 8)}`;
export const urlFor = (database: string) => Object.assign(new URL(adminUrl), { pathname: `/${database}` }).href;

export async function asAdmin(...statements: string[]) {
  const client = new pg.Client(adminUrl);
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

/** Who waits for a lock now. Within a transaction Postgres would otherwise repeat what it saw the first time. */
export const lockWaits = async (db: Db): Promise<unknown[]> => {
  await db.query("select pg_stat_clear_snapshot()");
  return db.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
};
