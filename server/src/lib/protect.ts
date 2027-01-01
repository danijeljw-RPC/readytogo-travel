import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import type { DataKeys } from "./api.ts";

// Each purpose has a key of its own, so what one part of the site encrypts never opens in another.
const keyFor = (secret: string, purpose: string) => createHash("sha256").update(`${purpose}:${secret}`).digest();

/** AES-256-GCM, tied to its owner so the text cannot be moved to another record. */
export function seal(secret: string, purpose: string, owner: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret, purpose), iv).setAAD(Buffer.from(owner));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

/** Opens it with the current key, or with the one before it for what was sealed before a change. Throws when neither fits. */
export function unseal<T>([current, previous]: DataKeys, purpose: string, owner: string, text: string): T {
  const data = Buffer.from(text, "base64");
  const open = (secret: string) => {
    const decipher = createDecipheriv("aes-256-gcm", keyFor(secret, purpose), data.subarray(0, 12), { authTagLength: 16 })
      .setAAD(Buffer.from(owner)).setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")) as T;
  };
  if (!previous) return open(current);
  try {
    return open(current);
  } catch {
    return open(previous);
  }
}

/** For something short enough to guess, which a plain hash would not hide. */
export const keyedHash = (secret: string, purpose: string, text: string): string => createHmac("sha256", keyFor(secret, purpose)).update(text).digest("hex");

/** Names a key without telling it. The words stay as they are, since marks are stored. */
export const keyMark = (secret: string): string => keyedHash(secret, "membership-key", "mark").slice(0, 16);
