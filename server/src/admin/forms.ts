import type { Ctx } from "../lib/api.ts";
import { sha256Hex } from "../lib/ids.ts";
import { field } from "./account.ts";

// What the forms that are previewed and then confirmed have in common.

/** Browsers send each new line as two characters, which would count against the limits. */
export const textField = async (c: Ctx, name: string): Promise<string> => (await field(c, name)).replaceAll("\0", "").replaceAll("\r\n", "\n").trim();
export const readForm = async <N extends string>(c: Ctx, names: readonly N[]): Promise<Record<N, string>> => {
  const form = {} as Record<N, string>;
  for (const name of names) form[name] = await textField(c, name);
  return form;
};

/** One request per form, person and values, so that confirming again never makes the same change twice. Numbers are compared as numbers, not as typed. */
export const requestIdFor = (formId: string, subject: string, input: object): string => {
  // An unreadable number would otherwise turn into null, which is an absent budget.
  const hash = sha256Hex(JSON.stringify([formId.toLowerCase(), subject, input], (_, value: unknown) => (typeof value === "number" ? String(value) : value)));
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

export const amountOf = (typed: string): number => (/^\d{1,13}(\.\d{1,2})?$/.test(typed) ? Number(typed) : Number.NaN);
