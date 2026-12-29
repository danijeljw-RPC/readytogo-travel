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
