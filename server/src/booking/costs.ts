import { fromCents, toCents } from "../lib/money.ts";
import { addOnsOf, type OfferFacts } from "../search/facts.ts";
import { type Checkout, currentRevision, type ExtraSale, hasPaid, isPaidWithBooking, lastPayment, priceOf } from "./checkout.ts";

// What a booking costs, worked out in one place for customers, staff and emails. Everything comes from what was
// accepted, paid and sent back. What we earn is never part of it.

export interface CostItem { category: string; name: string; seat: string | null; origin: string | null; destination: string | null; quantity: number; /** For all of them together. */ amount: number }
export interface Sum { currency: string; amount: number }

const collectedSum = (facts: OfferFacts | null | undefined): number =>
  facts?.product === "Hotel" ? (facts.stay?.atProperty ?? []).reduce((sum, { amount }) => sum + toCents(amount), 0) : 0;
/** What the property collects on arrival, without deposits. */
export const arrivalSum = (facts: OfferFacts | null | undefined): number => fromCents(collectedSum(facts));

/** What was chosen beside the fare or the stay. Anything included in a fare is not listed by the supplier as sold, so it is not here either. */
const itemsIn = (facts: OfferFacts | null | undefined): CostItem[] => facts?.product === "Flight"
  ? (facts.services ?? []).map(({ category, name, seat, origin, destination, quantity, amount }) => ({ category, name, seat, origin, destination, quantity, amount: fromCents(toCents(amount) * quantity) }))
  : addOnsOf(facts).map(({ kind, value, currency, amount, esim }) => ({ category: kind, name: esim?.name ?? `${currency} ${value}`, seat: null, origin: null, destination: null, quantity: 1, amount }));

const sumsOf = (amounts: readonly Sum[]): Sum[] => {
  const cents = new Map<string, number>();
  for (const { currency, amount } of amounts) if (amount !== 0) cents.set(currency, (cents.get(currency) ?? 0) + toCents(amount));
  return [...cents].map(([currency, sum]) => ({ currency, amount: fromCents(sum) }));
};

/** One that was not delivered from a payment of its own was not charged, unless money is owed back for it. */
const isCharged = (checkout: Checkout, sale: ExtraSale): boolean =>
  sale.status !== "Failed" || checkout.extraRefunds.some(({ extraSaleId, withdrawnAt }) => extraSaleId === sale.id && !withdrawnAt);

/** Null while nobody knows whether the money was taken. */
function dueNow(checkout: Checkout, total: number): number | null {
  const payment = lastPayment(checkout);
  if (payment?.status === "OutcomeUnknown" || (payment?.status === "Processing" && checkout.status === "PaymentPending")) return null;
  return !hasPaid(payment) && ["AwaitingAcceptance", "ReadyForPayment", "PaymentPending"].includes(checkout.status) ? total : 0;
}

export function costsOf(checkout: Checkout) {
  const revision = currentRevision(checkout);
  const { transactionCurrency: currency, components, discount, total } = revision;
  const extras = components.flatMap(({ facts }) => itemsIn(facts));
  const fare = toCents(priceOf(revision)) - extras.reduce((sum, { amount }) => sum + toCents(amount), 0);
  const parts = components.map(({ breakdown }) => breakdown ?? null);
  const part = (name: "base" | "taxes" | "fees") => parts.reduce((sum, each) => sum + toCents(each?.[name] ?? 0), 0);
  const [base, taxes, fees] = [part("base"), part("taxes"), part("fees")];
  // The supplier's parts are only shown when they are those of this very price.
  const isSplit = parts.every((each) => each !== null) && base + taxes + fees === fare;
  const later = checkout.extraSales.filter((sale) => !isPaidWithBooking(checkout, sale) && isCharged(checkout, sale));
  const refunds = [...checkout.refunds, ...checkout.extraRefunds.filter(({ withdrawnAt }) => !withdrawnAt)];
  const owed = refunds.filter(({ paidAt }) => !paidAt);
  return {
    currency,
    /** The fare or the stay, without extras. */
    price: fromCents(fare),
    /** What that is made of. Null when the supplier does not say. */
    base: isSplit ? fromCents(base) : null, taxes: isSplit ? fromCents(taxes) : null, fees: isSplit ? fromCents(fees) : null,
    extras, discount, /** Used for the discount. Null for a coupon, or without a discount. */ points: revision.points, total, atProperty: fromCents(components.reduce((sum, { facts }) => sum + collectedSum(facts), 0)),
    /** Bought after the booking, each in a payment of its own. */
    later: later.map(({ category, name, seat, origin, destination, quantity, amount, currency: own }) => ({ category, name, seat, origin, destination, quantity, amount, currency: own })),
    dueNow: dueNow(checkout, total),
    paid: sumsOf([...checkout.payments.filter((payment) => payment.isCollected && hasPaid(payment)), ...later]),
    refunded: sumsOf(refunds.map((refund) => ({ currency: refund.currency, amount: refund.paidAmount ?? 0 }))),
    refundOwed: sumsOf(owed.map((refund) => ({ currency: refund.currency, amount: refund.amount ?? 0 }))),
    /** Whether something more may come back, and nobody knows how much. */
    isRefundUnknown: owed.some(({ amount }) => amount === null),
  };
}
export type Costs = ReturnType<typeof costsOf>;

/** Every price that the booking has had, newest first, for staff. */
export const pricesOf = (checkout: Checkout) => checkout.revisions.toSorted((a, b) => b.number - a.number).map((revision) => ({
  number: revision.number, price: priceOf(revision), discount: revision.discount, total: revision.total, currency: revision.transactionCurrency,
  quotedAt: revision.resolvedAt, acceptedAt: checkout.acceptance?.revisionNumber === revision.number ? checkout.acceptance.acceptedAt : null,
}));
