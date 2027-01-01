import { fromCents, toCents } from "../lib/money.ts";
import { pointsForRefund } from "../rewards/redemptions.ts";
import { addOnsTotal, chargedFor, chargedWithoutExtraRefunds, type Checkout, type Component, currentRevision, lastPayment, priceOf } from "./checkout.ts";
import { type CancellationQuote, notCancellable } from "./suppliers.ts";

// What a supplier says it gives back and keeps, as amounts for the customer.

/**
 * A voucher paid for part of the price, so that part does not go to the customer. Nuitée reports a full refund of the
 * whole price for such a booking. How it reports a partial one is not known: this takes that to be before the discount too.
 * A coupon is taken off the refund first. Points share it with the card.
 */
function lessDiscount(checkout: Checkout, component: Component, quote: CancellationQuote): CancellationQuote {
  const { discount, points, transactionCurrency } = currentRevision(checkout);
  if (discount === 0 || !quote.canCancel) return quote;
  // The discount cannot be taken from other money, so staff handle it.
  if (quote.currency !== null && quote.currency !== transactionCurrency) return notCancellable("refund_currency_differs");
  if (quote.refundAmount === null) return { ...quote, cancellationFee: null, ...(points === null ? {} : { pointsReturned: null }) };
  const charged = toCents(chargedFor(checkout, component.id));
  if (points !== null) {
    // The same share of the money and of the points, each rounded down, so together never more than the supplier gives back.
    const refunded = Math.max(toCents(quote.refundAmount), 0);
    const price = quote.cancellationFee === null ? toCents(priceOf(currentRevision(checkout))) : refunded + toCents(quote.cancellationFee);
    if (price <= 0) return notCancellable("refund_not_known");
    const share = Number(BigInt(Math.min(refunded, price)) * BigInt(charged) / BigInt(price));
    return { ...quote, refundAmount: fromCents(share), cancellationFee: fromCents(charged - share), pointsReturned: pointsForRefund(points, refunded, price) };
  }
  const refund = Math.min(Math.max(toCents(quote.refundAmount) - toCents(discount), 0), charged);
  return { ...quote, refundAmount: fromCents(refund), cancellationFee: quote.cancellationFee === null ? null : fromCents(charged - refund) };
}

/** What a supplier gives back to us is not the customer's when they were never charged. */
export const forCustomer = (checkout: Checkout, component: Component, quote: CancellationQuote): CancellationQuote =>
  quote.canCancel && lastPayment(checkout)?.isCollected === false
    ? { ...quote, refundAmount: 0, cancellationFee: null, isEstimate: false } : lessExtras(checkout, component, lessAddOns(checkout, component, lessDiscount(checkout, component, quote)));

/**
 * An eSIM or a ride voucher never comes back with the stay, whether it was delivered or not: one that was not has a refund of its own. The supplier's price
 * may or may not have them in it, so what it says it would return and keep tells. They are never combined with a discount.
 */
function lessAddOns(checkout: Checkout, component: Component, quote: CancellationQuote): CancellationQuote {
  const revision = currentRevision(checkout);
  const addOns = toCents(addOnsTotal(revision.components.find(({ offerId }) => offerId === component.offerId)?.facts));
  if (addOns === 0 || !quote.canCancel || quote.refundAmount === null) return quote;
  if (quote.currency !== null && quote.currency !== revision.transactionCurrency) return notCancellable("refund_currency_differs");
  const charged = toCents(chargedFor(checkout, component.id));
  const isIncluded = quote.cancellationFee === null || toCents(quote.refundAmount) + toCents(quote.cancellationFee) >= charged;
  const refund = Math.min(Math.max(toCents(quote.refundAmount) - (isIncluded ? addOns : 0), 0), charged - addOns);
  return { ...quote, refundAmount: fromCents(refund), cancellationFee: quote.cancellationFee === null ? null : fromCents(Math.max(toCents(chargedWithoutExtraRefunds(checkout, component.id)) - refund, 0)) };
}

/** A seat or bag that was not delivered is refunded by itself, so it cannot be refunded again with the booking. */
function lessExtras(checkout: Checkout, component: Component, quote: CancellationQuote): CancellationQuote {
  const most = chargedWithoutExtraRefunds(checkout, component.id);
  if (!quote.canCancel || quote.refundAmount === null || checkout.extraRefunds.length === 0 || quote.refundAmount <= most || (quote.currency !== null && quote.currency !== currentRevision(checkout).transactionCurrency)) return quote;
  return { ...quote, refundAmount: most, cancellationFee: quote.cancellationFee === null ? null : 0 };
}
