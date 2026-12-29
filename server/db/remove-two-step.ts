import pg from "pg";
import { databaseConfig } from "./connection.ts";

// Usage: node db/remove-two-step.ts EMAIL
// For someone who lost both their phone and their backup codes. Check who is asking first: they set
// it up again with their password alone at the next sign-in.
const [email] = process.argv.slice(2);
if (!email) throw new Error("Usage: remove-two-step.ts EMAIL");

const client = new pg.Client(databaseConfig());
await client.connect();
try {
  await client.query("begin");
  const { rows: [user] } = await client.query(`update auth."user" set "twoFactorEnabled" = false where email = $1 returning id`, [email.toLowerCase()]);
  if (!user) throw new Error(`${email} has no account.`);
  await client.query(`delete from auth."twoFactor" where "userId" = $1`, [user.id]);
  await client.query(`delete from auth.session where "userId" = $1`, [user.id]);
  await client.query("commit");
  console.log(`Removed two-step sign-in from ${email}`);
} finally {
  await client.end();
}
