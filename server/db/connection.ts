import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Reads a value from the environment, or from the Git-ignored deploy/local/.env. */
export function setting(name: string): string {
  const fromFile = () =>
    readFileSync(join(import.meta.dirname, "../../deploy/local/.env"), "utf8")
      .split("\n")
      .findLast((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim();
  const value = process.env[name] ?? fromFile();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** PlanetScale's address carries libpq-only options that the Node driver reads differently. */
export function databaseConfig() {
  const url = new URL(setting("PLANETSCALE_DATABASE_URL"));
  for (const name of ["sslrootcert", "sslmode", "sslnegotiation", "channel_binding"]) url.searchParams.delete(name);
  return { connectionString: url.href, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15_000 };
}
