import pg from "pg";
import { applyMigrations } from "../db/apply.ts";
import { adminUrl, asAdmin, template, urlFor } from "./database.ts";

export default async function setup() {
  if (!["127.0.0.1", "localhost"].includes(new URL(adminUrl).hostname)) throw new Error("Tests only run against a local database.");
  await asAdmin(`drop database if exists ${template} with (force)`, `create database ${template}`);
  const client = new pg.Client(urlFor(template));
  await client.connect();
  await applyMigrations(client);
  await client.end();
  return () => asAdmin(`drop database if exists ${template} with (force)`);
}
