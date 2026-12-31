import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { Services } from "../src/lib/api.ts";
import type { Db } from "../src/lib/db.ts";
import { testClient, testPayments } from "./harness.ts";
import { SupplierStub } from "./supplier-stub.ts";

export interface JourneyCheckout { id: string; travellerId: string; componentId: string }

/** One customer going from search to a paid booking, with only the suppliers' HTTP replaced. */
export function startJourney(db: Db, options: { duffel?: boolean; payments?: Partial<Services["payments"]>; subject?: string } = {}) {
  const supplier = new SupplierStub();
  const suppliers = supplier.suppliers(options.duffel ? { duffel: true } : { liteApi: true });
  let now = new Date("2026-12-28T08:00:00.123Z");
  const services = { db, suppliers, now: () => now, payments: { ...testPayments, ...options.payments }, couponsEnabled: true, rewardsEnabled: true, pointsAtCheckoutEnabled: true };
  const everyone = testClient(db, services);
  const subject = options.subject ?? `customer-${randomUUID()}`;
  const customer = everyone.as(subject);

  const send = (method: string, path: string, body?: unknown, key: string = randomUUID()) =>
    customer.send(method, path, body, { "idempotency-key": key });
  const ok = async (method: string, path: string, body?: unknown) => {
    const reply = await send(method, path, body);
    expect(reply.status, `${method} ${path}: ${JSON.stringify(reply.body)}`).toBeLessThan(300);
    return reply.body;
  };
  const search = (hotel: boolean) => hotel
    ? ok("POST", "/search/hotels", {
      destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 1, childAges: [], rooms: 1,
      requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1",
    })
    : ok("POST", "/search/flights", {
      legs: [{ origin: "SYD", destination: "AVV", departureDate: "2027-02-11" }], adults: 1, children: 0, infants: 0,
      cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU",
    });
  const accept = (checkout: any) => ok("POST", `/checkouts/${checkout.id}/acceptance`, acceptanceOf(checkout));

  /** Everything a checkout needs: a profile, a trip, a traveller and one offer. */
  const prepare = async (hotel: boolean) => {
    await ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    const trip = await ok("POST", "/trips", { title: "Melbourne", startDate: "2027-02-11", endDate: "2027-02-13" });
    const traveller = await ok("POST", "/travellers", {
      givenName: "Marlowe", familyName: "Pemberton", isMinor: false, guardianAuthorityConfirmed: false,
    });
    const offerId: string = (await search(hotel)).offers[0].offerId;
    return { tripId: trip.id as string, travellerId: traveller.id as string, offerId };
  };
  const createBody = (input: { tripId: string; travellerId: string; offerId: string }) =>
    ({ tripId: input.tripId, offerIds: [input.offerId], travellerAssignments: [{ travellerId: input.travellerId }] });

  const acceptOffer = async (hotel: boolean): Promise<JourneyCheckout> => {
    const input = await prepare(hotel);
    const checkout = await ok("POST", "/checkouts", createBody(input));
    await accept(checkout);
    return { id: checkout.id, travellerId: input.travellerId, componentId: checkout.components[0].id };
  };
  /** Opens the payment session and returns the path of the hosted page. */
  const openPayment = async (checkout: JourneyCheckout, details: PaymentDetails = {}): Promise<string> => {
    const { paymentSession } = await ok("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout, details));
    return new URL(paymentSession.paymentUrl).pathname;
  };

  return {
    supplier, services, subject, everyone, customer, send, ok, search, accept, prepare, createBody, acceptOffer, openPayment,
    get: (checkout: JourneyCheckout) => ok("GET", `/checkouts/${checkout.id}`),
    page: (path: string) => everyone.send("GET", path),
    advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); },
  };
}

export const acceptanceOf = (checkout: any) => ({
  revisionNumber: checkout.currentRevision.number, acceptedTotal: checkout.currentRevision.total,
  currency: checkout.currentRevision.currency, termsHash: checkout.currentRevision.termsHash, policyVersion: "checkout-v1",
});

export interface PaymentDetails { dateOfBirth?: string; returnTo?: string; gender?: string; title?: string | null }
export const paymentRequest = (checkout: JourneyCheckout, { dateOfBirth = "1990-04-12", returnTo, gender = "X", title = "mr" }: PaymentDetails = {}) => ({
  contact: { givenName: "Marlowe", familyName: "Pemberton", email: "traveller@example.com", phoneCountryCode: "61", phoneNumber: "491570156" },
  passengers: [{ travellerId: checkout.travellerId, dateOfBirth, gender, nationality: "AU", title }],
  returnTo: returnTo ?? null,
});
