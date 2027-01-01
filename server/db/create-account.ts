import { randomBytes } from "node:crypto";
import pg from "pg";
import { createAuth } from "../src/auth.ts";
import { databaseConfig, setting } from "./connection.ts";

// Usage: RTGT_ACCOUNT_PASSWORD=... node db/create-account.ts EMAIL NAME [ROLE,ROLE]
// Public sign-up is closed, so this is how accounts are made.
const [email, name, roles = ""] = process.argv.slice(2);
if (!email || !name) throw new Error("Usage: create-account.ts EMAIL NAME [ROLE,ROLE]");
const unknown = roles.split(",").filter((role) => role && !["support-agent", "legal-hold-officer", "rewards-manager", "payout-officer", "esim-viewer", "esim-editor", "esim-publisher", "supplier-manager"].includes(role));
if (unknown.length) throw new Error(`Unknown role: ${unknown.join(", ")}`);

const pool = new pg.Pool({ ...databaseConfig(), max: 2 });
try {
  // The secret signs sessions; none made here are kept.
  const auth = createAuth(pool, { secret: randomBytes(32).toString("hex"), baseURL: "https://api.readytogo.travel", allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, name, password: setting("RTGT_ACCOUNT_PASSWORD") } });
  // For an address already in use, the library answers as if it had made an account.
  const { rowCount } = await pool.query(`update auth."user" set roles = $2, "emailVerified" = true where id = $1`, [user.id, roles]);
  if (!rowCount) throw new Error(`${email} already has an account.`);
  await pool.query(`delete from auth.session where "userId" = $1`, [user.id]);
  console.log(`Created ${email}${roles ? ` (${roles})` : ""}`);
} finally {
  await pool.end();
}
