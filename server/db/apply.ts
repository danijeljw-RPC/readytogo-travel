import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";

const folder = join(import.meta.dirname, "migrations");

/** Applies the migrations a database has not had yet, each in its own transaction. Returns their names. */
export async function applyMigrations(client: pg.Client): Promise<string[]> {
  await client.query("create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())");
  // Two runs at once take turns.
  await client.query("select pg_advisory_lock(727401)");
  try {
    const done = new Set((await client.query("select name from public.schema_migrations")).rows.map((row) => row.name));
    const pending = (await readdir(folder)).filter((name) => name.endsWith(".sql") && !done.has(name)).sort();
    for (const name of pending) {
      const sql = await readFile(join(folder, name), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into public.schema_migrations (name) values ($1)", [name]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`Migration ${name} failed`, { cause: error });
      }
    }
    return pending;
  } finally {
    await client.query("select pg_advisory_unlock(727401)");
  }
}
