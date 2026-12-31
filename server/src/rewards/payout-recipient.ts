import { z } from "zod";
import type { Channel } from "./payout-settings.ts";

/** Who gets a payout, and where: an email address, a tag that starts with "@", or a mobile number that starts with "+". */
export interface Recipient { name: string; account: string }
/** What stays readable of a recipient: enough for people to know their own. */
export interface MaskedRecipient { name: string; account: string }

const email = (text: string): string | null => (text.length <= 254 && z.email().safeParse(text).success ? text : null);
// At least one letter, so that no card or account number passes for a tag.
const tag = (longest: number) => (text: string): string | null =>
  new RegExp(`^@(?=.*[a-z])[a-z0-9]{3,${longest}}$`, "i").test(text) ? text.toLowerCase() : null;
const mobile = (text: string): string | null => {
  const digits = text.replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
};
const accounts: Record<Channel, ((text: string) => string | null)[]> = { PayPal: [email], Wise: [email, tag(30)], Revolut: [tag(16), mobile] };

/** The recipient as it is kept, or null when it is not one this channel can pay. */
export const checkRecipient = (channel: Channel, recipient: Recipient): Recipient | null => {
  const name = recipient.name.normalize("NFC").trim().replace(/\s+/g, " ");
  // Letters only, so that no number can be left in a name.
  if (name.length > 100 || !/^\p{L}[\p{L}\p{M} .,'’-]*$/u.test(name)) return null;
  const account = accounts[channel].map((check) => check(recipient.account.trim())).find((found) => found !== null);
  return account ? { name, account } : null;
};

const hidden = "•••";
const initial = (word: string) => `${[...word][0]}${hidden}`;
export const maskRecipient = ({ name, account }: Recipient): MaskedRecipient => {
  const words = name.split(" ");
  const masked = words.length > 1 ? `${initial(words[0]!)} ${initial(words.at(-1)!)}` : initial(name);
  if (account.startsWith("@")) return { name: masked, account: `${account.slice(0, 2)}${hidden}${account.slice(-1)}` };
  if (account.startsWith("+")) return { name: masked, account: `${account.slice(0, 3)}${hidden}${account.slice(-3)}` };
  return { name: masked, account: `${account[0]}${hidden}${account.slice(account.lastIndexOf("@"))}` };
};
