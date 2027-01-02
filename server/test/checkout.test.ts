import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  acceptRevision, applyRetrievedStatus, beginBooking, beginPayment, type Checkout, type CheckoutOffer, createCheckout, currentRevision,
  openRecoveryCase, oweRefund, recordBooking, recordPaymentFate, recordRefundPaid, recordPayment, repriceCheckout,
} from "../src/booking/checkout.ts";
import { StaleCheckout } from "../src/booking/stale.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { useDatabase } from "./harness.ts";

const now = new Date("2026-07-29T12:00:00Z");
const hotel: CheckoutOffer = {
  product: "Hotel", offerId: "hotel-1", providerBinding: "Example:hotel-1", productDetail: "Melbourne hotel", minimumTotal: 400,
  currency: "AUD", termsHash: "terms-hotel", providerRevision: "hotel-r1", expiresAt: "2026-07-29T13:00:00.000Z",
};
const flight: CheckoutOffer = { ...hotel, product: "Flight", offerId: "flight-1", providerBinding: "Example:flight-1", minimumTotal: 250, termsHash: "terms-flight" };

const attempt = (...offers: CheckoutOffer[]) => createCheckout(
  { customerId: randomUUID(), tripId: randomUUID(), locale: "en-AU" }, offers,
  offers.map((offer) => ({
    offerId: offer.offerId, travellerId: randomUUID(), givenName: "Ari", familyName: "Taylor", isMinor: false,
    guardianAuthorityConfirmedAt: null, ageAtTravel: null, roomNumber: null, isLead: false,
  })), now);
const create = (...offers: CheckoutOffer[]): Checkout => {
  const result = attempt(...offers);
  if (!result.ok) throw new Error(result.code);
  return result.checkout;
};
const acceptance = (checkout: Checkout) => {
  const { number, total, transactionCurrency, termsHash } = currentRevision(checkout);
  return { revisionNumber: number, acceptedTotal: total, currency: transactionCurrency, termsHash, policyVersion: "checkout-v1" };
};
const accepted = (...offers: CheckoutOffer[]) => {
  const checkout = create(...offers);
  expect(acceptRevision(checkout, acceptance(checkout), now)).toBeNull();
  return checkout;
};
const paying = (...offers: CheckoutOffer[]) => {
  const checkout = accepted(...offers);
  expect(beginPayment(checkout, `payment-${checkout.id}`, true, now)).toBeNull();
  return checkout;
};
const captured = { status: "Captured", returnReference: "return-1", errorCode: null } as const;
const booking = (...offers: CheckoutOffer[]) => {
  const checkout = paying(...offers);
  expect(recordPayment(checkout, captured, now)).toBeNull();
  expect(beginBooking(checkout, now)).toBeNull();
  return checkout;
};

describe("checkout rules", () => {
  it.each([
    ["two hotels", [hotel, { ...hotel, offerId: "hotel-2" }], "invalid_checkout_composition"],
    ["mixed currencies", [hotel, { ...flight, currency: "NZD" }], "checkout_currency_mismatch"],
    ["a free offer", [{ ...hotel, minimumTotal: 0 }], "checkout_price_invalid"],
    ["a negative price", [{ ...hotel, minimumTotal: -1 }], "checkout_price_invalid"],
    ["part of a cent", [{ ...hotel, minimumTotal: 400.001 }], "checkout_price_invalid"],
    ["an expired offer", [{ ...hotel, expiresAt: now.toISOString() }], "checkout_offer_expired"],
  ])("refuses %s", (_, offers, code) => {
    expect(attempt(...(offers as CheckoutOffer[]))).toEqual({ ok: false, code });
  });

  it.each<Partial<CheckoutOffer>>([
    { minimumTotal: 440 }, { offerId: "hotel-2" }, { providerBinding: "Example:hotel-2" }, { providerRevision: "hotel-r2" },
    { productDetail: "Another room" }, { termsHash: "other" },
  ])("asks again after %j", (change) => {
    const checkout = accepted(hotel);
    expect(repriceCheckout(checkout, [{ ...hotel, ...change }], now)).toBeNull();
    expect(checkout).toMatchObject({ status: "AwaitingAcceptance", acceptance: null });
    expect(currentRevision(checkout).number).toBe(2);
  });

  it("asks again when any flight of a journey changed, but not when the offer only stands longer", () => {
    const leg = (origin: string, destination: string, change: object = {}) => ({ origin, destination, departure: "2027-02-11T08:10:00+11:00", arrival: "2027-02-11T09:40:00+11:00", marketingCarrier: "ZZ", operatingCarrier: "ZZ", flightNumber: "1", ...change });
    const facts = (change: object = {}) => ({ product: "Flight" as const, carrier: "Example", ways: [[leg("SYD", "MEL"), leg("MEL", "HBA", change)]], terms: "Terms" });
    const checkout = accepted({ ...flight, facts: facts() });
    expect(repriceCheckout(checkout, [{ ...flight, facts: facts({ originName: "Melbourne" }), expiresAt: "2026-07-29T12:45:00.000Z" }], now)).toBeNull();
    expect([checkout.status, currentRevision(checkout).number]).toEqual(["ReadyForPayment", 1]);
    for (const change of [{ flightNumber: "2" }, { arrival: "2027-02-11T09:50:00+11:00" }]) {
      const other = accepted({ ...flight, facts: facts() });
      expect(repriceCheckout(other, [{ ...flight, facts: facts(change) }], now)).toBeNull();
      expect([other.status, other.acceptance, currentRevision(other).number]).toEqual(["AwaitingAcceptance", null, 2]);
    }
  });

  it("keeps the acceptance when nothing changed, and refuses a bad new price", () => {
    const checkout = accepted(hotel, flight);
    expect(repriceCheckout(checkout, [flight, hotel], now)).toBeNull();
    expect(checkout.status).toBe("ReadyForPayment");
    expect(repriceCheckout(checkout, [{ ...hotel, minimumTotal: -1 }, flight], now)).toBe("checkout_price_invalid");
    expect(repriceCheckout(checkout, [hotel, { ...flight, currency: "NZD" }], now)).toBe("checkout_currency_mismatch");
    expect(checkout.revisions).toHaveLength(1);
  });

  it("only takes payment for an accepted, unexpired price", () => {
    expect(beginPayment(create(hotel), "payment", true, now)).toBe("checkout_not_ready_for_payment");
    const later = new Date("2026-07-29T13:00:00Z");
    const checkout = create(hotel);
    expect(acceptRevision(checkout, acceptance(checkout), later)).toBe("checkout_expired");
    expect(beginPayment(accepted(hotel), "payment", true, later)).toBe("checkout_expired");
  });

  it("never moves a captured payment backwards", () => {
    const checkout = paying(hotel);
    const processing = { status: "Processing", returnReference: "return-1", errorCode: null } as const;
    expect(recordPayment(checkout, processing, now)).toBeNull();
    expect(recordPayment(checkout, processing, now)).toBeNull();
    expect(recordPayment(checkout, captured, now)).toBeNull();
    for (const report of [processing, { status: "Failed", returnReference: null, errorCode: "declined" } as const]) {
      expect(recordPayment(checkout, report, now)).toBe("invalid_payment_transition");
    }
    expect(checkout.payments).toMatchObject([{ status: "Captured" }]);
  });

  it("completes a trip only when every part is confirmed", () => {
    const checkout = booking(hotel, flight);
    recordBooking(checkout, checkout.components[0]!.id, { status: "Confirmed", reference: "h1", errorCode: null }, now);
    recordBooking(checkout, checkout.components[1]!.id, { status: "Pending", reference: "f1", errorCode: null }, now);
    expect(checkout.status).toBe("BookingPending");
    recordBooking(checkout, checkout.components[1]!.id, { status: "Confirmed", reference: "f1", errorCode: null }, now);
    expect(checkout.status).toBe("Completed");
  });

  it("refunds the failed part and keeps the confirmed one", () => {
    const checkout = booking(hotel, flight);
    recordBooking(checkout, checkout.components[0]!.id, { status: "Confirmed", reference: "h1", errorCode: null }, now);
    recordBooking(checkout, checkout.components[1]!.id, { status: "Failed", reference: null, errorCode: "sold_out" }, now, "Taken");
    expect(checkout.status).toBe("RequiresSupport");
    expect(checkout.components.map((component) => component.status)).toEqual(["Confirmed", "RefundRequired"]);
    expect(checkout.payments[0]!.status).toBe("RefundRequired");
  });

  it.each([
    ["Taken", "RequiresSupport", "RefundRequired", "RefundRequired", ["refund_required"]], ["NotTaken", "Failed", "Failed", "Failed", []],
    ["Unknown", "RequiresSupport", "OutcomeUnknown", "RefundRequired", ["payment_outcome_unknown"]],
  ] as const)("ends a refused booking whose payment is %s", (fate, status, payment, component, reasons) => {
    const checkout = booking(hotel);
    recordBooking(checkout, checkout.components[0]!.id, { status: "Failed", reference: null, errorCode: "sold_out" }, now, fate);
    expect([checkout.status, checkout.payments[0]!.status, checkout.components[0]!.status, checkout.recoveryCases.map(({ reason }) => reason)]).toEqual([status, payment, component, reasons]);
  });

  it("does not touch a refund that staff have recorded when the payment is known at last", () => {
    const checkout = booking(hotel);
    const { id } = checkout.components[0]!;
    recordBooking(checkout, id, { status: "Failed", reference: null, errorCode: "sold_out" }, now, "Unknown");
    oweRefund(checkout, id, { amount: null, fee: null, currency: "AUD", isEstimate: false }, now);
    expect(recordRefundPaid(checkout, id, 0, "staff-1", now)).toBeNull();
    expect(recordPaymentFate(checkout, "Taken", now)).toBe(false);
    expect(checkout.payments[0]!.status).toBe("OutcomeUnknown");
  });

  it("never calls a payment for two bookings refused while one of them stands", () => {
    const checkout = booking(hotel, flight);
    recordBooking(checkout, checkout.components[0]!.id, { status: "Confirmed", reference: "h1", errorCode: null }, now);
    recordBooking(checkout, checkout.components[1]!.id, { status: "Failed", reference: null, errorCode: "sold_out" }, now, "NotTaken");
    expect([checkout.status, checkout.payments[0]!.status]).toEqual(["RequiresSupport", "OutcomeUnknown"]);
    expect(recordPaymentFate(checkout, "NotTaken", now)).toBe(false);
  });

  it("does not accept a confirmation without a reference", () => {
    const checkout = booking(hotel);
    const report = { status: "Confirmed", reference: null, errorCode: null } as const;
    expect(recordBooking(checkout, checkout.components[0]!.id, report, now)).toBe("booking_confirmation_reference_required");
  });

  it("opens one case per reason", () => {
    const checkout = booking(hotel);
    openRecoveryCase(checkout, null, "payment_outcome_unknown", now);
    openRecoveryCase(checkout, null, "payment_outcome_unknown", now);
    openRecoveryCase(checkout, checkout.components[0]!.id, "booking_outcome_unknown", now);
    expect(checkout.recoveryCases).toHaveLength(2);
    expect(checkout).toMatchObject({ status: "RequiresSupport", components: [{ status: "RequiresSupport", failureCode: "booking_outcome_unknown" }] });
  });

  it("does not undo a confirmed booking while the supplier is still working on it", () => {
    const checkout = booking(hotel);
    const component = checkout.components[0]!;
    recordBooking(checkout, component.id, { status: "Confirmed", reference: "h1", errorCode: null }, now);
    applyRetrievedStatus(checkout, component, "Pending", now);
    expect([component.status, checkout.status]).toEqual(["Confirmed", "Completed"]);
    applyRetrievedStatus(checkout, component, "Cancelled", now);
    expect([component.status, checkout.status]).toEqual(["Cancelled", "RequiresSupport"]);
  });
});

describe("checkout storage", () => {
  const database = useDatabase();

  it("reads back what it saved, at every stage", async () => {
    const checkout = create(hotel, flight);
    await saveCheckout(database.db, checkout);
    expect(await loadCheckout(database.db, checkout.id)).toEqual(checkout);
    acceptRevision(checkout, acceptance(checkout), now);
    beginPayment(checkout, "payment-stored", true, now);
    recordPayment(checkout, captured, now);
    beginBooking(checkout, now);
    recordBooking(checkout, checkout.components[0]!.id, { status: "Confirmed", reference: "stored-1", errorCode: null }, now);
    openRecoveryCase(checkout, null, "example", now);
    await saveCheckout(database.db, checkout);
    expect(await loadCheckout(database.db, checkout.id)).toEqual(checkout);
  });

  it("forgets an acceptance after a new price", async () => {
    const checkout = accepted(hotel);
    await saveCheckout(database.db, checkout);
    repriceCheckout(checkout, [{ ...hotel, minimumTotal: 440 }], now);
    await saveCheckout(database.db, checkout);
    expect(await loadCheckout(database.db, checkout.id)).toMatchObject({ acceptance: null, revisions: [{ total: 400 }, { total: 440 }] });
  });

  it("refuses to overwrite someone else's change, even in the same millisecond", async () => {
    const checkout = create(hotel);
    await saveCheckout(database.db, checkout);
    const other = (await loadCheckout(database.db, checkout.id))!;
    acceptRevision(other, acceptance(other), now);
    await saveCheckout(database.db, other);
    openRecoveryCase(checkout, null, "too late", now);
    await expect(saveCheckout(database.db, checkout)).rejects.toThrow(StaleCheckout);
    expect(await loadCheckout(database.db, checkout.id)).toMatchObject({ status: "ReadyForPayment", recoveryCases: [] });
  });
});
