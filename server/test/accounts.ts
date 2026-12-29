import { createHmac, randomBytes } from "node:crypto";
import { createAuth } from "../src/auth.ts";
import type { Email } from "../src/email/layout.ts";
import type { useDatabase } from "./harness.ts";

export const authSettings = { secret: randomBytes(32).toString("hex"), baseURL: "https://api.example.com" };

/** Makes an account the way db/create-account.ts does. */
export async function createAccount({ pool, db }: ReturnType<typeof useDatabase>, email: string, password: string, roles = ""): Promise<string> {
  const { user } = await createAuth(pool, { ...authSettings, allowSignUp: true }).api.signUpEmail({ body: { email, password, name: "Someone" } });
  await db.run(`update auth."user" set roles = $2, "emailVerified" = true where id = $1`, [user.id, roles]);
  return user.id;
}

/** A sender that keeps what it is given. */
export function mailbox() {
  const emails: Email[] = [];
  return { emails, sendEmail: async (email: Email) => { emails.push(email); return { sent: true as const, reference: "m" }; } };
}

/** What an authenticator app shows for a setup key. "steps" moves half-minutes away from now. */
export function appCode(key: string, steps = 0): string {
  const bits = [...key.replace(/=+$/, "")].map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const digest = createHmac("sha1", secret).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
