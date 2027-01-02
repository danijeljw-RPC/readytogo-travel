import { fromCents, toCents } from "../lib/money.ts";
import { at, items, type Json, number, text } from "../suppliers/json.ts";

// Which prices of a hotel the public may see, and what may be said about a saving.

/** A hotel's usual price for the same rooms, nights, guests and currency, without what is paid on arrival. The promotions are named as the supplier names them. */
export interface Saving { usual: number; promotions: string[] }

const priceIn = (rate: Json, name: string, currency: string): number | null => {
  const [price] = items(rate, "retailRate", name);
  return text(price, "currency") === currency ? number(price, "amount") : null;
};
/** What all rooms come to. Null unless each of them says. */
const sumOf = (rates: readonly Json[], name: string, currency: string): number | null => {
  const amounts = rates.map((rate) => priceIn(rate, name, currency));
  return amounts.length === 0 || amounts.includes(null) ? null : fromCents((amounts as number[]).reduce((sum, amount) => sum + toCents(amount), 0));
};
const wholeIn = (price: Json, currency: string): number | null => (text(price, "currency") === currency ? number(price, "amount") : null);

/**
 * Whether a price may only be shown to a closed group of customers: a part of a package, or less than what the hotel suggests for the public. One
 * that we cannot compare counts as less.
 */
export const isPrivatePrice = (charged: number, suggested: number | null, isPackage: boolean): boolean => isPackage || suggested === null || toCents(charged) < toCents(suggested);
export const suggestedPrice = (whole: Json, rates: readonly Json[], currency: string): number | null => wholeIn(whole, currency) ?? sumOf(rates, "suggestedSellingPrice", currency);
/** Whether the final price check says anything about it, also in a currency that we cannot compare. */
export const hasSuggestedPrice = (whole: Json, rates: readonly Json[]): boolean =>
  at(whole, "suggestedSellingPrice") != null || rates.some((rate) => items(rate, "retailRate", "suggestedSellingPrice").length > 0);

/** Names of promotions that run on the day. One without dates has no end. */
function promotionsOf(rates: readonly Json[], today: string): string[] {
  const running = rates.flatMap((rate) => [...items(rate, "retailRate", "promotions"), ...items(rate, "promotions")])
    .filter((promotion) => (text(promotion, "from") ?? today).slice(0, 10) <= today && (text(promotion, "to") ?? today).slice(0, 10) >= today);
  return [...new Set(running.flatMap((promotion) => text(promotion, "name")?.trim().slice(0, 100) || []))].slice(0, 5);
}

/** What the price is less than the hotel's usual one. Null when that is not higher, or when the supplier's own figures do not agree. */
export function savingOf(whole: Json, rates: readonly Json[], charged: number, currency: string, now: Date): Saving | null {
  const [total, sum] = [wholeIn(whole, currency), sumOf(rates, "initialPrice", currency)];
  const isAgreed = total === null || sum === null || Math.abs(toCents(total) - toCents(sum)) <= rates.length;
  const usual = total ?? sum;
  if (usual === null || !isAgreed || toCents(usual) <= toCents(charged)) return null;
  return { usual: fromCents(toCents(usual)), promotions: promotionsOf(rates, now.toISOString().slice(0, 10)) };
}
/** Whether the final price check says anything about a usual price. */
export const hasUsualPrice = (rates: readonly Json[]): boolean => rates.some((rate) => at(rate, "retailRate", "initialPrice") != null);
