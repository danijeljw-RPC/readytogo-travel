import type { CancellationRequest } from "./cancellations.ts";
import type { CheckedTrip } from "./itinerary.ts";
import { addOnsKey, addOnsOf, type HotelAddOn, type OfferFacts, type SelectedService } from "../search/facts.ts";
import type { Breakdown } from "../search/price.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";

// The rules of a checkout. Each function changes the checkout and returns null, or leaves it alone
// and returns the code of the rule that stopped it. Times are ISO strings in UTC.

export type Product = "Hotel" | "Flight" | "Experience";
export type CheckoutStatus =
  | "AwaitingAcceptance" | "ReadyForPayment" | "PaymentPending" | "BookingPending"
  | "Completed" | "Failed" | "RequiresSupport" | "Expired" | "Cancelled";
export type PaymentStatus =
  | "ActionRequired" | "Processing" | "Authorised" | "Captured" | "Failed" | "OutcomeUnknown" | "RefundRequired";
export type ComponentStatus =
  | "OfferSelected" | "PaymentPending" | "BookingPending" | "Confirmed" | "Failed"
  | "RefundRequired" | "RequiresSupport" | "Cancelled" | "Completed";

/** An offer as the supplier last confirmed it. */
export interface CheckoutOffer {
  product: Product;
  offerId: string;
  providerBinding: string;
  productDetail: string;
  facts?: OfferFacts | null;
  minimumTotal: number;
  /** The supplier's own, of the minimum total. The customer accepts the total, so a change to this alone needs no new acceptance. */
  breakdown?: Breakdown | null;
  currency: string;
  termsHash: string;
  providerRevision: string;
  expiresAt: string;
}
export type RevisionComponent = Omit<CheckoutOffer, "currency"> & { id: string; resolvedAt: string };
/** A coupon, or the member's own points, and what it takes off one price. */
export interface CouponDiscount { couponId: string; code: string; amount: number }
export interface PointsDiscount { points: number; pointsPerAud: number; amount: number }
export type Discount = CouponDiscount | PointsDiscount;
export interface Revision {
  id: string;
  number: number;
  /** What the customer pays: the price less the discount. */
  total: number;
  couponId: string | null;
  /** Kept with the coupon, not with the revision. */
  couponCode: string | null;
  /** The points used instead of a coupon, and their value when they were chosen. */
  points: number | null;
  pointsPerAud: number | null;
  /** Zero without a coupon or points. */
  discount: number;
  transactionCurrency: string;
  termsHash: string;
  expiresAt: string;
  resolvedAt: string;
  components: RevisionComponent[];
}
export interface Acceptance {
  revisionNumber: number;
  acceptedTotal: number;
  currency: string;
  termsHash: string;
  policyVersion: string;
  acceptedAt: string;
}
export interface TravellerSnapshot {
  id: string;
  offerId: string;
  travellerId: string;
  givenName: string;
  familyName: string;
  isMinor: boolean;
  guardianAuthorityConfirmedAt: string | null;
  ageAtTravel: number | null;
  /** Null for flights, and for stays booked before customers were asked. */
  roomNumber: number | null;
  /** Whose name the hotel gets for the room. */
  isLead: boolean;
}
export interface Component {
  id: string;
  product: Product;
  offerId: string;
  providerBinding: string;
  status: ComponentStatus;
  providerBookingReference: string | null;
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
  currentCanonicalHash: string | null;
  currentVersionNumber: number;
  lastReconciledAt: string | null;
  nextDepartureAt: string | null;
  /** The customer wants an email before the free cancellation ends. */
  remindsOfDeadline: boolean;
}
export interface Payment {
  id: string;
  provider: string;
  providerPaymentReference: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  providerReturnReference: string | null;
  failureCode: string | null;
  /** False when the supplier has no payment form, so confirming takes no money from the customer. */
  isCollected: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface RecoveryCase {
  id: string;
  componentBookingId: string | null;
  dedupeKey: string;
  reason: string;
  createdAt: string;
  /** When staff dealt with it. The same problem after that is a new case. */
  resolvedAt: string | null;
}
/** What a customer is owed for a booking that stopped after they paid. */
export interface Refund {
  id: string;
  componentBookingId: string;
  /** Null while the supplier has not said. */
  amount: number | null;
  fee: number | null;
  currency: string;
  isEstimate: boolean;
  createdAt: string;
  paidAmount: number | null;
  paidBy: string | null;
  paidAt: string | null;
}
export type ExtraStatus = "Waiting" | "Confirmed" | "Failed";
/** A seat or bag for one traveller on one flight that was paid for with a booking. */
export interface ExtraSale {
  id: string;
  componentBookingId: string;
  /** The same however often the sale is saved. */
  requestKey: string;
  paymentReference: string;
  travellerId: string;
  passengerIndex: number;
  extraId: string;
  category: string;
  name: string;
  seat: string | null;
  origin: string | null;
  destination: string | null;
  quantity: number;
  /** For all of them together. */
  amount: number;
  currency: string;
  status: ExtraStatus;
  createdAt: string;
  updatedAt: string;
}
/** What is owed for one that was not delivered. */
export interface ExtraRefund {
  id: string;
  extraSaleId: string;
  /** Null while nobody knows. */
  amount: number | null;
  currency: string;
  createdAt: string;
  withdrawnAt: string | null;
  paidAmount: number | null;
  paidBy: string | null;
  paidAt: string | null;
}
export interface ExtraEvent { id: string; extraSaleId: string; status: ExtraStatus; supplierStatus: string | null; actor: string; createdAt: string }
/** Points that paid for part of a booking, and what they were worth in AUD. */
export interface UsedPoints {
  used: number; value: number;
  /** How many have gone back, and whether some are still on their way. */
  returned: number; isReturning: boolean;
}
export interface Checkout {
  id: string;
  customerId: string;
  tripId: string;
  status: CheckoutStatus;
  customerLocale: string;
  notificationTimeZoneId: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  /** Oldest first. */
  revisions: Revision[];
  acceptance: Acceptance | null;
  travellers: TravellerSnapshot[];
  components: Component[];
  /** Oldest first. */
  payments: Payment[];
  recoveryCases: RecoveryCase[];
  refunds: Refund[];
  extraSales: ExtraSale[];
  extraRefunds: ExtraRefund[];
  /** Only the new ones, to be saved with the checkout. */
  extraEvents: ExtraEvent[];
  /** How the supplier describes each booking, once it has been checked. Only read here. */
  trips: CheckedTrip[];
  /** What came of the points of the newest payment attempt that held some. Only read here. */
  redemption: UsedPoints | null;
  /** What the customer asked to cancel. Only read here. */
  cancellations: { componentId: string; request: CancellationRequest }[];
}

/** What a supplier says about a payment. */
export interface PaymentReport {
  status: Exclude<PaymentStatus, "RefundRequired">;
  returnReference: string | null;
  errorCode: string | null;
}
/** What a supplier says about a booking attempt. */
export interface BookingReport {
  status: "Confirmed" | "Pending" | "Failed" | "Unknown";
  reference: string | null;
  errorCode: string | null;
  /** Set when the supplier cancelled the payment with its refusal. */
  isPaymentCancelled?: boolean;
}
/** What became of the money of a booking that was not made. Only a payment that was taken is owed back. */
export type PaymentFate = "Taken" | "NotTaken" | "Unknown";
export type RetrievedStatus = "Pending" | "Confirmed" | "Cancelled" | "Failed" | "Completed";

export const acceptancePolicy = "checkout-v1";
const maximumCents = 999_999_999_999_999;
const productOrder: Product[] = ["Hotel", "Flight", "Experience"];
const byProduct = (a: { product: Product }, b: { product: Product }) => productOrder.indexOf(a.product) - productOrder.indexOf(b.product);

export const currentRevision = (checkout: Checkout): Revision => checkout.revisions.reduce((a, b) => (b.number > a.number ? b : a));
/** The price before any discount. */
export const priceOf = ({ total, discount }: Revision): number => fromCents(toCents(total) + toCents(discount));
/** The offers behind a revision, as they were accepted. */
export const offersOf = ({ components, transactionCurrency }: Revision): CheckoutOffer[] =>
  components.map(({ id: _, resolvedAt: __, ...offer }) => ({ ...offer, currency: transactionCurrency }));
/** An offer with what is sold beside it. Its conditions are then others too, because none of that is refundable. Takes an offer that has none yet. */
export function withAddOns(offer: CheckoutOffer, addOns: readonly HotelAddOn[]): CheckoutOffer {
  if (addOns.length === 0 || offer.facts?.product !== "Hotel") return offer;
  const facts = { ...offer.facts, addOns: [...addOns] };
  return {
    ...offer, facts, breakdown: breakdownWith(offer.breakdown ?? null, facts), minimumTotal: fromCents(toCents(offer.minimumTotal) + addOnCents(addOns)),
    termsHash: sha256Hex(`${offer.termsHash}|non-refundable|${addOnsKey(addOns)}`).toUpperCase(),
  };
}
/** The breakdown of a stay, with what is sold beside it. */
export const breakdownWith = (breakdown: Breakdown | null, facts: OfferFacts | null | undefined): Breakdown | null =>
  (breakdown && addOnsOf(facts).length > 0 ? { ...breakdown, addOns: addOnsTotal(facts) } : breakdown);
const addOnCents = (addOns: readonly HotelAddOn[]): number => addOns.reduce((sum, { amount }) => sum + toCents(amount), 0);
/** What the eSIM and rides in the price of a booking cost. */
export const addOnsTotal = (facts: OfferFacts | null | undefined): number => fromCents(addOnCents(addOnsOf(facts)));

/** Whether its price, its coupon or its points may still change. */
export const isOpenToChange = ({ status }: Checkout): boolean => status === "AwaitingAcceptance" || status === "ReadyForPayment";
/** Whether points were ever on it, so that some may be held for it. */
export const usesPoints = ({ revisions }: Checkout): boolean => revisions.some(({ points }) => points !== null);
export const lastPayment = (checkout: Checkout): Payment | undefined => checkout.payments.at(-1);
export const isPaid = (payment: Payment | undefined): boolean => payment?.status === "Authorised" || payment?.status === "Captured";
/** Whether we hold the customer's money, including any we have to give back. */
export const hasPaid = (payment: Payment | undefined): boolean => isPaid(payment) || payment?.status === "RefundRequired";

export function createCheckout(
  owner: { customerId: string; tripId: string; locale: string },
  offers: readonly CheckoutOffer[], travellers: readonly Omit<TravellerSnapshot, "id">[], now: Date,
): { ok: true; checkout: Checkout } | { ok: false; code: string } {
  const at = now.toISOString();
  const people = new Set(travellers.map((traveller) => `${traveller.offerId} ${traveller.travellerId}`));
  const code = !validComposition(offers) ? "invalid_checkout_composition"
    : travellers.length === 0 || people.size !== travellers.length
      || offers.some((offer) => travellers.every((traveller) => traveller.offerId !== offer.offerId)) ? "invalid_checkout_travellers"
    : offers.some((offer) => offer.expiresAt <= at) ? "checkout_offer_expired"
    : moneyError(offers);
  if (code) return { ok: false, code };
  const revision = createRevision(1, offers, null, now);
  return {
    ok: true,
    checkout: {
      id: uuidv7(now), customerId: owner.customerId, tripId: owner.tripId, status: "AwaitingAcceptance",
      customerLocale: owner.locale, notificationTimeZoneId: "Australia/Sydney",
      createdAt: at, updatedAt: at, expiresAt: revision.expiresAt, revisions: [revision], acceptance: null,
      travellers: travellers.map((traveller) => ({ ...traveller, id: uuidv7(now) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
      components: revision.components.map((component) => ({
        id: uuidv7(now), product: component.product, offerId: component.offerId, providerBinding: component.providerBinding,
        status: "OfferSelected", providerBookingReference: null, failureCode: null, createdAt: at, updatedAt: at,
        currentCanonicalHash: null, currentVersionNumber: 0, lastReconciledAt: null, nextDepartureAt: null, remindsOfDeadline: false,
      })),
      payments: [], recoveryCases: [], refunds: [], extraSales: [], extraRefunds: [], extraEvents: [], trips: [], redemption: null, cancellations: [],
    },
  };
}

/** Any change to what the customer accepted makes a new revision that must be accepted again. Without a discount, a coupon or points are dropped. */
export function repriceCheckout(checkout: Checkout, offers: readonly CheckoutOffer[], now: Date, discount: Discount | null = null): string | null {
  if (!isOpenToChange(checkout)) return "checkout_cannot_be_repriced";
  const code = validComposition(offers) ? moneyError(offers) : "invalid_checkout_composition";
  if (code) return code;
  if (offers.some((offer) => offer.expiresAt <= now.toISOString())) return "checkout_offer_expired";
  revise(checkout, offers, discount, now);
  return null;
}

/** Seats or bags were changed while it was held, so its price is the one that is held and nothing else may change it. */
export const isPriceHeld = (checkout: Checkout): boolean => currentRevision(checkout).components.some(({ facts }) => facts?.product === "Flight" && facts.services !== undefined);

/** A held flight has other seats or bags, and so another total and another payment. The customer accepts it again, and the payment before can no longer be made. */
export function replaceHeldPrice(
  checkout: Checkout, held: { total: number; currency: string; breakdown: Breakdown | null; services: SelectedService[]; expiresAt: string }, now: Date,
): void {
  const current = currentRevision(checkout);
  const offers = offersOf(current).map((offer) => ({
    ...offer, minimumTotal: held.total, currency: held.currency, breakdown: held.breakdown, expiresAt: held.expiresAt,
    ...(offer.facts?.product === "Flight" ? { facts: { ...offer.facts, services: held.services } } : {}),
  }));
  const revision = createRevision(current.number + 1, offers, null, now);
  checkout.revisions.push(revision);
  checkout.expiresAt = revision.expiresAt;
  checkout.acceptance = null;
  const payment = lastPayment(checkout);
  if (checkout.status === "PaymentPending" && payment) {
    payment.failureCode = "payment_replaced";
    move(payment, "Failed", now);
    for (const component of checkout.components) move(component, "OfferSelected", now);
  }
  move(checkout, "AwaitingAcceptance", now);
}

/** Puts a coupon or points on the price as it stands, or takes them off with null. */
export function changeDiscount(checkout: Checkout, discount: Discount | null, now: Date): string | null {
  if (!isOpenToChange(checkout)) return "discount_change_not_allowed";
  revise(checkout, offersOf(currentRevision(checkout)), discount, now);
  return null;
}

function revise(checkout: Checkout, offers: readonly CheckoutOffer[], discount: Discount | null, now: Date): void {
  const current = currentRevision(checkout);
  const candidate = createRevision(current.number + 1, offers, discount, now);
  if (essence(candidate) === essence(current)) {
    // Nothing to accept again. How long it stands and whether a document may be given are taken over all the same.
    for (const component of current.components) {
      const { expiresAt, facts } = candidate.components.find(({ offerId }) => offerId === component.offerId)!;
      component.expiresAt = expiresAt;
      if (component.facts?.product === "Flight" && facts?.product === "Flight" && facts.passengers) component.facts = { ...component.facts, passengers: facts.passengers };
      // What the organiser asks is nothing to agree to.
      if (component.facts?.product === "Experience" && facts?.product === "Experience") component.facts = { ...component.facts, questions: facts.questions };
    }
    current.expiresAt = candidate.expiresAt;
    checkout.expiresAt = candidate.expiresAt;
    return;
  }
  checkout.revisions.push(candidate);
  checkout.expiresAt = candidate.expiresAt;
  checkout.acceptance = null;
  move(checkout, "AwaitingAcceptance", now);
}

export type AcceptanceRequest = Omit<Acceptance, "acceptedAt">;
export const isSameAcceptance = (accepted: Acceptance | null, request: AcceptanceRequest): boolean =>
  accepted !== null && accepted.revisionNumber === request.revisionNumber && accepted.acceptedTotal === request.acceptedTotal
  && accepted.currency === request.currency && accepted.termsHash === request.termsHash && accepted.policyVersion === request.policyVersion;

export function acceptRevision(checkout: Checkout, request: AcceptanceRequest, now: Date): string | null {
  if (checkout.status !== "AwaitingAcceptance") return "checkout_not_awaiting_acceptance";
  const { number, total, transactionCurrency, termsHash } = currentRevision(checkout);
  const offered: Acceptance = {
    revisionNumber: number, acceptedTotal: total, currency: transactionCurrency, termsHash,
    policyVersion: acceptancePolicy, acceptedAt: now.toISOString(),
  };
  if (!isSameAcceptance(offered, request)) return "checkout_acceptance_mismatch";
  if (now.toISOString() >= checkout.expiresAt) return "checkout_expired";
  checkout.acceptance = offered;
  move(checkout, "ReadyForPayment", now);
  return null;
}

export function beginPayment(checkout: Checkout, providerPaymentReference: string, isCollected: boolean, now: Date): string | null {
  if (checkout.status !== "ReadyForPayment" || !checkout.acceptance) return "checkout_not_ready_for_payment";
  const at = now.toISOString();
  if (at >= checkout.expiresAt) return "checkout_expired";
  const { total, transactionCurrency } = currentRevision(checkout);
  checkout.payments.push({
    id: uuidv7(now), provider: "hosted-payment", providerPaymentReference, amount: total, currency: transactionCurrency,
    status: "ActionRequired", providerReturnReference: null, failureCode: null, isCollected, createdAt: at, updatedAt: at,
  });
  for (const component of checkout.components) move(component, "PaymentPending", now);
  move(checkout, "PaymentPending", now);
  return null;
}

/** The customer gave up, or ran out of time. Only for a payment the supplier has just said was not made. */
export function dropPayment(checkout: Checkout, now: Date): string | null {
  if (checkout.status !== "PaymentPending" || lastPayment(checkout)?.status !== "ActionRequired") return "payment_not_pending";
  move(checkout, "Expired", now);
  return null;
}
export const isDropped = (checkout: Checkout): boolean => checkout.status === "Expired" && lastPayment(checkout)?.status === "ActionRequired";
/** They paid after all, in a window that was still open. They get what they paid for, unless their coupon has no use left or their points have gone back. */
export const restorePayment = (checkout: Checkout, now: Date): void => move(checkout, "PaymentPending", now);

const paymentSteps: Partial<Record<PaymentStatus, PaymentStatus[]>> = {
  ActionRequired: ["Processing", "Authorised", "Captured", "Failed", "OutcomeUnknown"],
  Processing: ["Authorised", "Captured", "Failed", "OutcomeUnknown"],
  Authorised: ["Captured", "OutcomeUnknown"],
};

export function recordPayment(checkout: Checkout, report: PaymentReport, now: Date): string | null {
  const payment = lastPayment(checkout);
  if (checkout.status !== "PaymentPending" || !payment) return "payment_not_pending";
  const unchanged = payment.status === "Processing" && report.status === "Processing"
    && payment.providerReturnReference === report.returnReference && payment.failureCode === report.errorCode;
  if (!unchanged) {
    if (!paymentSteps[payment.status]?.includes(report.status)) return "invalid_payment_transition";
    payment.providerReturnReference = report.returnReference;
    payment.failureCode = report.errorCode;
    move(payment, report.status, now);
  }
  move(checkout, payment.status === "Failed" ? "Failed" : payment.status === "OutcomeUnknown" ? "RequiresSupport" : "PaymentPending", now);
  return null;
}

export function beginBooking(checkout: Checkout, now: Date): string | null {
  if (checkout.status !== "PaymentPending" || !isPaid(lastPayment(checkout))) return "checkout_not_ready_for_booking";
  for (const component of checkout.components) move(component, "BookingPending", now);
  move(checkout, "BookingPending", now);
  return null;
}

/** The supplier found no completed payment. Nothing was charged, so the customer goes back to paying. */
export function reopenPayment(checkout: Checkout, now: Date): string | null {
  const payment = lastPayment(checkout);
  if (checkout.status !== "BookingPending" || payment?.status !== "Authorised" || checkout.components.length !== 1) {
    return "payment_cannot_be_reopened";
  }
  payment.providerReturnReference = null;
  payment.failureCode = "payment_not_completed";
  move(payment, "ActionRequired", now);
  move(checkout.components[0]!, "PaymentPending", now);
  move(checkout, "PaymentPending", now);
  return null;
}

/** Once the supplier has booked against an authorised payment, the money is taken. */
export function confirmPaymentCaptured(checkout: Checkout, now: Date): void {
  const payment = lastPayment(checkout);
  if (payment?.status !== "Authorised") return;
  payment.providerReturnReference ??= payment.providerPaymentReference;
  move(payment, "Captured", now);
}

export function recordBooking(checkout: Checkout, componentId: string, report: BookingReport, now: Date, fate: PaymentFate = "Unknown"): string | null {
  if (checkout.status !== "BookingPending") return "checkout_not_booking_pending";
  const component = checkout.components.find((item) => item.id === componentId);
  if (!component) return "component_booking_not_found";
  if (component.status !== "BookingPending") return "component_not_ready_for_booking";
  if (report.status === "Confirmed" && !report.reference?.trim()) return "booking_confirmation_reference_required";

  if (report.status === "Failed") {
    component.failureCode = report.errorCode ?? "booking_failed";
    move(component, "Failed", now);
  } else {
    component.providerBookingReference = report.reference;
    component.failureCode = report.status === "Unknown" ? "booking_outcome_unknown" : null;
    move(component, report.status === "Unknown" ? "RequiresSupport" : report.status === "Pending" ? "BookingPending" : "Confirmed", now);
  }

  const payment = lastPayment(checkout);
  const any = (status: ComponentStatus) => checkout.components.some((item) => item.status === status);
  const all = (status: ComponentStatus) => checkout.components.every((item) => item.status === status);
  const isOpen = () => payment !== undefined && (isPaid(payment) || payment.status === "OutcomeUnknown");
  // There is nothing to give back when no money was taken.
  if (all("Failed") && isOpen() && (!payment!.isCollected || fate === "NotTaken")) move(payment!, "Failed", now);
  if (any("Failed") && isOpen()) {
    const isTaken = fate === "Taken" || !payment!.isCollected;
    for (const item of checkout.components) {
      if (item.status !== "Failed") continue;
      move(item, "RefundRequired", now);
      if (isTaken) addRecoveryCase(checkout, item.id, "refund_required", now);
    }
    if (!isTaken) addRecoveryCase(checkout, null, unknownPayment, now);
    move(payment!, isTaken ? "RefundRequired" : "OutcomeUnknown", now);
    move(checkout, "RequiresSupport", now);
  } else if (any("RequiresSupport") || (any("Confirmed") && any("Failed"))) {
    move(checkout, "RequiresSupport", now);
  } else {
    move(checkout, all("Confirmed") ? "Completed" : all("Failed") ? "Failed" : "BookingPending", now);
  }
  return null;
}

/** The reason of a case about a payment that may or may not have been taken. */
export const unknownPayment = "payment_outcome_unknown";

/** The payment of a booking that was not made is known at last. False when there is nothing to settle, or a refund was already paid. */
export function recordPaymentFate(checkout: Checkout, fate: PaymentFate, now: Date): boolean {
  const payment = lastPayment(checkout);
  const stopped = checkout.components.filter(({ status }) => status === "RefundRequired");
  if (fate === "Unknown" || payment?.status !== "OutcomeUnknown" || stopped.length === 0 || stopped.some(({ id }) => refundOf(checkout, id)?.paidAt)) return false;
  const isTaken = fate === "Taken";
  // One payment for two bookings may have been taken for the other one.
  if (!isTaken && stopped.length < checkout.components.length) return false;
  const currency = currentRevision(checkout).transactionCurrency;
  for (const component of stopped) {
    oweRefund(checkout, component.id, { amount: isTaken ? chargedFor(checkout, component.id) : 0, fee: null, currency, isEstimate: false }, now);
    if (isTaken) addRecoveryCase(checkout, component.id, "refund_required", now);
    else move(component, "Failed", now);
  }
  move(payment, isTaken ? "RefundRequired" : "Failed", now);
  move(checkout, isTaken ? "RequiresSupport" : "Failed", now);
  return true;
}

/** Bookings of which nobody knows whether they were made, and those never sent because nobody knows whether they were paid. */
export const inDoubt = (checkout: Checkout): Component[] => checkout.status !== "RequiresSupport" ? [] : checkout.components.filter((component) =>
  component.providerBookingReference === null && (component.status === "RequiresSupport" || isNeverSent(checkout, component)));
export const isNeverSent = (checkout: Checkout, { status }: Component): boolean => status === "PaymentPending" && lastPayment(checkout)?.status === "OutcomeUnknown";

/** What staff recorded of a booking that the supplier may still have. */
export const notMade = "booking_not_made";
export const isRecordedAsNotMade = ({ status, failureCode, providerBookingReference }: Component): boolean =>
  failureCode === notMade && providerBookingReference !== null && (status === "Failed" || status === "RefundRequired");

/** Records an outcome at last for a booking that nobody was sure of, or that its supplier never confirmed. */
export function endDoubt(checkout: Checkout, component: Component, report: BookingReport, now: Date, fate?: PaymentFate): string | null {
  move(component, "BookingPending", now);
  move(checkout, "BookingPending", now);
  const code = recordBooking(checkout, component.id, report, now, fate);
  if (code === null && report.status === "Confirmed") confirmPaymentCaptured(checkout, now);
  return code;
}

/** A booking whose outcome was unknown turned out to be made. */
export function recordFoundBooking(checkout: Checkout, componentId: string, report: BookingReport, now: Date): string | null {
  const component = checkout.components.find((item) => item.id === componentId);
  if (checkout.status !== "RequiresSupport" || component?.status !== "RequiresSupport" || component.providerBookingReference) return "booking_not_in_doubt";
  return endDoubt(checkout, component, report, now);
}

const isGone = (status: RetrievedStatus): boolean => status === "Failed" || status === "Cancelled";
const isUnconfirmed = ({ status }: Component): boolean => status === "BookingPending" || status === "RequiresSupport";
/** Whether the supplier has now ended a booking that was never made. What became of its payment has to be asked then. One cancelled with charges was made. */
export const endsUnconfirmed = (component: Component, found: RetrievedStatus, isCharged = false): boolean => isGone(found) && !isCharged && isUnconfirmed(component);

/** Applies what a later check with the supplier found. The fate is that of the payment, for a booking that was never confirmed. */
export function applyRetrievedStatus(
  checkout: Checkout, component: Component, status: RetrievedStatus, now: Date, { fate, isCharged = false }: { fate?: PaymentFate | undefined; isCharged?: boolean | undefined } = {},
): void {
  if (endsUnconfirmed(component, status, isCharged)) {
    endDoubt(checkout, component, { status: "Failed", reference: component.providerBookingReference, errorCode: "supplier_booking_not_active" }, now, fate);
    return;
  }
  // It has ended before, and its payment is dealt with.
  if (isGone(status) && (component.status === "Failed" || component.status === "RefundRequired")) return;
  if (isCharged) confirmPaymentCaptured(checkout, now);
  // A supplier still working on a change does not undo a booking it already confirmed.
  const keeps = status === "Pending" && (component.status === "Confirmed" || component.status === "Completed");
  move(component, keeps ? component.status : status === "Pending" ? "BookingPending" : status, now);
  const statuses = checkout.components.map((item) => item.status);
  const problem = statuses.some((item) => ["Cancelled", "Failed", "RefundRequired", "RequiresSupport"].includes(item));
  // A cancellation the customer asked for stays cancelled when the supplier confirms it.
  const next = checkout.status === "Cancelled" && statuses.every((item) => item === "Cancelled") ? "Cancelled"
    : problem ? "RequiresSupport"
    : statuses.every((item) => item === "Confirmed" || item === "Completed") ? "Completed" : "BookingPending";
  move(checkout, next, now);
}

export function recordCancellation(checkout: Checkout, component: Component, now: Date): void {
  move(component, "Cancelled", now);
  move(checkout, checkout.components.every((item) => item.status === "Cancelled") ? "Cancelled" : checkout.status, now);
}

/** One refund for each booking. What is owed can change until it is paid. */
export function oweRefund(
  checkout: Checkout, componentBookingId: string, owed: Pick<Refund, "amount" | "fee" | "currency" | "isEstimate">, now: Date,
): void {
  const known = refundOf(checkout, componentBookingId);
  if (known?.paidAt) return;
  if (known) Object.assign(known, owed);
  else {
    checkout.refunds.push({
      id: uuidv7(now), componentBookingId, ...owed, createdAt: now.toISOString(), paidAmount: null, paidBy: null, paidAt: null,
    });
  }
}
export const refundOf = (checkout: Checkout, componentBookingId: string): Refund | undefined =>
  checkout.refunds.find((refund) => refund.componentBookingId === componentBookingId);

/** What the customer paid for one booking. A discount only ever comes with a single booking, so all of it is that one's. */
export function chargedFor(checkout: Checkout, componentId: string): number {
  const { components, discount } = currentRevision(checkout);
  const { offerId } = checkout.components.find((item) => item.id === componentId)!;
  const price = components.find((item) => item.offerId === offerId)?.minimumTotal ?? 0;
  return fromCents(Math.max(toCents(price) - toCents(discount), 0));
}

/** Whether a seat or bag was paid for with the booking, and not in a payment of its own later. */
export const isPaidWithBooking = (checkout: Checkout, { paymentReference }: Pick<ExtraSale, "paymentReference">): boolean => paymentReference === lastPayment(checkout)?.providerPaymentReference;
const soldWithBooking = (checkout: Checkout, { extraSaleId }: ExtraRefund): ExtraSale | undefined => checkout.extraSales.find((sale) => sale.id === extraSaleId && isPaidWithBooking(checkout, sale));
/** What is owed or was paid back for single seats and bags that were part of the price of a booking. In cents. */
const extraRefundCents = (checkout: Checkout, componentId: string, isPaidOnly: boolean): number => checkout.extraRefunds.reduce((sum, refund) =>
  (refund.withdrawnAt || soldWithBooking(checkout, refund)?.componentBookingId !== componentId ? sum : sum + toCents(refund.paidAmount ?? (isPaidOnly ? 0 : refund.amount ?? 0))), 0);
/** What was charged for a booking without what goes back for single seats and bags anyway. */
export const chargedWithoutExtraRefunds = (checkout: Checkout, componentId: string): number =>
  fromCents(Math.max(toCents(chargedFor(checkout, componentId)) - extraRefundCents(checkout, componentId, false), 0));
/** What the refund of a booking, owed or paid, leaves for another seat or bag that was not delivered. */
export function leftForExtras(checkout: Checkout, componentId: string): number {
  const refund = refundOf(checkout, componentId);
  return fromCents(Math.max(toCents(chargedWithoutExtraRefunds(checkout, componentId)) - toCents(refund?.paidAmount ?? refund?.amount ?? 0), 0));
}
/** What was charged for a booking and has not gone back yet. Nobody is ever paid back more. */
export const refundableLeft = (checkout: Checkout, componentId: string): number =>
  fromCents(Math.max(toCents(chargedFor(checkout, componentId)) - toCents(refundOf(checkout, componentId)?.paidAmount ?? 0) - extraRefundCents(checkout, componentId, true), 0));

/** Records money already sent back. It never moves any. */
export function recordRefundPaid(checkout: Checkout, componentBookingId: string, amount: number, paidBy: string, now: Date): string | null {
  const refund = refundOf(checkout, componentBookingId);
  if (!refund || refund.amount === 0) return "refund_not_owed";
  if (refund.paidAt) return "refund_already_paid";
  const isTooMuch = refund.currency === currentRevision(checkout).transactionCurrency && toCents(amount) > toCents(chargedWithoutExtraRefunds(checkout, componentBookingId));
  // Nothing at all may have come back when nobody knew how much would.
  const isEnough = amount > 0 || (amount === 0 && (refund.amount === null || refund.isEstimate));
  if (!isEnough || fromCents(toCents(amount)) !== amount || isTooMuch) return "refund_amount_invalid";
  Object.assign(refund, { paidAmount: amount, paidBy, paidAt: now.toISOString() });
  move(checkout, checkout.status, now);
  return null;
}

/** A payment as people see it, with what has gone back to the customer. */
export function refundedPayment(checkout: Checkout, payment: Payment): { status: PaymentStatus | "PartlyRefunded" | "Refunded"; refundedAmount: number } {
  const cents = payment !== lastPayment(checkout) ? 0
    : [...checkout.refunds, ...checkout.extraRefunds.filter((refund) => soldWithBooking(checkout, refund))].reduce((sum, refund) => sum + (refund.currency === payment.currency ? toCents(refund.paidAmount ?? 0) : 0), 0);
  const status = cents === 0 ? payment.status : cents >= toCents(payment.amount) ? "Refunded" : "PartlyRefunded";
  return { status, refundedAmount: fromCents(cents) };
}

/** Opens a problem case for staff, once per reason. A confirmed booking stays confirmed. */
export function openRecoveryCase(checkout: Checkout, componentBookingId: string | null, reason: string, now: Date): void {
  if (checkout.status === "Completed" || checkout.status === "Expired") return;
  if (!addRecoveryCase(checkout, componentBookingId, reason, now)) return;
  const component = checkout.components.find((item) => item.id === componentBookingId);
  if (component && component.status !== "Confirmed") {
    component.failureCode = reason;
    move(component, "RequiresSupport", now);
  }
  move(checkout, "RequiresSupport", now);
}

/** Returns false when staff already have this case open. */
function addRecoveryCase(checkout: Checkout, componentBookingId: string | null, reason: string, now: Date): boolean {
  if (checkout.recoveryCases.some((item) => !item.resolvedAt && item.componentBookingId === componentBookingId && item.reason === reason)) return false;
  checkout.recoveryCases.push({
    id: uuidv7(now), componentBookingId, reason, createdAt: now.toISOString(), resolvedAt: null,
    dedupeKey: componentBookingId?.replaceAll("-", "") ?? "payment",
  });
  return true;
}

function move<S>(item: { status: S; updatedAt: string }, status: S, now: Date): void {
  item.status = status;
  item.updatedAt = now.toISOString();
}

const validComposition = (offers: readonly CheckoutOffer[]): boolean =>
  offers.length >= 1 && offers.length <= 2 && new Set(offers.map((offer) => offer.product)).size === offers.length;

const moneyError = (offers: readonly CheckoutOffer[]): string | null => {
  if (new Set(offers.map((offer) => offer.currency)).size !== 1) return "checkout_currency_mismatch";
  const cents = offers.map((offer) => toCents(offer.minimumTotal));
  const exact = offers.every((offer, index) => cents[index]! > 0 && fromCents(cents[index]!) === offer.minimumTotal);
  return exact && cents.reduce((a, b) => a + b, 0) <= maximumCents ? null : "checkout_price_invalid";
};

function createRevision(number: number, offers: readonly CheckoutOffer[], discount: Discount | null, now: Date): Revision {
  const resolvedAt = now.toISOString();
  const coupon = discount && "couponId" in discount ? discount : null;
  const spent = discount && "points" in discount ? discount : null;
  const components = offers.toSorted(byProduct).map(({ currency: _, ...offer }) => ({ id: uuidv7(now), ...offer, facts: offer.facts ?? null, breakdown: offer.breakdown ?? null, resolvedAt }));
  return {
    id: uuidv7(now), number, components, resolvedAt,
    total: fromCents(components.reduce((sum, component) => sum + toCents(component.minimumTotal), 0) - toCents(discount?.amount ?? 0)),
    couponId: coupon?.couponId ?? null, couponCode: coupon?.code ?? null, points: spent?.points ?? null, pointsPerAud: spent?.pointsPerAud ?? null, discount: discount?.amount ?? 0,
    transactionCurrency: offers[0]!.currency,
    termsHash: sha256Hex(components.map((component) => component.termsHash).join("|")).toUpperCase(),
    expiresAt: components.map((component) => component.expiresAt).sort()[0]!,
  };
}

/** Every flight and its times. The sentence about an offer names only the first of each way. */
const flightsOf = (facts: OfferFacts | null | undefined): string[][] => facts?.product !== "Flight" ? [] : facts.ways.map((way) =>
  way.map(({ marketingCarrier, flightNumber, origin, destination, departure, arrival }) => [marketingCarrier + flightNumber, origin, destination, departure, arrival].join(" ")));

/** What the airline insists on. That it may want a document, or wants none, is nothing to agree to. */
const rulesOf = (facts: OfferFacts | null | undefined): string[][] => {
  const rules = facts?.product === "Flight" ? facts.passengers : undefined;
  return [rules?.document === "Required" ? rules.documentTypes : [], rules?.nationalities ?? []];
};

/** What an experience is, apart from its name and start, which are in the sentence about the offer. */
const experienceOf = (facts: OfferFacts | null | undefined) => facts?.product !== "Experience" ? [] :
  [facts.duration, facts.meetingPoint, facts.participants.map(({ category, name, count, minAge, maxAge }) => [category, name, count, minAge, maxAge])];

/** Everything the customer agreed to, for comparing two revisions. How long an offer stands is not part of it. */
const essence = (revision: Revision): string => JSON.stringify([
  revision.total, revision.transactionCurrency, revision.couponId, revision.points, revision.discount,
  ...revision.components.toSorted(byProduct).map((component) => [
    component.product, component.offerId, component.providerBinding, component.productDetail, component.minimumTotal,
    component.providerRevision, component.termsHash, flightsOf(component.facts), rulesOf(component.facts), component.facts?.product === "Flight" ? component.facts.services ?? [] : [], experienceOf(component.facts),
  ]),
]);
