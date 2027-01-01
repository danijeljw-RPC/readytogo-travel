import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type Checkout, type Component, currentRevision, isOpenToChange, priceOf, type Refund, refundedPayment, refundOf } from "./checkout.ts";
import { arrivalSum, type Costs, costsOf } from "./costs.ts";
import { deadlineOf, remindAt } from "./deadline-reminders.ts";
import { changedFacts } from "./itinerary.ts";
import type { PaymentSession } from "./payment.ts";
import { extraSalesOf } from "./extra-sales.ts";
import { lastAccepted } from "./cancellations.ts";
import { isUnfinished } from "./unfinished-cancellations.ts";
import { addOnsOf, describe, type OfferFacts } from "../search/facts.ts";
import { fareOf } from "../search/terms.ts";
import { localDetail, type Words, wordsFor } from "../lib/words.ts";

export const createBody = z.strictObject({
  tripId: z.guid().toLowerCase(),
  offerIds: z.array(z.string()),
  travellerAssignments: z.array(z.strictObject({
    travellerId: z.guid().toLowerCase(), ageAtTravel: z.int().nullish(), offerId: z.string().nullish(), roomNumber: z.int().nullish(), isLead: z.boolean().nullish(),
  })),
  /** The booked stay that this one should take the place of. */
  replacesComponentId: z.guid().toLowerCase().nullish(),
});
const whole = z.string().regex(/^\d{1,2}$/).transform(Number);
/** In an address, because it only asks. Ages are written as "4,9". */
export const stayChangeQuery = z.strictObject({
  checkIn: z.iso.date(), checkOut: z.iso.date(), adults: whole, rooms: whole,
  childAges: z.string().regex(/^(\d{1,2}(,\d{1,2})*)?$/).default("").transform((ages) => (ages ? ages.split(",").map(Number) : [])),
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
export const reminderBody = z.strictObject({ isOn: z.boolean() });
export const cancellationBody = z.strictObject({ acceptedRefundAmount: z.number().nullish() });

/** A refund without who recorded it, for staff. */
export const refundResponse = (refund: Refund | undefined) => {
  if (!refund) return null;
  const { amount, fee, currency, isEstimate, createdAt, paidAmount, paidAt } = refund;
  return { amount, fee, currency, isEstimate, createdAt, paidAmount, paidAt };
};

/** What the customer gets back. Null when that is nothing. */
const customerRefund = (refund: Refund | undefined) => ((refund?.paidAmount ?? refund?.amount) === 0 ? null : refundResponse(refund));

/** A cancellation that the supplier has accepted and not finished, with the refund the customer agreed to. */
const cancellationOf = (checkout: Checkout, { id, status }: Pick<Component, "id" | "status">) => {
  const request = checkout.cancellations.find(({ componentId }) => componentId === id)?.request ?? null;
  if (!isUnfinished(status, request)) return null;
  const { requestedAt, refundAmount, cancellationFee, currency, isEstimate, pointsReturned = null } = lastAccepted(request);
  return { requestedAt, refundAmount, cancellationFee, currency: currency ?? currentRevision(checkout).transactionCurrency, isEstimate, pointsReturned };
};

/** When a booked stay can no longer be cancelled for free, and whether the customer is reminded of it. */
const reminderOf = (checkout: Checkout, component: Pick<Component, "id" | "offerId" | "status" | "remindsOfDeadline">) => {
  const deadline = deadlineOf(checkout, component);
  return deadline && { freeUntil: deadline.until.toISOString(), remindAt: remindAt(deadline.until).toISOString(), isOn: component.remindsOfDeadline };
};

/** What the customer has to fill in. What else the supplier said about the fare stays with us. */
const rulesShown = (facts: OfferFacts | null | undefined) => {
  if (facts?.product !== "Flight" || !facts.passengers) return null;
  const { document, documentTypes, nationalities } = facts.passengers;
  return { document, documentTypes, nationalities };
};

/** A flight as separate details. Null for hotels, and for flights booked before those were kept. */
const flightOf = (facts: OfferFacts | null | undefined) => facts?.product !== "Flight" ? null : {
  carrierName: facts.carrier, carrierCode: facts.ways[0]![0]!.marketingCarrier, fare: fareOf(facts.terms),
  ways: facts.ways.map((way) => way.map((segment) => ({ ...segment, originName: segment.originName ?? null, destinationName: segment.destinationName ?? null, operatedBy: segment.operatedBy ?? null, onboard: segment.onboard ?? null, cabin: segment.cabin ?? null, stopsAt: segment.stopsAt ?? [] }))),
};

/** An experience as separate details. Null for anything else. */
const experienceOf = (facts: OfferFacts | null | undefined) => {
  if (facts?.product !== "Experience") return null;
  const { title, option, startsAt, startsAtZoned, duration, meetingPoint, participants, questions } = facts;
  return { title, option, startsAt, startsAtZoned, duration, meetingPoint, participants: participants.map(({ name, count, minAge, maxAge }) => ({ name, count, minAge, maxAge })), questions };
};

/** The hotel, or the airline and route, as the booking stands now. */
export const titleOf = (checkout: Checkout, componentId: string, words: Words): string => {
  const offerId = checkout.components.find(({ id }) => id === componentId)?.offerId;
  const booked = currentRevision(checkout).components.find((component) => component.offerId === offerId);
  const detail = booked?.productDetail ?? "";
  return describe(words, changedFacts(checkout, componentId, booked?.facts) ?? booked?.facts, detail).title ?? localDetail(words, detail);
};

/**
 * The checkout as it stands, not worded yet: answers are kept for repeated requests, which may ask for another language.
 * Supplier names, references and bindings are left out.
 */
export function toResponse(checkout: Checkout, paymentSession: PaymentSession | null = null, retryAfterSeconds: number | null = null) {
  const revision = currentRevision(checkout);
  return {
    customerLocale: checkout.customerLocale, id: checkout.id, tripId: checkout.tripId, status: checkout.status as string,
    currentRevision: {
      number: revision.number, price: priceOf(revision), discount: revision.discount, couponCode: revision.couponCode, points: revision.points, total: revision.total, currency: revision.transactionCurrency,
      termsHash: revision.termsHash, expiresAt: revision.expiresAt,
      components: revision.components.map((component) => ({
        product: component.product, offerId: component.offerId, productDetail: component.productDetail,
        facts: component.facts ?? null, minimumTotal: component.minimumTotal, currency: revision.transactionCurrency,
      })),
    },
    acceptance: checkout.acceptance,
    travellers: checkout.travellers.map(({ travellerId, givenName, familyName, isMinor, guardianAuthorityConfirmedAt, ageAtTravel, roomNumber, isLead }) =>
      ({ travellerId, givenName, familyName, isMinor, guardianAuthorityConfirmedAt, ageAtTravel, roomNumber, isLead })),
    components: checkout.components.map(({ id, product, offerId, status, failureCode, remindsOfDeadline }) => ({
      id, product, offerId, status, failureCode, refund: customerRefund(refundOf(checkout, id)), extras: extraSalesOf(checkout, id), points: isOpenToChange(checkout) || currentRevision(checkout).points === null ? null : checkout.redemption,
      cancellation: cancellationOf(checkout, { id, status }), deadline: reminderOf(checkout, { id, offerId, status, remindsOfDeadline }),
      itinerary: changedFacts(checkout, id, revision.components.find((component) => component.offerId === offerId)?.facts),
    })),
    payments: checkout.payments.map((payment) => {
      const { id, amount, currency, failureCode } = payment;
      return { id, amount, currency, failureCode, ...refundedPayment(checkout, payment) };
    }),
    costs: costsOf(checkout), paymentSession, recoveryCaseCount: checkout.recoveryCases.length,
    createdAt: checkout.createdAt, updatedAt: checkout.updatedAt, expiresAt: checkout.expiresAt, retryAfterSeconds,
  };
}
export type CheckoutSnapshot = Omit<ReturnType<typeof toResponse>, "costs"> & { costs: Costs | null };

/** House rules can be long. They are marked instead of being a kind of their own, which apps from before would leave out. */
const sent = (words: Words, ...about: [facts: OfferFacts | null | undefined, detail?: string]) => {
  const { title, lines } = describe(words, ...about);
  return { title, lines: lines.map(({ kind, label, values }) => ({ kind: kind === "notes" ? "terms" : kind, label, values, isLong: kind === "notes" })) };
};

/** The seats and bags in the price, without the supplier's own IDs. Null for a stay. */
const extrasOf = (facts: OfferFacts | null | undefined) => facts?.product !== "Flight" ? null
  : (facts.services ?? []).map(({ serviceId: _, passengerIndex: __, ...service }) => service);

/** The checkout as customers see it, in the language their request asks for. */
export function worded({ customerLocale, ...checkout }: CheckoutSnapshot, headers: Headers) {
  const words = wordsFor(headers, customerLocale);
  return {
    // Missing from answers that were kept before it was part of them.
    ...checkout, costs: checkout.costs ?? null,
    currentRevision: {
      ...checkout.currentRevision,
      components: checkout.currentRevision.components.map((component) => {
        // Kept by a server that had already worded it.
        if (!("facts" in component)) return component as never;
        const { product, offerId, productDetail, facts, minimumTotal, currency } = component;
        return { product, offerId, productDetail: localDetail(words, productDetail), ...sent(words, facts, productDetail), flight: flightOf(facts), experience: experienceOf(facts), payAtProperty: arrivalSum(facts), addOns: addOnsOf(facts).map(({ kind, value, currency: own, amount }) => ({ kind, price: value, currency: own, amount })), passengerRules: rulesShown(facts), extras: extrasOf(facts), minimumTotal, currency };
      }),
    },
    components: checkout.components.map(({ itinerary, ...component }) => (
      // An answer that was kept before cancellations were part of it has none.
      { ...component, extras: component.extras ?? [], cancellation: component.cancellation ?? null, deadline: component.deadline ?? null, itinerary: itinerary && ("lines" in itinerary ? itinerary as never : { ...sent(words, itinerary), flight: flightOf(itinerary), experience: experienceOf(itinerary) }) })),
  };
}
export type CheckoutResponse = ReturnType<typeof worded>;

/** What a repeated request sees while the first one is still creating the checkout. */
export const creationPending = (tripId: string) => {
  const never = "0001-01-01T00:00:00.000Z";
  return {
    customerLocale: "en-AU", id: "00000000-0000-0000-0000-000000000000", tripId, status: "CreationPending",
    currentRevision: { number: 0, price: 0, discount: 0, couponCode: null, points: null, total: 0, currency: "", termsHash: "", expiresAt: never, components: [] },
    acceptance: null, travellers: [], components: [], payments: [], costs: null, paymentSession: null, recoveryCaseCount: 0,
    createdAt: never, updatedAt: never, expiresAt: never, retryAfterSeconds: null,
  } satisfies CheckoutSnapshot;
};

export interface CheckoutResult {
  status: ContentfulStatusCode;
  value: CheckoutSnapshot | null;
  errorCode: string | null;
  retryAfterSeconds: number | null;
}
export const failure = (status: ContentfulStatusCode, errorCode: string): CheckoutResult =>
  ({ status, value: null, errorCode, retryAfterSeconds: null });
