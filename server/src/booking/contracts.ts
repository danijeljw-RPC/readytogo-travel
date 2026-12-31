import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type Checkout, currentRevision, isOpenToChange, priceOf, type Refund, refundedPayment, refundOf } from "./checkout.ts";
import { changedFacts } from "./itinerary.ts";
import type { PaymentSession } from "./payment.ts";
import { describe, type OfferFacts } from "../search/facts.ts";
import { fareOf } from "../search/terms.ts";
import { localDetail, wordsIn } from "../lib/words.ts";

export const createBody = z.strictObject({
  tripId: z.guid().toLowerCase(),
  offerIds: z.array(z.string()),
  travellerAssignments: z.array(z.strictObject({
    travellerId: z.guid().toLowerCase(), ageAtTravel: z.int().nullish(), offerId: z.string().nullish(),
  })),
});
export type CreateRequest = z.output<typeof createBody>;
export const acceptanceBody = z.strictObject({
  revisionNumber: z.int(), acceptedTotal: z.number(), currency: z.string(), termsHash: z.string(), policyVersion: z.string(),
});
export const returnBody = z.strictObject({ completionReference: z.string() });
/** Null takes the coupon off. */
export const couponBody = z.strictObject({ code: z.string().nullable() });
/** Null takes the points off. */
export const pointsBody = z.strictObject({ points: z.int().nullable() });
export const emptyBody = z.strictObject({});
/** The customer sends back the quoted refund, so a changed quote is shown again, never silently applied. */
export const cancellationBody = z.strictObject({ acceptedRefundAmount: z.number().nullish() });

/** A refund without who recorded it. */
export const refundResponse = (refund: Refund | undefined) => {
  if (!refund) return null;
  const { amount, fee, currency, isEstimate, createdAt, paidAmount, paidAt } = refund;
  return { amount, fee, currency, isEstimate, createdAt, paidAmount, paidAt };
};

/** A flight as separate details. Null for hotels, and for flights booked before those were kept. */
const flightOf = (facts: OfferFacts | null | undefined) => facts?.product !== "Flight" ? null : {
  carrierName: facts.carrier, carrierCode: facts.ways[0]![0]!.marketingCarrier, fare: fareOf(facts.terms),
  ways: facts.ways.map((way) => way.map((segment) => ({ ...segment, originName: segment.originName ?? null, destinationName: segment.destinationName ?? null }))),
};

/** The hotel, or the airline and route, as the booking stands now. */
export const titleOf = (checkout: Checkout, componentId: string): string => {
  const offerId = checkout.components.find(({ id }) => id === componentId)?.offerId;
  const booked = currentRevision(checkout).components.find((component) => component.offerId === offerId);
  const words = wordsIn(checkout.customerLocale);
  const detail = booked?.productDetail ?? "";
  return describe(words, changedFacts(checkout, componentId, booked?.facts) ?? booked?.facts, detail).title ?? localDetail(words, detail);
};

/** The checkout as customers see it. Supplier names, references and bindings are left out. */
export function toResponse(checkout: Checkout, paymentSession: PaymentSession | null = null, retryAfterSeconds: number | null = null) {
  const revision = currentRevision(checkout);
  const words = wordsIn(checkout.customerLocale);
  const itinerary = (componentId: string, offerId: string) => {
    const facts = changedFacts(checkout, componentId, revision.components.find((component) => component.offerId === offerId)?.facts);
    return facts && { ...describe(words, facts), flight: flightOf(facts) };
  };
  return {
    id: checkout.id, tripId: checkout.tripId, status: checkout.status as string,
    currentRevision: {
      number: revision.number, price: priceOf(revision), discount: revision.discount, couponCode: revision.couponCode, points: revision.points, total: revision.total, currency: revision.transactionCurrency,
      termsHash: revision.termsHash, expiresAt: revision.expiresAt,
      components: revision.components.map((component) => ({
        product: component.product, offerId: component.offerId, productDetail: localDetail(words, component.productDetail),
        ...describe(words, component.facts, component.productDetail), flight: flightOf(component.facts), minimumTotal: component.minimumTotal, currency: revision.transactionCurrency,
      })),
    },
    acceptance: checkout.acceptance,
    travellers: checkout.travellers.map(({ travellerId, givenName, familyName, isMinor, guardianAuthorityConfirmedAt, ageAtTravel }) =>
      ({ travellerId, givenName, familyName, isMinor, guardianAuthorityConfirmedAt, ageAtTravel })),
    components: checkout.components.map(({ id, product, offerId, status, failureCode }) => ({
      id, product, offerId, status, failureCode, refund: refundResponse(refundOf(checkout, id)), points: isOpenToChange(checkout) || currentRevision(checkout).points === null ? null : checkout.redemption,
      itinerary: itinerary(id, offerId),
    })),
    payments: checkout.payments.map((payment) => {
      const { id, amount, currency, failureCode } = payment;
      return { id, amount, currency, failureCode, ...refundedPayment(checkout, payment) };
    }),
    paymentSession, recoveryCaseCount: checkout.recoveryCases.length,
    createdAt: checkout.createdAt, updatedAt: checkout.updatedAt, expiresAt: checkout.expiresAt, retryAfterSeconds,
  };
}
export type CheckoutResponse = ReturnType<typeof toResponse>;

/** What a repeated request sees while the first one is still creating the checkout. */
export const creationPending = (tripId: string) => {
  const never = "0001-01-01T00:00:00.000Z";
  return {
    id: "00000000-0000-0000-0000-000000000000", tripId, status: "CreationPending",
    currentRevision: { number: 0, price: 0, discount: 0, couponCode: null, points: null, total: 0, currency: "", termsHash: "", expiresAt: never, components: [] },
    acceptance: null, travellers: [], components: [], payments: [], paymentSession: null, recoveryCaseCount: 0,
    createdAt: never, updatedAt: never, expiresAt: never, retryAfterSeconds: null,
  } satisfies CheckoutResponse;
};

export interface CheckoutResult {
  status: ContentfulStatusCode;
  value: CheckoutResponse | null;
  errorCode: string | null;
  retryAfterSeconds: number | null;
}
export const failure = (status: ContentfulStatusCode, errorCode: string): CheckoutResult =>
  ({ status, value: null, errorCode, retryAfterSeconds: null });
