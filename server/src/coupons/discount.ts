import { fromCents, toCents } from "../lib/money.ts";

/** A percentage always has a maximum, so that one coupon has a known greatest cost. */
export type Benefit =
  | { kind: "fixed_amount"; value: number }
  | { kind: "percentage"; value: number; maximum: number };

/** What the coupon takes off a price. Whether that leaves enough to pay is the caller's rule. */
export const discountOn = (price: number, benefit: Benefit): number => {
  if (benefit.kind === "fixed_amount") return fromCents(toCents(benefit.value));
  // Whole numbers only: the percentage in ten-thousandths of a percent, then half up to the cent.
  const share = toCents(price) * Math.round(benefit.value * 10_000);
  return fromCents(Math.min(Math.floor((share + 500_000) / 1_000_000), toCents(benefit.maximum)));
};
