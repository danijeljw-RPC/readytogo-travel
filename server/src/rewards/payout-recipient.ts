import { z } from "zod";
import type { Channel } from "./payout-settings.ts";

/** Who gets a payout, and where: an email address, a tag that starts with "@", or a mobile number that starts with "+". */
export interface Recipient { name: string; account: string }
/** What stays readable of a recipient: enough for people to know their own. */
export interface MaskedRecipient { name: string; account: string }

const email = (text: string): string | null => (text.length <= 254 && z.email().safeParse(text).success ? text : null);
// At least one letter and not like an IBAN, so that no card or account number passes for a tag.
const tag = (longest: number) => (text: string): string | null =>
  new RegExp(`^@(?=.*[a-z])(?![a-z]{2}\\d{2}[a-z0-9]{11})[a-z0-9]{3,${longest}}$`, "i").test(text) ? text.toLowerCase() : null;
// A country code and then the zero that is dialled only at home. The countries that come first have mobile numbers that really begin with one:
// Italy, San Marino, Ivory Coast, Burkina Faso, Benin, Gabon, the Congo and Tajikistan. Gabon's do so only when they are the eight digits of before.
// The app has the same countries in `Contact.keepsZero`, in `apps/rtgt_app/lib/api.dart`.
const homeZero =
  /^\+(?:2410\d{8}$|(?!39|378|225|226|229|241|242|992)(?:1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|(?:2[1-689]|3[578]|42|5[09]|6[7-9]|8[035789]|9[679])\d)0)/;
const mobile = (text: string): string | null => {
  // As in "+44 (0)20" or "+44 (020)": a zero that is not dialled from abroad.
  if (/\(\s*0/.test(text)) return null;
  const digits = text.replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(digits) && !homeZero.test(digits) ? digits : null;
};
const accounts: Record<Channel, ((text: string) => string | null)[]> = { PayPal: [email], Wise: [email, tag(30)], Revolut: [tag(16), mobile] };

// Letters and what stands between them, so that no number can be left in a name. The joiners, which cannot be seen, only between two letters.
const names = /^['‘’＇`´]?\p{L}(?:[\p{L}\p{M} .,'‘’＇`´\-‐‑·・/]|(?<=[\p{L}\p{M}])[\u200c\u200d](?=\p{L}))*$/u;

/**
 * The recipient as it is kept, or null when it is not one this channel can pay. Also null when it was not sent as it would be kept:
 * the customer has seen what was sent, and nothing else is saved in its place.
 */
export const checkRecipient = (channel: Channel, recipient: Recipient): Recipient | null => {
  const sent = recipient.name.normalize("NFC");
  const name = sent.trim().replace(/\s+/g, " ");
  if (name.length > 100 || !names.test(name)) return null;
  const account = accounts[channel].map((check) => check(recipient.account.trim())).find((found) => found !== null);
  return account && account === recipient.account && name === sent ? { name, account } : null;
};

const hidden = "•••";
/** The first of these characters. Of one or two, none: it would give most of them away. */
const initial = (characters: string[]) => `${characters.length > 2 ? characters[0] : ""}${hidden}`;
export const maskRecipient = ({ name, account }: Recipient): MaskedRecipient => {
  const words = name.split(" ").map((word) => initial(word.match(/\p{L}/gu) ?? []));
  const masked = words.length > 1 ? `${words[0]} ${words.at(-1)}` : words[0]!;
  const at = account.lastIndexOf("@");
  if (at > 0) return { name: masked, account: `${initial([...account.slice(0, at)])}${account.slice(at)}` };
  return { name: masked, account: at === 0 ? `${account.slice(0, 2)}${hidden}` : `${account.slice(0, 3)}${hidden}${account.slice(-3)}` };
};
