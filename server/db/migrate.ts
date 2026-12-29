import pg from "pg";
import { applyMigrations } from "./apply.ts";
import { databaseConfig } from "./connection.ts";

const client = new pg.Client(databaseConfig());
await client.connect();
// The shared role owns every table, so a replaced migrations login can still change them.
await client.query("set role postgres");
try {
  const applied = await applyMigrations(client);
  console.log(applied.length ? `Applied ${applied.join(", ")}` : "Nothing to apply");
} finally {
  await client.end();
}
