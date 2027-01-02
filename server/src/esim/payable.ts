import { digitsOf } from "../lib/currencies.ts";

// The currencies that Stripe documents a smallest charge for, with that amount: https://docs.stripe.com/currencies, read on 2 January 2027.
// Anything in another one is not for sale, whatever the price lists say.
const smallest: Record<string, number> = {
  AED: 2, ARS: 0.5, AUD: 0.5, BRL: 0.5, CAD: 0.5, CHF: 0.5, COP: 1, CZK: 15, DKK: 2.5, EUR: 0.5, GBP: 0.3, HKD: 4, HUF: 175, IDR: 1, ILS: 0.5, INR: 0.5, JPY: 50, KRW: 50, MXN: 10, MYR: 2,
  NOK: 3, NZD: 0.5, PHP: 0.5, PLN: 2, RON: 2, RUB: 0.5, SEK: 3, SGD: 0.5, THB: 10, USD: 0.5, ZAR: 0.5,
};
export const payableCurrencies = Object.keys(smallest);
export const isPayable = (currency: string): boolean => Object.hasOwn(smallest, currency);

/** A rate as PostgreSQL writes it, as an exact fraction. */
export function fraction(rate: string): { top: bigint; bottom: bigint } {
  const [whole = "", decimals = ""] = rate.split(".");
  return { top: BigInt(whole + decimals), bottom: 10n ** BigInt(decimals.length) };
}
export const ceilDivide = (top: bigint, bottom: bigint): bigint => (top + bottom - 1n) / bottom;
/** The smallest charge, in our smallest unit of the currency. We are paid out in AUD, so it has to be worth AUD 0.50 too. */
export function smallestCharge(currency: string, audRate: string): number {
  const { top, bottom } = fraction(audRate);
  const scale = 10 ** digitsOf(currency);
  return Math.max(Math.ceil(Math.round(smallest[currency]! * scale * 1000) / 1000), Number(ceilDivide(BigInt(scale) * bottom, 2n * top)));
}

/** Stripe counts only these in whole units. It wants two decimals for HUF, IDR and COP, where our prices have none. */
const wholeAtStripe = new Set(["JPY", "KRW"]);
const stripeDigits = (currency: string): number => (wholeAtStripe.has(currency) ? 0 : 2);
export const stripeAmount = (currency: string, amountMinor: number): number => amountMinor * 10 ** (stripeDigits(currency) - digitsOf(currency));
/** From Stripe's units to whole ones, such as dollars. */
export const fromStripe = (currency: string, amount: number): number => amount / 10 ** stripeDigits(currency);
