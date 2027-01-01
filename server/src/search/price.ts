import { fromCents, toCents, truncateToCents } from "../lib/money.ts";

export interface OfferPrice {
  minimumTotal: number;
  returnedCurrency: string;
  requestedCurrency: string;
  currencyProvenance: "supplierReturned" | "requestedPointOfSale";
  baseAmount: number;
  includedTaxes: number;
  includedFees: number;
}

/** What a price is made of, in its currency. Without charges paid on arrival. */
export interface Breakdown { base: number; taxes: number; fees: number; /** What is sold beside a stay. Missing when there is none. */ addOns?: number }
/** What a supplier itself calls taxes and fees. Null when it does not say. */
export interface StatedCharges { taxes: number | null; fees: number | null }

/** The breakdown of what is charged, or null when the supplier gave none, or one that cannot be right. Nothing is estimated. */
export function breakdownOf(charged: number, stated: StatedCharges | null): Breakdown | null {
  if (!stated || stated.taxes === null) return null;
  const [taxes, fees] = [toCents(stated.taxes), toCents(stated.fees ?? 0)];
  const base = toCents(charged) - taxes - fees;
  return base < 0 || taxes < 0 || fees < 0 ? null : { base: fromCents(base), taxes: fromCents(taxes), fees: fromCents(fees) };
}

/** Builds a price in the supplier's currency, or returns null when its parts cannot be right. */
export function supplierPrice(input: {
  total: number; currency: string; requestedCurrency: string; base: number; taxes: number; fees: number;
}): OfferPrice | null {
  const total = toCents(input.total);
  const [base, taxes, fees] = [truncateToCents(input.base), truncateToCents(input.taxes), truncateToCents(input.fees)];
  if (total <= 0 || base < 0 || taxes < 0 || fees < 0 || base + taxes + fees > total) return null;
  if (!/^[A-Z]{3}$/.test(input.currency)) return null;
  return {
    minimumTotal: fromCents(total),
    returnedCurrency: input.currency,
    requestedCurrency: input.requestedCurrency,
    currencyProvenance: "supplierReturned",
    baseAmount: fromCents(base),
    includedTaxes: fromCents(taxes),
    includedFees: fromCents(fees),
  };
}
