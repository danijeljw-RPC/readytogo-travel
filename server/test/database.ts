import pg from "pg";

export const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
export const template = "rtgt_test_template";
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
