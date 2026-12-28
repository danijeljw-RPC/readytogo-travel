// Prints the SQL that Better Auth needs and the database does not have yet. Save it as a new migration.
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";
import { createAuth } from "../src/auth.ts";

const pool = new pg.Pool({ connectionString: process.argv[2] });
const { compileMigrations } = await getMigrations(createAuth(pool, { secret: "x".repeat(32), baseURL: "http://localhost" }).options);
console.log(await compileMigrations());
await pool.end();
