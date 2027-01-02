import type { ContentfulStatusCode } from "hono/utils/http-status";
import { resolveBookingContext, findActiveCustomer } from "../consumer/booking-context.ts";
import { checkCoupon, discountFor, findByEnteredCode, holdsUse, releaseUse, reportUnreleased, reserveUse } from "../coupons/apply.ts";
import { checkPoints, pointsFitting } from "../rewards/checkout-points.ts";
import { canComeBack, giveBack, type Hold, holdPoints, keepsPoints, makeVoucher, pointsForRefund, type Redemption, reportUnreturned, requireHeld, returnPointsOf } from "../rewards/redemptions.ts";
import { fingerprint, once } from "../lib/idempotency.ts";
import { wholeSecond } from "../lib/dates.ts";
import { uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { Problem } from "../lib/problem.ts";
import { describeFlight } from "../search/flights.ts";
import { findOffer, isOnSale, type IssuedOffer, type OfferParty, offerRevision, offerTermsHash, providerBinding, replaceOffer, resolveOffer } from "../search/offers.ts";
import { SupplierError } from "../suppliers/http.ts";
import { acceptCancellation, askCancellation, withdrawCancellation } from "./cancellations.ts";
import { addOnsOf, type HotelAddOn } from "../search/facts.ts";
import { type AddOnChoice, changeAddOns } from "./hotel-addons.ts";
import {
  breakdownWith, type AcceptanceRequest, acceptRevision, addOnsTotal, beginBooking, beginPayment, changeDiscount, chargedFor, chargedWithoutExtraRefunds,
  type Checkout, type CheckoutOffer, type Component, confirmPaymentCaptured, createCheckout, currentRevision, type Discount, dropPayment, isDropped,
  isOpenToChange, isPaid, isPriceHeld, isSameAcceptance, lastPayment, offersOf, openRecoveryCase, type Payment, priceOf, recordBooking,
  recordCancellation, recordPayment, reopenPayment, repriceCheckout, restorePayment, type Revision, withAddOns,
} from "./checkout.ts";
import { type CheckoutResult, type CreateRequest, creationPending, failure, toResponse } from "./contracts.ts";
import { enqueueCancellationRequested } from "./customer-messages.ts";
import { forgetArrivalNotes } from "./hotel-events.ts";
import { payHeld, settleServices } from "./flight-services.ts";
import { completed, type Reply, released, resultOf, settled, type Stored, waiting, waitingValue } from "./replies.ts";
import { allocateRooms } from "./rooms.ts";
import { forgetFlightRequests } from "./flight-requests.ts";
import { forgetStayRequests, remarksOf, stayRequestsOf } from "./stay-requests.ts";
import { createParty, type Party, type PaymentRequest } from "./party.ts";
import { numbersToSend } from "../loyalty/eligibility.ts";
import { type Choice, keepChoices, readChoices } from "../loyalty/memberships.ts";
import { keepBookOut } from "./hotel-events.ts";
import { type BookingServices, checkPayment, fateOf, type PaymentSession, preparePayment } from "./payment.ts";
import { claimOrder, detailRetentionMs, findPrebookByBooking, findPrebookByPayment, forgetOrder, latePaymentMs, markBooked, paymentOperation, type Prebook, readDetails, releaseOrder } from "./prebooks.ts";
import { StaleCheckout } from "./stale.ts";
import { enqueueCheck, loadCheckout, loadCheckouts, saveCheckout } from "./store.ts";
import { sellingNow } from "../search/selling.ts";
import { type CancellationQuote, type Execution, foundNow, logSupplierFailure, notBooked, notCancellable, supplierCheckout } from "./suppliers.ts";

/** Longer than any supplier may take to answer, so a second attempt never overlaps the first. */
const holdLeaseMs = 2.5 * 60_000;
/** With points, a voucher is made and perhaps looked for first, and may be switched off after it. */
const pointsLeaseMs = 5 * 60_000;
/** Duffel may take 130 seconds for each of the offer check, the order and the lookup. */
const bookLeaseMs = 7 * 60_000;

const compact = (id: string) => id.replaceAll("-", "");

/** Another customer's checkout looks exactly like one that does not exist. */
export async function findOwned(services: BookingServices, subject: string, checkoutId: string): Promise<Checkout | null> {
  const customer = await findActiveCustomer(services.db, subject);
  const checkout = customer && await loadCheckout(services.db, checkoutId);
  return checkout && checkout.customerId === customer.id ? checkout : null;
}

/** A trip's bookings, newest first. Prices that were only looked at are left out, so they can never crowd out a real booking. */
export async function listOwned(services: BookingServices, subject: string, tripId: string): Promise<Checkout[]> {
  const customer = await findActiveCustomer(services.db, subject);
  return customer
    ? loadCheckouts(services.db, `where s.customer_id = $1 and s.trip_id = $2 and s.status not in ('AwaitingAcceptance', 'ReadyForPayment', 'Expired')
        order by s.created_at desc, s.id desc limit 100`, [customer.id, tripId]) : [];
}

async function resolveCheckoutOffer(
  { db, suppliers, now }: BookingServices, offerId: string,
): Promise<{ ok: true; offer: CheckoutOffer; party: OfferParty } | { ok: false; status: 400 | 503; code: string }> {
  const found = await resolveOffer(db, await sellingNow(db, suppliers), now(), offerId);
  if (!found.ok) return { ok: false, status: found.code === "booking_capability_unavailable" ? 503 : 400, code: found.code };
  const { offer } = found;
  return {
    ok: true, party: offer.party,
    offer: {
      product: offer.product, offerId, providerBinding: providerBinding(offer), productDetail: offer.productDetail,
      facts: offer.facts ?? null,
      minimumTotal: offer.total, breakdown: offer.breakdown ?? null, currency: offer.currency, termsHash: offerTermsHash(offer), providerRevision: offerRevision(offer),
      expiresAt: new Date(offer.expiresAt).toISOString(),
    },
  };
}

/** Asks the supplier about a flight again, and keeps what it says now. Without an answer it throws a supplier error, and nothing has changed. */
async function verifyFlight({ db, suppliers }: BookingServices, offerId: string): Promise<void> {
  const offer = await findOffer(db, offerId);
  if (!offer) return;
  const found = await supplierCheckout(suppliers, offer.provider).verify?.(offer).catch((error: unknown) => {
    if (error instanceof SupplierError) logSupplierFailure(error);
    throw error;
  });
  if (!found) return;
  const { total, currency, terms, carrier, ways, passengers } = found;
  const isSamePrice = total === offer.total && currency === offer.currency;
  await replaceOffer(db, {
    ...offer, total, currency, terms, breakdown: found.breakdown ?? (isSamePrice ? offer.breakdown ?? null : null),
    productDetail: describeFlight(ways, terms), facts: { product: "Flight", carrier, ways, terms, passengers }, carrierCode: ways[0]![0]!.marketingCarrier,
    expiresAt: found.expiresAt ? wholeSecond(found.expiresAt).toISOString() : offer.expiresAt,
  });
}

/** What a supplier's refusal to check or hold an offer means for the customer. Neither takes money, so they may correct it and try again. */
function refusedOffer(checkout: Checkout | null, error: unknown): Reply {
  if (!(error instanceof SupplierError)) throw error;
  if (error.kind === "NotFound" || error.kind === "Conflict") return released(409, checkout, "checkout_offer_unavailable");
  return error.kind === "Rejected" ? released(400, checkout, "supplier_rejected_details") : released(502, checkout, "supplier_unavailable");
}

/** A voucher would be made for the price of the stay alone. */
const hasAddOns = ({ components }: Revision): boolean => components.some(({ facts }) => addOnsOf(facts).length > 0);

/** Replaces the eSIM and the rides that are sold with a stay. */
export const changeStayAddOns = (services: BookingServices, checkout: Checkout, revisionNumber: number, choice: AddOnChoice, key: string): Promise<CheckoutResult> =>
  changeAddOns(services, checkout, revisionNumber, choice, key, resolveCheckoutOffer);

const resolveOnSale = async ({ db, suppliers }: BookingServices, checkout: Checkout): Promise<boolean> => {
  const offer = await findOffer(db, currentRevision(checkout).components[0]!.offerId);
  return !offer || isOnSale(await sellingNow(db, suppliers), offer);
};

function checkCreateRequest({ tripId, offerIds, travellerAssignments }: CreateRequest): string | null {
  if (/^[0-]+$/.test(tripId)) return "trip_id_required";
  if (offerIds.length < 1 || offerIds.length > 2 || offerIds.some((id) => !id.trim()) || new Set(offerIds).size !== offerIds.length) {
    return "invalid_checkout_composition";
  }
  // Suppliers take one card payment per booking, so a trip with a hotel and a flight is two checkouts.
  if (offerIds.length > 1) return "combined_checkout_unavailable";
  const people = new Set(travellerAssignments.map((assignment) => assignment.travellerId));
  return travellerAssignments.length === 0 || people.size !== travellerAssignments.length
    || travellerAssignments.some(({ travellerId, ageAtTravel, offerId }) =>
      /^[0-]+$/.test(travellerId) || (ageAtTravel != null && (ageAtTravel < 0 || ageAtTravel > 120)) || (offerId != null && offerId !== offerIds[0]))
    ? "invalid_checkout_travellers" : null;
}

export async function create(services: BookingServices, subject: string, request: CreateRequest, key: string): Promise<CheckoutResult> {
  const invalid = checkCreateRequest(request);
  if (invalid) return failure(400, invalid);
  const context = await resolveBookingContext(services.db, subject, request.tripId, request.travellerAssignments.map((item) => item.travellerId));
  if (!context.ok) return failure(context.code === "profile_required" ? 409 : 404, context.code);
  const { customerId, tripId, travellers, preferredLocale } = context.value;
  const offerId = request.offerIds[0]!;

  const result = await once<Stored>(services.db, {
    customerId, operation: "checkout-create", key, fingerprint: fingerprint(request), now: services.now,
    pending: { status: 202, value: { value: creationPending(tripId), errorCode: null, retryAfterSeconds: null } },
  }, async () => {
    const resolved = await resolveCheckoutOffer(services, offerId);
    if (!resolved.ok) return completed(resolved.status, null, resolved.code);
    const going = request.travellerAssignments.map(({ travellerId, ageAtTravel, roomNumber, isLead }) => {
      const traveller = travellers.find((item) => item.travellerId === travellerId)!;
      return {
        offerId, travellerId, givenName: traveller.givenName, familyName: traveller.familyName, isMinor: traveller.isMinor,
        guardianAuthorityConfirmedAt: traveller.guardianAuthorityConfirmedAt?.toISOString() ?? null, ageAtTravel: ageAtTravel ?? null,
        roomNumber: roomNumber ?? null, isLead: isLead ?? false,
      };
    });
    const inRooms = resolved.offer.product === "Hotel" ? allocateRooms(resolved.party, going)
      : going.every((guest) => guest.roomNumber === null && !guest.isLead) ? { ok: true as const, guests: going } : { ok: false as const, code: "room_allocation_invalid" };
    if (!inRooms.ok) return completed(400, null, inRooms.code);
    try {
      if (resolved.offer.product === "Flight") await verifyFlight(services, offerId);
    } catch (error) {
      return refusedOffer(null, error);
    }
    const verified = resolved.offer.product === "Flight" ? await resolveCheckoutOffer(services, offerId) : resolved;
    if (!verified.ok) return completed(verified.status, null, verified.code);
    // What the customer chose from the results is the first revision, so that they are told when it is another one by now. The results never said what the airline needs.
    const { facts } = verified.offer;
    const chosen = resolved.offer.facts?.product === "Flight" && facts?.product === "Flight"
      ? { ...resolved.offer, facts: { ...resolved.offer.facts, passengers: facts.passengers } } : resolved.offer;
    const created = createCheckout({ customerId, tripId, locale: preferredLocale }, [{ ...chosen, expiresAt: verified.offer.expiresAt }], inRooms.guests, services.now());
    if (!created.ok) return completed(400, null, created.code);
    const code = repriceCheckout(created.checkout, [verified.offer], services.now());
    if (code) return completed(400, null, code);
    await saveCheckout(services.db, created.checkout);
    return completed(201, created.checkout);
  });
  const replayed = result.isReplay && result.status === 201;
  return resultOf(replayed ? { ...result, status: 200 } : result);
}

export async function accept(services: BookingServices, checkout: Checkout, request: AcceptanceRequest, key: string): Promise<CheckoutResult> {
  return resultOf(await once<Stored>(services.db, {
    customerId: checkout.customerId, operation: `checkout-acceptance:${compact(checkout.id)}`, key, fingerprint: fingerprint(request),
    now: services.now, pending: { status: 202, value: waitingValue(checkout) }, leaseMs: 0,
  }, async () => {
    if (!request.currency.trim() || !request.termsHash.trim() || !request.policyVersion.trim()) {
      return completed(400, checkout, "checkout_acceptance_invalid");
    }
    if (isSameAcceptance(checkout.acceptance, request)) return completed(200, checkout);
    const code = acceptRevision(checkout, request, services.now());
    if (code) return completed(409, checkout, code);
    try {
      await saveCheckout(services.db, checkout);
      return completed(200, checkout);
    } catch (error) {
      if (!(error instanceof StaleCheckout)) throw error;
      const winner = (await loadCheckout(services.db, checkout.id))!;
      return isSameAcceptance(winner.acceptance, request) ? completed(200, winner) : completed(409, winner, "checkout_not_awaiting_acceptance");
    }
  }));
}

/** Puts a coupon on a checkout, or takes it off with null. Either way the customer accepts the new total. */
export async function changeCoupon(services: BookingServices, checkout: Checkout, code: string | null, key: string): Promise<CheckoutResult> {
  const { db, now } = services;
  return resultOf(await once<Stored>(db, {
    customerId: checkout.customerId, operation: `checkout-coupon:${compact(checkout.id)}`, key, fingerprint: fingerprint({ code }),
    now, pending: { status: 202, value: waitingValue(checkout) }, leaseMs: 0,
  }, async () => {
    for (let current = checkout, attempt = 1; ; attempt++) {
      if (!isOpenToChange(current) || isPriceHeld(current)) return completed(409, current, "coupon_change_not_allowed");
      const revision = currentRevision(current);
      let discount: Discount | null = null;
      if (code !== null) {
        if (revision.points !== null) return completed(409, current, "coupon_with_points");
        if (hasAddOns(revision)) return completed(409, current, "coupon_with_add_ons");
        const coupon = await findByEnteredCode(db, code);
        if (coupon && coupon.id === revision.couponId) return completed(200, current);
        const checked = await checkCoupon(services, current, offersOf(revision), coupon);
        if (!checked.ok) return completed(checked.code === "coupon_not_found" ? 404 : 409, current, checked.code);
        discount = checked.discount;
      }
      // Taking a coupon off leaves points alone.
      if (discount === null && revision.couponId === null) return completed(200, current);
      changeDiscount(current, discount, now());
      if (currentRevision(current) === revision) return completed(200, current);
      try {
        await saveCheckout(db, current);
        return completed(200, current);
      } catch (error) {
        if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
        current = (await loadCheckout(db, checkout.id))!;
      }
    }
  }));
}

/** Pays part of a checkout with points, or takes them off with null. Nothing is held yet, and the customer accepts the new total. */
export async function changePoints(services: BookingServices, checkout: Checkout, points: number | null, key: string): Promise<CheckoutResult> {
  const { db, now } = services;
  return resultOf(await once<Stored>(db, {
    customerId: checkout.customerId, operation: `checkout-points:${compact(checkout.id)}`, key, fingerprint: fingerprint({ points }),
    now, pending: { status: 202, value: waitingValue(checkout) }, leaseMs: 0,
  }, async () => {
    for (let current = checkout, attempt = 1; ; attempt++) {
      if (!isOpenToChange(current) || isPriceHeld(current)) return completed(409, current, "points_change_not_allowed");
      const revision = currentRevision(current);
      let discount: Discount | null = null;
      if (points !== null) {
        if (hasAddOns(revision)) return completed(409, current, "points_with_add_ons");
        const checked = await checkPoints(services, current, points);
        if (!checked.ok) return completed(checked.code === "points_off" ? 404 : checked.code === "points_invalid" ? 400 : 409, current, checked.code);
        discount = checked.discount;
      }
      // Taking points off leaves a coupon alone.
      if (discount === null && revision.points === null) return completed(200, current);
      changeDiscount(current, discount, now());
      if (currentRevision(current) === revision) return completed(200, current);
      try {
        await saveCheckout(db, current);
        return completed(200, current);
      } catch (error) {
        if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
        current = (await loadCheckout(db, checkout.id))!;
      }
    }
  }));
}

/** Holds the accepted price with the supplier and opens the payment page. */
export async function openPayment(services: BookingServices, checkout: Checkout, request: PaymentRequest, key: string): Promise<CheckoutResult> {
  const { db, now, payments } = services;
  let makeParty: (() => ReturnType<typeof createParty>) | null = null;
  let choices: Choice[] = [];
  if (checkout.status === "ReadyForPayment" && !isPriceHeld(checkout)) {
    if (request.returnTo != null && !Object.hasOwn(payments.returnTargets, request.returnTo)) return failure(400, "return_target_invalid");
    const offer = await findOffer(db, currentRevision(checkout).components[0]!.offerId);
    if (!offer) return failure(400, "checkout_offer_not_found");
    makeParty = () => createParty(checkout, offer, request, now().toISOString().slice(0, 10));
    const created = makeParty();
    if (!created.ok) return { ...failure(400, created.code), value: toResponse(checkout, null) };
    const chosen = await readChoices(db, checkout, offer.offerId, offer.product, request.memberships ?? []);
    if (!chosen) return failure(400, "membership_invalid");
    choices = chosen;
  }
  const pending = { status: 202, value: waitingValue(checkout) };
  const { customerId } = checkout;
  const { number, termsHash, points } = currentRevision(checkout);

  return resultOf(await once<Stored>(db, {
    customerId, operation: `checkout-payment-session:${compact(checkout.id)}`, key, now, pending, leaseMs: 0,
    // Personal details must not leave a trace in the idempotency record, not even a hash.
    fingerprint: fingerprint({}),
  }, async () => {
    if (!checkout.acceptance) return completed(409, checkout, "checkout_not_ready_for_payment");
    // Whatever key asks, one accepted price is held once.
    return once<Stored>(db, {
      customerId, operation: `provider-payment-session:${compact(checkout.id)}:${number}`, key: "single-operation", now, pending,
      fingerprint: fingerprint({ checkoutId: checkout.id, number, termsHash }), leaseMs: points === null ? holdLeaseMs : pointsLeaseMs,
    }, async () => {
      try {
        return await holdAndPay(services, checkout, makeParty, choices, request.returnTo ?? "");
      } catch (error) {
        if (!(error instanceof StaleCheckout)) throw error;
        // The price, the coupon or the points changed meanwhile, so what was held is not what the customer wants now.
        const winner = (await loadCheckout(db, checkout.id))!;
        if (winner.status === "AwaitingAcceptance") return released(409, winner, "price_acceptance_required");
        // Already accepted again, so asking again pays for that.
        if (winner.status === "ReadyForPayment") return released(409, winner, "checkout_not_awaiting_acceptance");
        // Another attempt opened payment. If it was for this same price, its answer is given instead of this one.
        return completed(409, winner, "checkout_not_ready_for_payment");
      }
    });
  }));
}

async function holdAndPay(services: BookingServices, checkout: Checkout, makeParty: (() => ReturnType<typeof createParty>) | null, choices: readonly Choice[], returnTo: string): Promise<Reply> {
  const { db, now } = services;
  if (isPriceHeld(checkout)) return await resolveOnSale(services, checkout) ? payHeld(services, checkout) : released(503, checkout, "booking_capability_unavailable");
  if (!makeParty) return completed(409, checkout, "checkout_not_ready_for_payment");
  let party: Party;
  const accepted = currentRevision(checkout);
  const component = accepted.components[0]!;
  const addOns = addOnsOf(component.facts);
  const reprice = async (kept: readonly HotelAddOn[] = addOns): Promise<Reply | null> => {
    const resolved = await resolveCheckoutOffer(services, component.offerId);
    // What is stopped may be sold again while the price stands, so that answer is not kept.
    if (!resolved.ok) return resolved.status === 503 ? released(503, checkout, resolved.code) : completed(resolved.status, null, resolved.code);
    const offer = withAddOns(resolved.offer, kept);
    const discount = accepted.points === null ? await discountFor(services, checkout, [offer]) : await pointsFitting(services, checkout, [offer]);
    const code = repriceCheckout(checkout, [offer], now(), discount);
    if (code) return completed(409, checkout, code);
    return checkout.acceptance ? null : askAgain();
  };
  const askAgain = async (): Promise<Reply> => {
    await saveCheckout(db, checkout);
    return completed(409, checkout, "price_acceptance_required");
  };
  /** The customer decides about the full price. It is never charged by itself. */
  const dropDiscount = (): Promise<Reply> => {
    changeDiscount(checkout, null, now());
    return askAgain();
  };
  const open = async (voucherCode: string | null, redemption: Redemption | null = null): Promise<Reply> => {
    let prepared: Awaited<ReturnType<typeof preparePayment>>;
    const fresh = choices.length > 0 ? await findOffer(db, component.offerId) : null;
    const sent = fresh ? await numbersToSend(services, fresh, choices) : new Map<string, never>();
    const withNumbers = { ...party, passengers: party.passengers.map((passenger) => ({ ...passenger, ...(sent.has(passenger.travellerId!) ? { membership: sent.get(passenger.travellerId!)! } : {}) })) };
    try {
      prepared = await preparePayment(services, checkout.id, component, withNumbers, returnTo, paymentOperation(checkout.id, accepted.number, redemption?.id),
        { voucherCode, total: accepted.total, addOns });
    } catch (error) {
      return refusedOffer(checkout, error);
    }
    if (prepared === "search_used") return released(409, checkout, "flight_search_already_used");
    if (prepared === "voucher_refused") return dropDiscount();
    // The customer decides about the stay without them. Nothing else is sold in their place.
    if (prepared === "add_ons_refused") return await reprice([]) ?? released(502, checkout, "supplier_unavailable");
    if (typeof prepared === "object" && "addOns" in prepared) return await reprice(prepared.addOns) ?? released(502, checkout, "supplier_unavailable");
    if (prepared === "offer_changed") return await reprice() ?? released(502, checkout, "supplier_unavailable");
    const { session, breakdown } = prepared;
    const offered = await findOffer(db, component.offerId);
    // What the hotel said at the final price check, which the payment page shows.
    if (component.facts?.product === "Hotel" && offered?.facts?.product === "Hotel" && offered.facts.stay) component.facts = { ...component.facts, stay: offered.facts.stay };
    // The final price check may have had a new breakdown of the same price. An earlier attempt left its own with the offer.
    if (breakdown !== undefined) component.breakdown = breakdownWith(breakdown, component.facts);
    else {
      if (offered && toCents(offered.total) + toCents(addOnsTotal(component.facts)) === toCents(component.minimumTotal)) component.breakdown = breakdownWith(offered.breakdown ?? null, component.facts);
    }
    const prebook = await findPrebookByPayment(db, session.paymentReference);
    const isCollected = readDetails(services.payments.dataKeys, prebook!)?.paymentSecret !== null;
    const code = beginPayment(checkout, session.paymentReference, isCollected, now());
    if (code) return completed(409, checkout, code);
    await db.transaction(async (tx) => {
      if (redemption) await requireHeld(tx, redemption);
      await saveCheckout(tx, checkout);
      const { id: componentId } = checkout.components.find(({ offerId }) => offerId === component.offerId)!;
      await keepChoices(tx, services.payments.dataKeys, now(), checkout, componentId, prebook!.createdAt.toISOString().slice(0, 10), choices,
        // Of a flight that an earlier attempt held, nobody knows with which numbers.
        (travellerId) => (!sent.has(travellerId) ? "SavedOnly" : breakdown !== undefined ? "Submitted" : "Unknown"));
    });
    return completed(200, checkout, null, session);
  };

  const payWithPoints = async (): Promise<Reply> => {
    let hold: Hold = await holdPoints(services, checkout);
    if (hold.outcome === "Waiting") {
      await giveBack(services, hold.earlier);
      hold = await holdPoints(services, checkout);
    }
    if (hold.outcome === "Waiting") return released(409, checkout, "points_on_their_way_back");
    // Fewer are left than were accepted, or none can be used any more.
    if (hold.outcome === "Changed") return await reprice() ?? released(409, checkout, "points_on_their_way_back");
    const { redemption } = hold;
    try {
      return await makeVoucher(services, redemption) ? await open(redemption.voucherCode, redemption) : released(502, checkout, "supplier_unavailable");
    } finally {
      // Whatever stopped it. Once payment is open this changes nothing, and what cannot be done now is left to the sweep.
      await giveBack(services, redemption).catch(reportUnreturned(redemption.id));
    }
  };

  if (component.product === "Flight") {
    if (!(await resolveOnSale(services, checkout))) return released(503, checkout, "booking_capability_unavailable");
    try {
      await verifyFlight(services, component.offerId);
    } catch (error) {
      return refusedOffer(checkout, error);
    }
  }
  const changed = await reprice();
  if (changed) return changed;
  // By what the airline asks for now. That may have changed without anything to accept again.
  const made = makeParty();
  if (!made.ok) {
    // The customer has to see what is asked for.
    await saveCheckout(db, checkout);
    return released(400, checkout, made.code);
  }
  party = made.party;
  if (accepted.points !== null) return payWithPoints();
  if (accepted.couponId === null) return open(null);
  const use = await reserveUse(services, checkout);
  if (!use) return dropDiscount();
  try {
    return await open(use.voucherCode);
  } finally {
    // Whatever stopped it. Once payment is open this changes nothing, and if it fails the sweep frees the use.
    await releaseUse(db, now(), checkout.id, use.at).catch(reportUnreleased(checkout.id));
  }
}

/** Records how the customer's payment ended. */
export async function returnPayment(services: BookingServices, checkout: Checkout, completionReference: string, key: string): Promise<CheckoutResult> {
  if (!completionReference.trim() || completionReference.length > 512) return failure(400, "payment_completion_reference_invalid");
  const { db, now } = services;
  return resultOf(await once<Stored>(db, {
    customerId: checkout.customerId, operation: `checkout-payment-return:${compact(checkout.id)}`, key,
    fingerprint: fingerprint({ completionReference }), now, pending: { status: 202, value: waitingValue(checkout) },
  }, async () => {
    const payment = lastPayment(checkout);
    if (payment && (isPaid(payment) || payment.status === "RefundRequired")) return completed(200, checkout);
    if (!payment || checkout.status !== "PaymentPending") return completed(409, checkout, "payment_not_pending");
    if (await isChanging(services, payment)) return released(409, checkout, "flight_services_changing");
    let report;
    try {
      report = await checkPayment(services, payment.providerPaymentReference, completionReference);
    } catch (error) {
      if (error instanceof SupplierError) return released(502, checkout, "payment_check_unavailable");
      throw error;
    }
    if (report.status === "ActionRequired") return waiting(checkout);
    // Where nothing was charged, this is still the time to refuse what we do not sell any more. A payment that was made always goes on to its booking.
    if (!payment.isCollected && !(await resolveOnSale(services, checkout))) return released(409, checkout, "booking_capability_unavailable");
    const code = recordPayment(checkout, report, now());
    if (code) return completed(409, checkout, code);
    if (report.status === "OutcomeUnknown") openRecoveryCase(checkout, null, "payment_outcome_unknown", now());
    const current = await saveOrReload(services, checkout);
    return settled(current, ["ActionRequired", "Processing"].includes(lastPayment(current)!.status));
  }));
}

/** Saves, or returns the checkout as someone else has just saved it. */
async function saveOrReload({ db }: BookingServices, checkout: Checkout): Promise<Checkout> {
  try {
    await saveCheckout(db, checkout);
    return checkout;
  } catch (error) {
    if (error instanceof StaleCheckout) return (await loadCheckout(db, checkout.id))!;
    throw error;
  }
}

/** Whether other seats or bags were sent and not answered yet. A payment made meanwhile may be for what is held no more. */
const isChanging = async ({ db }: BookingServices, payment: Payment): Promise<boolean> => (await findPrebookByPayment(db, payment.providerPaymentReference))?.askedServices != null;

const isUndecided = (checkout: Checkout) => checkout.status === "PaymentPending" || checkout.status === "BookingPending";

const bookOperation = (checkout: Checkout, payment: Payment) => `provider-book:${compact(checkout.id)}:${compact(payment.id)}`;
/** Whether an attempt to book is running, or stopped so recently that it may be. */
const isBeingBooked = async ({ db, now }: BookingServices, checkout: Checkout): Promise<boolean> => await db.one(
  "select 1 from booking.idempotency_records where customer_id = $1 and operation = $2 and status = 'InProgress' and updated_at > $3",
  [checkout.customerId, bookOperation(checkout, lastPayment(checkout)!), new Date(now().getTime() - bookLeaseMs)]) !== undefined;

/** Books a paid checkout with its supplier, once however often it is asked. */
export async function book(services: BookingServices, checkout: Checkout, key: string): Promise<CheckoutResult> {
  const { db, now } = services;
  const { customerId } = checkout;
  const pending = { status: 202, value: waitingValue(checkout) };
  return resultOf(await once<Stored>(db, {
    customerId, operation: `checkout-book:${compact(checkout.id)}`, key, fingerprint: fingerprint({}), now, pending, leaseMs: 0,
  }, async () => {
    const payment = lastPayment(checkout);
    if (!payment) return released(409, checkout, "checkout_not_ready_for_booking");
    return once<Stored>(db, {
      customerId, operation: bookOperation(checkout, payment), key: "single-operation", now, pending,
      fingerprint: fingerprint({ checkoutId: checkout.id, paymentId: payment.id }), leaseMs: bookLeaseMs,
    }, async () => {
      // The checkout may have moved on while this request waited for its turn.
      const current = (await loadCheckout(db, checkout.id))!;
      try {
        return await bookComponents(services, current);
      } catch (error) {
        if (!(error instanceof StaleCheckout)) throw error;
        const winner = (await loadCheckout(db, checkout.id))!;
        // While it is undecided, this answer must not be kept as the final one. The next attempt goes on from what was booked.
        return isUndecided(winner) ? { ...waiting(winner), outcome: "InProgress" } : completed(200, winner);
      }
    });
  }));
}

/**
 * What the payment allows when nothing has been sent yet. While the price is held, the check already made is enough.
 * Later the payment is checked again, and after a day the booking is given up.
 */
async function checkStanding(services: BookingServices, paymentReference: string): Promise<"Paid" | "NotPaid" | "TooLate" | "NotKnown"> {
  const { db, now, payments } = services;
  const prebook = await findPrebookByPayment(db, paymentReference);
  const lateMs = prebook ? now().getTime() - prebook.expiresAt.getTime() : 0;
  if (!prebook || prebook.orderedAt || prebook.bookingReference || lateMs <= 0) return "Paid";
  const details = readDetails(payments.dataKeys, prebook);
  if (!details || lateMs > detailRetentionMs) return "TooLate";
  try {
    // Without a payment form, the customer has already confirmed with this token.
    const { status } = await checkPayment(services, paymentReference, details.browserToken);
    return status === "Authorised" || status === "Captured" ? "Paid" : status === "Failed" || status === "ActionRequired" ? "NotPaid" : "NotKnown";
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return "NotKnown";
  }
}

/** Whether the time to pay is over, so that a payment that the supplier does not accept cannot be made again. */
const isPayingOver = async ({ db, now }: BookingServices, paymentReference: string): Promise<boolean> => {
  const prebook = await findPrebookByPayment(db, paymentReference);
  return !prebook || now().getTime() - prebook.expiresAt.getTime() > latePaymentMs;
};

async function bookComponents(services: BookingServices, checkout: Checkout): Promise<Reply> {
  const { db, now } = services;
  // The payment may still complete, even after the customer cancelled, so this answer must not be kept as the final one.
  if (!isUndecided(checkout) || !isPaid(lastPayment(checkout))) return released(409, checkout, "checkout_not_ready_for_booking");
  const standing = await checkStanding(services, lastPayment(checkout)!.providerPaymentReference);
  if (standing === "NotKnown") return released(502, checkout, "payment_check_unavailable");
  if (checkout.status === "PaymentPending") {
    beginBooking(checkout, now());
    await saveCheckout(db, checkout);
  }
  for (const component of checkout.components) {
    if (checkout.status !== "BookingPending") break;
    if (component.status !== "BookingPending" || component.providerBookingReference) continue;
    const execution = await bookWithSupplier(services, checkout, component, standing);
    // Money may be held for a payment that we see and the supplier does not. Once it is too late to pay again, that is followed until it is known.
    const isStuck = standing === "Paid" && await isPayingOver(services, lastPayment(checkout)!.providerPaymentReference);
    if (execution.errorCode === "payment_not_completed" && !isStuck && reopenPayment(checkout, now()) === null) {
      await saveCheckout(db, checkout);
      return released(409, checkout, "payment_not_completed");
    }
    const payment = lastPayment(checkout)!;
    const fate = execution.status === "Failed" ? await fateOf(services, payment, execution) : undefined;
    const code = recordBooking(checkout, component.id, execution, now(), fate);
    if (code) openRecoveryCase(checkout, component.id, code, now());
    else if (execution.status === "Confirmed") confirmPaymentCaptured(checkout, now());
    else if (execution.status === "Unknown") openRecoveryCase(checkout, component.id, "booking_outcome_unknown", now());
    await db.transaction(async (tx) => {
      await saveAndCheckSoon({ ...services, db: tx }, checkout, component, "Booking");
      if (fate) await releaseOrder(tx, payment.providerPaymentReference, fate !== "Unknown");
      if (execution.hotel?.bookOut && component.providerBookingReference) await keepBookOut(tx, now(), checkout, component.id, component.providerBookingReference, execution.hotel.bookOut, execution.state);
    });
  }
  return settled(checkout, checkout.status === "BookingPending");
}

const saveAndCheckSoon = ({ db, now }: BookingServices, checkout: Checkout, component: Component, source: string) =>
  db.transaction(async (tx) => {
    await saveCheckout(tx, checkout);
    if (component.providerBookingReference) await enqueueCheck(tx, component, source, `checkout:${compact(checkout.id)}`, now());
  });

/** Our own reference for a booking, the same on every attempt. */
export const bookingReference = (componentId: string): string => `rtgt-${compact(componentId)}`;

async function bookWithSupplier(
  services: BookingServices, checkout: Checkout, component: Component, standing: "Paid" | "NotPaid" | "TooLate",
): Promise<Execution> {
  const { db, suppliers, payments } = services;
  const prebook = await findPrebookByPayment(db, lastPayment(checkout)!.providerPaymentReference);
  // An earlier attempt booked this but stopped before the checkout recorded it.
  if (prebook?.bookingReference) return retrieveBooking(services, prebook.bookingReference);
  const offer = prebook && await findOffer(db, prebook.offerId);
  const reference = bookingReference(component.id);
  /** Another attempt may have sent the order, so it is looked for and never sent again. Finding none proves nothing. */
  const lookUp = async (sent: Prebook): Promise<Execution> => {
    const found = await foundNow(findOrder(services, sent, offer ?? null, reference));
    if (found?.reference) await markBooked(db, payments.dataKeys, sent.id, found.reference, found.status === "Confirmed");
    return found ?? notBooked("Unknown", "booking_outcome_unknown");
  };
  if (prebook?.orderedAt) return lookUp(prebook);
  if (standing === "NotPaid") return notBooked("Failed", "payment_not_completed");
  // Nobody has paid for it, so what staff have stopped since is not ordered any more.
  if (!lastPayment(checkout)!.isCollected && !(await resolveOnSale(services, checkout))) return notBooked("Failed", "booking_capability_unavailable");
  const details = prebook && readDetails(payments.dataKeys, prebook);
  if (standing === "TooLate" || !prebook || !offer || !details?.party || prebook.offerId !== component.offerId) return notBooked("Failed", "booking_details_unavailable");
  const supplier = supplierCheckout(suppliers, prebook.provider);
  // Paid in a window that was still open after the customer cancelled, when others had taken every use of the coupon.
  if (!(await holdsUse(db, checkout))) return notBooked("Failed", "coupon_used_up");
  // Paid like that after the points had gone back. Their voucher is off, so it would not be booked at this price.
  if (!(await keepsPoints(db, checkout))) return notBooked("Failed", "points_already_returned");
  const remarks = component.product === "Hotel" ? remarksOf(await stayRequestsOf(db, payments.dataKeys, [component.id])) : new Map<number, string>();
  const claim = await claimOrder(db, prebook, services.now());
  if (claim === "AlreadySent") return lookUp(prebook);
  if (claim === "SearchUsed") return notBooked("Failed", "flight_search_already_used");
  const execution = await supplier.book({ prebook, offer, party: details.party, reference, remarks });
  if (execution.reference) await markBooked(db, payments.dataKeys, prebook.id, execution.reference, execution.status === "Confirmed");
  else if (execution.errorCode === "payment_not_completed") await forgetOrder(db, prebook.id);
  return execution;
}

const findOrder = async ({ suppliers }: BookingServices, { provider, product }: Prebook, offer: IssuedOffer | null, reference: string) =>
  supplierCheckout(suppliers, provider).findOrder({ product, offer, reference });

async function bookedWith({ db, suppliers }: BookingServices, reference: string) {
  const prebook = await findPrebookByBooking(db, reference);
  if (!prebook) throw new SupplierError("unknown", "booking lookup", "NotFound", null);
  return { supplier: supplierCheckout(suppliers, prebook.provider), product: prebook.product };
}
export async function retrieveBooking(services: BookingServices, reference: string): Promise<Execution> {
  const { supplier, product } = await bookedWith(services, reference);
  return supplier.retrieve(product, reference);
}

/**
 * Finishes a payment on the customer's behalf, once, however many times the payment page, the
 * client and the recovery sweep ask for it. Returns null when the payment is no longer the current one.
 */
export async function completePayment(
  services: BookingServices, checkoutId: string, paymentReference: string, completionReference: string,
): Promise<Checkout | null> {
  const load = async () => {
    const found = await loadCheckout(services.db, checkoutId);
    return found && lastPayment(found)?.providerPaymentReference === paymentReference ? found : null;
  };
  /**
   * Another window may send other seats or bags at any moment, and may even have opened the next payment. So the booking is read first and the state
   * of its payment after it: whatever is sent later than that makes what was read too old to be saved.
   */
  const reload = async () => {
    const found = await load();
    const payment = await findPrebookByPayment(services.db, paymentReference);
    if (payment?.askedServices) throw paymentUnknown();
    return payment?.replacedAt ? null : found;
  };
  const key = () => `hosted-${compact(uuidv7(services.now()))}`;
  let checkout = await load();
  if (!checkout) return null;
  const held = await findPrebookByPayment(services.db, paymentReference);
  if (held?.replacedAt) return null;
  if (held?.askedServices) {
    const settled = await settleServices(services, held);
    if (settled === "Unknown") throw paymentUnknown();
    checkout = settled === "Changed" ? null : await reload();
    if (!checkout) return null;
  }
  if (isDropped(checkout)) {
    const { status } = await checkPayment(services, paymentReference, completionReference);
    if (status !== "Authorised" && status !== "Captured" && status !== "Processing") return checkout;
    restorePayment(checkout, services.now());
    await saveOrReload(services, checkout);
    checkout = await reload();
    if (!checkout) return null;
  }
  if (checkout.status === "PaymentPending") {
    const returned = await returnPayment(services, checkout, completionReference, key());
    // Not knowing is different from not paid, and must never be shown as a failed payment.
    if (returned.errorCode === "payment_check_unavailable") throw paymentUnknown();
    checkout = await reload();
    if (!checkout) return null;
  }
  if (isUndecided(checkout) && isPaid(lastPayment(checkout)) && checkout.components.every((component) => !component.providerBookingReference)) {
    await book(services, checkout, key());
    checkout = (await load())!;
  }
  return checkout;
}

const paymentUnknown = () => new Problem(502, "payment_check_unavailable", "Payment check unavailable");

/** Gives up on a payment, unless it was made after all. */
export async function abandonPayment(services: BookingServices, checkoutId: string, paymentReference: string): Promise<Checkout | null> {
  const checkout = await completePayment(services, checkoutId, paymentReference, "abandoned");
  if (!checkout || dropPayment(checkout, services.now()) !== null) return checkout;
  const saved = await saveOrReload(services, checkout);
  if (currentRevision(saved).points !== null) await returnPointsOf(services, saved.id);
  return saved;
}

/**
 * Asks suppliers for the current state and opens problem cases for anything unexplained. Needs no
 * idempotency key, because it never charges or books.
 */
export async function recover(services: BookingServices, checkout: Checkout): Promise<CheckoutResult> {
  const { now } = services;
  const checks: Component[] = [];
  try {
    if (checkout.status === "BookingPending") {
      // Its answer is still to come. Saving anything now would keep it from being recorded.
      if (await isBeingBooked(services, checkout)) return { ...waitingValue(checkout), status: 202 };
      for (const component of checkout.components.filter((item) => item.status === "BookingPending")) {
        const reference = component.providerBookingReference;
        if (!reference) {
          openRecoveryCase(checkout, component.id, "booking_reference_unavailable", now());
          break;
        }
        const execution = await retrieveBooking(services, reference);
        const code = execution.reference !== null && execution.reference !== reference ? "booking_reference_mismatch"
          : recordBooking(checkout, component.id, execution, now(), execution.status === "Failed" ? await fateOf(services, lastPayment(checkout)!, execution) : undefined) ?? (execution.status === "Unknown" ? "booking_outcome_unknown" : null);
        if (code) {
          openRecoveryCase(checkout, component.id, code, now());
          break;
        }
        checks.push(component);
      }
    } else if (checkout.status === "PaymentPending") {
      // The payment page or the sweep is about to book it, and saving anything could get in its way.
      if (isPaid(lastPayment(checkout))) return { ...waitingValue(checkout), status: 202 };
      if (await isChanging(services, lastPayment(checkout)!)) return { ...waitingValue(checkout), status: 202 };
      const report = await checkPayment(services, lastPayment(checkout)!.providerPaymentReference, null);
      if (report.status !== "ActionRequired") {
        const code = recordPayment(checkout, report, now()) ?? (report.status === "OutcomeUnknown" ? "payment_outcome_unknown" : null);
        if (code) openRecoveryCase(checkout, null, code, now());
      }
    } else if (checkout.status === "RequiresSupport") {
      // Nothing is checked again here, so a case that staff resolved counts too.
      for (const component of checkout.components.filter((item) => item.status === "RequiresSupport")) {
        if (checkout.recoveryCases.every((item) => item.componentBookingId !== component.id)) {
          openRecoveryCase(checkout, component.id, "booking_outcome_unknown", now());
        }
      }
      if (lastPayment(checkout)?.status === "OutcomeUnknown" && checkout.recoveryCases.every((item) => item.componentBookingId !== null)) {
        openRecoveryCase(checkout, null, "payment_outcome_unknown", now());
      }
    } else if (checkout.status !== "Completed") {
      return failure(409, "checkout_recovery_not_available");
    }
  } catch (error) {
    if (error instanceof SupplierError) {
      return failure(502, checkout.status === "PaymentPending" ? "payment_check_unavailable" : "supplier_unavailable");
    }
    throw error;
  }
  const current = await saveOrReload(services, checkout);
  for (const component of checks) await enqueueCheck(services.db, component, "BookingRecovery", `checkout:${compact(checkout.id)}`, now());
  const reply = settled(current, isUndecided(current));
  return { ...reply.value, status: reply.status as ContentfulStatusCode };
}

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
const forCustomer = (checkout: Checkout, component: Component, quote: CancellationQuote): CancellationQuote =>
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

/** No points are promised that will not come: they went back already, or staff have settled them. */
const withPoints = async ({ db }: BookingServices, checkout: Checkout, quote: CancellationQuote): Promise<CancellationQuote> =>
  (quote.pointsReturned === undefined || await canComeBack(db, checkout.id) ? quote : { ...quote, pointsReturned: 0 });

/** What cancelling would refund right now, or the code of what stopped the quote. */
export async function quoteCancellation(
  services: BookingServices, checkout: Checkout, component: Component,
): Promise<CancellationQuote | { errorCode: string }> {
  const reference = component.providerBookingReference;
  if (component.status !== "Confirmed" || !reference) return notCancellable("booking_not_cancellable");
  try {
    const { supplier, product } = await bookedWith(services, reference);
    return withPoints(services, checkout, forCustomer(checkout, component, await supplier.quote(product, reference, services.now())));
  } catch (error) {
    if (error instanceof SupplierError) return { errorCode: "supplier_unavailable" };
    throw error;
  }
}

/** Cancels only at the refund the customer agreed to. */
export async function cancel(
  services: BookingServices, checkout: Checkout, component: Component, acceptedRefund: number | null, key: string,
): Promise<CheckoutResult> {
  const { db, now } = services;
  const cents = (amount: number | null) => (amount === null ? null : toCents(amount));
  return resultOf(await once<Stored>(db, {
    customerId: checkout.customerId, operation: `component-cancellation:${compact(component.id)}`, key, now,
    fingerprint: fingerprint({ acceptedRefund: acceptedRefund === null ? null : fromCents(toCents(acceptedRefund)) }),
    pending: { status: 202, value: { value: toResponse(checkout), errorCode: null, retryAfterSeconds: null } },
  }, async () => {
    const reference = component.providerBookingReference;
    if (component.status === "Cancelled") return completed(200, checkout);
    if (component.status !== "Confirmed" || !reference) return released(409, checkout, "booking_not_cancellable");
    const checkSoon = (tx = db) => enqueueCheck(tx, component, "CustomerCancellation", `checkout:${compact(checkout.id)}`, now());
    let asked: Awaited<ReturnType<typeof askCancellation>> = null;
    let finished: boolean;
    try {
      const { supplier, product } = await bookedWith(services, reference);
      const quote = await withPoints(services, checkout, forCustomer(checkout, component, await supplier.quote(product, reference, now())));
      if (!quote.canCancel) return released(409, checkout, quote.reasonCode ?? "booking_not_cancellable");
      if (cents(quote.refundAmount) !== cents(acceptedRefund)) return released(409, checkout, "cancellation_quote_changed");
      // Kept before the supplier is asked, so whoever sees the cancellation first knows who wanted it.
      asked = await askCancellation(db, component.id, reference, {
        requestedAt: now().toISOString(), refundAmount: quote.refundAmount,
        cancellationFee: quote.cancellationFee, currency: quote.currency, isEstimate: quote.isEstimate,
        ...(quote.pointsReturned === undefined ? {} : { pointsReturned: quote.pointsReturned }),
      });
      if (!asked) return released(409, (await loadCheckout(db, checkout.id))!, "cancellation_quote_changed");
      finished = await supplier.cancel(product, reference);
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      if (asked && (error.kind === "Rejected" || error.kind === "Conflict")) await withdrawCancellation(db, component.id, asked);
      await checkSoon();
      return released(502, checkout, "supplier_unavailable");
    }
    if (!finished) {
      const request = asked;
      await db.transaction(async (tx) => {
        const accepted = await acceptCancellation(tx, component.id, request, now());
        // The customer already knows of a refund that was accepted before.
        if (accepted.refundAcceptedAt === accepted.lastAcceptedAt) await enqueueCancellationRequested(tx, now(), checkout, component.id, accepted);
        await checkSoon(tx);
      });
      return completed(202, (await loadCheckout(db, checkout.id))!);
    }
    const cancelled = await recordCancelled(services, checkout, component.id);
    if (currentRevision(cancelled).points === null) return completed(200, cancelled);
    await returnPointsOf(services, checkout.id);
    return completed(200, (await loadCheckout(db, checkout.id))!);
  }));
}

/** The supplier has cancelled, so this must be recorded even if a background check saved in between. */
async function recordCancelled({ db, now }: BookingServices, checkout: Checkout, componentId: string): Promise<Checkout> {
  for (let current = checkout, attempt = 1; ; attempt++) {
    const component = current.components.find((item) => item.id === componentId)!;
    recordCancellation(current, component, now());
    try {
      await db.transaction(async (tx) => {
        await saveCheckout(tx, current);
        await forgetArrivalNotes(tx, componentId);
        await forgetStayRequests(tx, now(), componentId);
        await forgetFlightRequests(tx, now(), componentId);
      });
      return current;
    } catch (error) {
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
      current = (await loadCheckout(db, checkout.id))!;
    }
  }
}

