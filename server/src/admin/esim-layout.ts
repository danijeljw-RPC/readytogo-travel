import { html } from "hono/html";
import { digitsOf } from "../lib/currencies.ts";
import { none } from "./rewards.ts";

/** A price that a customer pays, from the smallest unit of its currency. */
export const minor = (currency: string | null, amount: number | null) => (amount === null || currency === null ? none : html`<span class="nowrap">${currency} ${(amount / 10 ** digitsOf(currency)).toFixed(digitsOf(currency))}</span>`);
export const amounts = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
/** What the supplier asks, which can have more decimals. */
export const cost = (currency: string | null, amount: number | null) => (amount === null ? none : html`<span class="nowrap">${currency} ${amounts.format(amount)}</span>`);
export const percent = (value: number | null) => (value === null ? none : `${value.toFixed(2)}%`);
