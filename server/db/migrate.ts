import pg from "pg";
import { applyMigrations } from "./apply.ts";
import { databaseConfig } from "./connection.ts";

const client = new pg.Client(databaseConfig());
await client.connect();
try {
  const applied = await applyMigrations(client);
  console.log(applied.length ? `Applied ${applied.join(", ")}` : "Nothing to apply");
} finally {
  await client.end();
}
