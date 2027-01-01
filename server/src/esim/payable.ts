import { digitsOf } from "../lib/currencies.ts";

// The currencies that Stripe documents a smallest charge for, with that amount: https://docs.stripe.com/currencies, read on 2 January 2027.
// Anything in another one is not for sale, whatever the price lists say.
const smallest: Record<string, number> = {
  AED: 2, ARS: 0.5, AUD: 0.5, BRL: 0.5, CAD: 0.5, CHF: 0.5, COP: 1, CZK: 15, DKK: 2.5, EUR: 0.5, GBP: 0.3, HKD: 4, HUF: 175, IDR: 1, ILS: 0.5, INR: 0.5, JPY: 50, KRW: 50, MXN: 10, MYR: 2,
  NOK: 3, NZD: 0.5, PHP: 0.5, PLN: 2, RON: 2, RUB: 0.5, SEK: 3, SGD: 0.5, THB: 10, USD: 0.5, ZAR: 0.5,
};
export const payableCurrencies = Object.keys(smallest);
export const isPayable = (currency: string): boolean => Object.hasOwn(smallest, currency);
/** We are paid out in AUD, so what a charge is worth there has to be enough too. */
const smallestInAud = 0.5;
/** Whether Stripe takes a charge this small. The amount is in our smallest unit of the currency. */
export const isEnough = (currency: string, amountMinor: number, audRate: number): boolean => {
  const amount = amountMinor / 10 ** digitsOf(currency);
  return amount >= smallest[currency]! && amount * audRate >= smallestInAud;
};
