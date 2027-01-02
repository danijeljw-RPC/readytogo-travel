import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { acceptRevision, beginBooking, beginPayment, type CheckoutOffer, createCheckout, currentRevision, recordBooking, recordCancellation, recordPayment } from "../src/booking/checkout.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { type Point, type Stay, stopsOf } from "../src/esim/itinerary.ts";
import type { OfferFacts } from "../src/search/facts.ts";
import type { FlightSegment } from "../src/search/flights.ts";
import { LITEAPI } from "../src/suppliers/liteapi.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, useDatabase } from "./harness.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { SupplierStub } from "./supplier-stub.ts";

/** "AU 03-01 08:00, SG 03-01 13:00 03-01 23:00, GB 03-02 05:00" */
const way = (text: string): Point[] => {
  const points = text.split(", ").map((point) => point.split(" "));
  return points.map(([country, ...times], index) => {
    const moments = [times.slice(0, 2), times.slice(2, 4)].filter(({ length }) => length > 0).map(([date, time]) => `2027-${date}T${time}:00`);
    return { country: country === "?" ? null : country!, arrival: index === 0 ? null : moments[0]!, departure: index === 0 ? moments[0]! : moments[1] ?? null };
  });
};
const stay = (country: string, from: string, to: string): Stay => ({ country, from: `2027-${from}`, to: `2027-${to}` });
const shown = (ways: Point[][], stays: Stay[] = [], end: string | null = null) =>
  stopsOf(ways, stays, end && `2027-${end}`).map(({ place, from, to, isOptional }) => `${place} ${from.slice(5)} ${to.slice(5)}${isOptional ? " optional" : ""}`);

describe("the countries of a booked trip", () => {
  const out = way("AU 03-01 08:00, SG 03-01 13:00 03-01 23:00, GB 03-02 05:00");
  const back = way("GB 03-12 20:00, SG 03-13 16:00 03-13 20:00, AU 03-14 06:00");

  it("are those that it goes to, with the stopovers apart and without home", () => {
    expect(shown([back, out])).toEqual(["SG 03-01 03-01 optional", "GB 03-02 03-12", "SG 03-13 03-13 optional"]);
    expect(shown([out], [], "03-20")).toEqual(["SG 03-01 03-01 optional", "GB 03-02 03-20"]);
    expect(shown([out], [stay("GB", "03-02", "03-09")], "03-20")).toEqual(["SG 03-01 03-01 optional", "GB 03-02 03-09"]);
    expect(shown([way("AU 03-01 08:00, AU 03-01 10:00")])).toEqual([]);
    expect(shown([])).toEqual([]);
    // A trip inside their own country, and one that goes on abroad from there.
    const inside = way("AU 03-01 08:00, AU 03-01 10:00");
    expect(shown([inside], [stay("AU", "03-01", "03-04")])).toEqual([]);
    expect(shown([way("NZ 03-08 08:00, AU 03-08 10:00"), inside], [stay("AU", "03-01", "03-04"), stay("NZ", "03-05", "03-08")])).toEqual(["NZ 03-05 03-08"]);
  });

  it("have a stay on the way, when flights were booked one by one", () => {
    const [first, second] = [way("AU 03-01 08:00, SG 03-01 13:00"), way("SG 03-04 23:00, GB 03-05 05:00")];
    expect(shown([first, second], [stay("SG", "03-01", "03-04")])).toEqual(["SG 03-01 03-04", "GB 03-05 03-05"]);
    expect(shown([first, second])).toEqual(["SG 03-01 03-04", "GB 03-05 03-05"]);
    expect(shown([first, way("SG 03-01 23:00, GB 03-02 05:00")])).toEqual(["SG 03-01 03-01 optional", "GB 03-02 03-02"]);
    // A night at the airport's hotel is a stay.
    expect(shown([out], [stay("SG", "03-01", "03-02")])[0]).toBe("SG 03-01 03-02");
    // The flights say that they are there for longer than the hotel.
    const long = way("AU 03-01 08:00, SG 03-01 13:00 03-04 23:00, GB 03-05 05:00");
    expect(shown([long], [stay("SG", "03-02", "03-03")])).toEqual(["SG 03-01 03-04", "GB 03-05 03-05"]);
    expect(shown([long], [stay("SG", "03-01", "03-02"), stay("MY", "03-02", "03-03"), stay("SG", "03-03", "03-04")])).toEqual(["SG 03-01 03-02", "MY 03-02 03-03", "SG 03-03 03-04", "GB 03-05 03-05"]);
  });

  it("know from flights inside a country that somebody is still there", () => {
    const [there, inside] = [way("AU 03-01 08:00, GB 03-02 05:00"), way("GB 03-08 09:00, GB 03-08 10:00")];
    expect(shown([there, inside], [stay("GB", "03-02", "03-05")])).toEqual(["GB 03-02 03-08"]);
    expect(shown([there, inside], [stay("GB", "03-02", "03-05")], "03-10")).toEqual(["GB 03-02 03-10"]);
    expect(shown([there, inside, way("GB 03-12 08:00, AU 03-13 10:00")])).toEqual(["GB 03-02 03-12"]);
    // The same as part of a longer flight, on the way there and on the way back.
    const [on, home] = [way("AU 03-01 08:00, US 03-01 06:00 03-01 22:00, US 03-02 06:00"), way("US 03-07 22:00, US 03-08 06:00 03-08 09:00, AU 03-09 18:00")];
    expect(shown([on])).toEqual(["US 03-01 03-02"]);
    expect(shown([way("AU 03-01 08:00, GB 03-01 20:00"), home], [stay("GB", "03-01", "03-07")])).toEqual(["GB 03-01 03-07", "US 03-07 03-08"]);
    expect(shown([on, home])).toEqual(["US 03-01 03-08"]);
    // No stopover, when they flew on inside the country.
    expect(shown([way("AU 03-01 08:00, NZ 03-01 13:00"), way("NZ 03-01 15:00, NZ 03-01 16:00"), way("NZ 03-02 08:00, US 03-02 09:00")])).toEqual(["NZ 03-01 03-02", "US 03-02 03-02"]);
    // At home it says nothing about the days abroad.
    expect(shown([way("AU 03-01 06:00, AU 03-01 07:00"), there, way("GB 03-06 08:00, AU 03-07 10:00"), way("AU 03-07 12:00, AU 03-07 13:00")], [], "03-09")).toEqual(["GB 03-02 03-06"]);
  });

  it("count a second visit by itself", () => {
    expect(shown([out, way("GB 03-05 09:00, FR 03-05 11:00"), way("FR 03-08 09:00, GB 03-08 10:00"), back])).toEqual(
      ["SG 03-01 03-01 optional", "GB 03-02 03-05", "FR 03-05 03-08", "GB 03-08 03-12", "SG 03-13 03-13 optional"]);
    expect(shown([way("AU 03-01 08:00, NZ 03-01 13:00"), way("NZ 03-05 08:00, AU 03-05 10:00"), way("AU 04-01 08:00, NZ 04-01 13:00"), way("NZ 04-03 08:00, AU 04-03 10:00")])).toEqual(["NZ 03-01 03-05", "NZ 04-01 04-03"]);
  });

  it("leave no day out when somebody goes on by train", () => {
    expect(shown([way("AU 03-01 08:00, GB 03-02 05:00"), way("FR 03-12 08:00, AU 03-13 10:00")])).toEqual(["GB 03-02 03-12", "FR 03-02 03-12"]);
    expect(shown([way("AU 03-01 08:00, GB 03-02 05:00"), way("FR 03-12 08:00, AU 03-13 10:00")], [stay("GB", "03-02", "03-06"), stay("FR", "03-06", "03-12")])).toEqual(["GB 03-02 03-06", "FR 03-06 03-12"]);
    expect(shown([], [stay("IT", "03-01", "03-10"), stay("VA", "03-04", "03-05")])).toEqual(["IT 03-01 03-04", "VA 03-04 03-05", "IT 03-05 03-10"]);
  });

  it("follow the flights across the date line, and skip what is not known", () => {
    const zoned = (country: string, arrival: string | null, departure: string | null): Point => ({ country, arrival, departure });
    expect(shown([[zoned("NZ", null, "2027-03-12T00:30:00+13:00"), zoned("US", "2027-03-11T10:00:00-10:00", null)], [zoned("AU", null, "2027-03-05T08:00:00+11:00"), zoned("NZ", "2027-03-05T13:00:00+13:00", null)]],
      [stay("US", "03-11", "03-15"), stay("NZ", "03-05", "03-11")])).toEqual(["NZ 03-05 03-12", "US 03-11 03-15"]);
    expect(shown([way("AU 03-01 08:00, ? 03-01 13:00 03-01 23:00, GB 03-02 05:00")])).toEqual(["GB 03-02 03-02"]);
    expect(shown([way("AU 03-01 08:00, AU 03-01 10:00 03-01 12:00, GB 03-02 05:00 03-02 08:00, GB 03-02 09:00")])).toEqual(["GB 03-02 03-02"]);
  });
});

const start = new Date("2027-02-01T00:00:00.000Z");
const flight = (origin: string, departure: string, destination: string, arrival: string): FlightSegment =>
  ({ origin, destination, departure: `2027-${departure}`, arrival: `2027-${arrival}`, marketingCarrier: "ZZ", operatingCarrier: "ZZ", flightNumber: "1" });
const toLondon: OfferFacts = {
  product: "Flight", carrier: "Example", terms: "Basic fare.", ways: [
    [flight("ADL", "03-01T08:00:00+10:30", "SIN", "03-01T13:00:00+08:00"), flight("SIN", "03-01T23:00:00+08:00", "LHR", "03-02T05:00:00Z")],
    [flight("LHR", "03-12T20:00:00Z", "SIN", "03-13T16:00:00+08:00"), flight("SIN", "03-13T20:00:00+08:00", "ADL", "03-14T06:00:00+10:30")],
  ],
};
const inn = (from: string, to: string): OfferFacts => ({ product: "Hotel", property: "London Inn", room: "Queen", checkIn: `2027-${from}`, checkOut: `2027-${to}`, terms: "Room only." });

describe("eSIMs for a trip", () => {
  const database = useDatabase();
  let now = start;
  let stub = new SupplierStub();
  let supplier = new FakeEsimGo();
  const app = () => testClient(database.db, { now: () => now, suppliers: stub.suppliers(), esims: supplier.settings });
  const send = (method: string, path: string, body?: unknown, as = "ann") => app().as(as).send(method, path, body, { "idempotency-key": randomUUID() });
  const customer = async (subject: string) => (await send("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true }, subject)).body.id as string;
  let ann: string;
  let trip: string;
  const hotelIn = (country: string | null, reference: string) => stub.reply(`GET /v3.0/bookings/${reference}`, { data: { bookingId: reference, hotel: { name: "London Inn", country } } });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    now = start;
    [stub, supplier] = [new SupplierStub(), new FakeEsimGo()];
    supplier.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, consumer.customers, booking.checkout_sessions, fx.rates cascade");
    await clearShop(database.db);
    await trustSupplier(database.db, start, "AUD");
    for (const [code, country] of [["ADL", "AU"], ["SIN", "SG"], ["LHR", "GB"]]) stub.reply(`GET /v3.0/data/flights/airports/iatas/${code}`, { data: [{ iata: code, name: `${code} Airport`, country }] });
    ann = await customer("ann");
    await customer("bo");
    trip = (await send("POST", "/trips", { title: "London", startDate: "2027-03-01", endDate: "2027-03-14" })).body.id;
  });
  /** A paid and confirmed booking. Its supplier's reference is the one that is given back. */
  const book = async (facts: OfferFacts, people = 2) => {
    const offer: CheckoutOffer = {
      product: facts.product, offerId: randomUUID(), providerBinding: `${LITEAPI}:x`, productDetail: "x", minimumTotal: 100, breakdown: null, currency: "AUD", facts, termsHash: "terms", providerRevision: "r1",
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    };
    const travellers = travellerIds.slice(0, people).map((travellerId) => ({ offerId: offer.offerId, travellerId, givenName: "A", familyName: "B", isMinor: false, guardianAuthorityConfirmedAt: null, ageAtTravel: null, roomNumber: null, isLead: false }));
    const made = createCheckout({ customerId: ann, tripId: trip, locale: "en-AU" }, [offer], travellers, now);
    if (!made.ok) throw new Error(made.code);
    const { checkout } = made;
    const { number, total, transactionCurrency: currency, termsHash } = currentRevision(checkout);
    const reference = `ref-${checkout.components[0]!.id}`;
    expect([
      acceptRevision(checkout, { revisionNumber: number, acceptedTotal: total, currency, termsHash, policyVersion: "checkout-v1" }, now), beginPayment(checkout, `payment-${checkout.id}`, true, now),
      recordPayment(checkout, { status: "Captured", returnReference: `return-${checkout.id}`, errorCode: null }, now), beginBooking(checkout, now),
      recordBooking(checkout, checkout.components[0]!.id, { status: "Confirmed", reference, errorCode: null }, now),
    ]).toEqual([null, null, null, null, null]);
    await saveCheckout(database.db, checkout);
    return { id: checkout.id, reference };
  };
  const travellerIds = [randomUUID(), randomUUID(), randomUUID()];
  const planned = async () => (await send("GET", `/esims/trips/${trip}`)).body;

  it("start from what is booked, with a stopover in Singapore that can be left out", async () => {
    await book(toLondon);
    const { reference } = await book(inn("03-02", "03-12"), 1);
    hotelIn("gb", reference);
    expect(await planned()).toEqual({
      tripId: trip, from: "2027-03-01", to: "2027-03-13", travellers: 2, unplaced: [], stops: [
        { place: "SG", from: "2027-03-01", to: "2027-03-01", isOptional: true }, { place: "GB", from: "2027-03-02", to: "2027-03-12", isOptional: false },
        { place: "SG", from: "2027-03-13", to: "2027-03-13", isOptional: true }],
    });
    // On the way already.
    now = new Date("2027-03-05T12:00:00Z");
    expect(await planned()).toMatchObject({ from: "2027-03-05", stops: [{ place: "GB", from: "2027-03-05", to: "2027-03-12" }, { place: "SG" }] });
    // West of here it can still be the day before. The app knows which day it is there.
    now = new Date("2027-03-14T02:00:00Z");
    expect(await planned()).toMatchObject({ from: "2027-03-13", to: "2027-03-13", stops: [{ place: "SG" }] });
    now = new Date("2027-03-06T02:00:00Z");
    expect(await planned()).toMatchObject({ from: "2027-03-05", stops: [{ place: "GB", from: "2027-03-05", to: "2027-03-12" }, { place: "SG" }] });
    now = new Date("2027-04-05T12:00:00Z");
    expect(await planned()).toMatchObject({ from: null, to: null, stops: [], unplaced: [] });
  });

  it("leave out a booking only once the supplier has taken its cancellation", async () => {
    const { reference } = await book(inn("03-02", "03-12"));
    hotelIn("GB", reference);
    const asked = (acceptedAt: string | null) => database.db.run("update booking.component_bookings set cancellation_request = $1",
      [JSON.stringify({ id: randomUUID(), requestedAt: now.toISOString(), acceptedAt, refundAmount: 1, cancellationFee: 0, currency: "AUD", isEstimate: false })]);
    await asked(null);
    expect((await planned()).stops).toMatchObject([{ place: "GB" }]);
    await asked(now.toISOString());
    expect((await planned()).stops).toEqual([]);
  });

  it("name what nobody can place, and know only the dates without a booking", async () => {
    const empty = await planned();
    expect(empty).toEqual({ tripId: trip, from: "2027-03-01", to: "2027-03-14", travellers: 1, stops: [], unplaced: [] });
    const { reference } = await book(inn("03-02", "03-12"));
    hotelIn(null, reference);
    stub.reply("GET /v3.0/data/flights/airports/iatas/SIN", { data: [] });
    await book(toLondon);
    const plan = await planned();
    expect(plan.stops).toEqual([{ place: "GB", from: "2027-03-02", to: "2027-03-12", isOptional: false }]);
    expect(plan.unplaced).toEqual(["SIN", "London Inn"]);
    const never = (await send("POST", "/trips", { title: "Some day" })).body.id;
    const undated = (await send("GET", `/esims/trips/${never}`)).body;
    expect(undated).toMatchObject({ from: null, to: null });
    // More than a year apart is no trip that plans can be found for.
    hotelIn("GB", (await book({ ...inn("03-02", "03-12"), checkIn: "2028-06-01", checkOut: "2028-06-03" } as OfferFacts)).reference);
    stub.reply("GET /v3.0/data/flights/airports/iatas/ADL", { data: [] });
    const long = await planned();
    expect(long).toMatchObject({ from: null, to: null, stops: [{ place: "GB", from: null, to: null }] });
    expectSchema(schemas.EsimTripPlan!, [empty, plan, undated, long], "trip");
  });

  it("are only for the customer whose trip it is", async () => {
    for (const [id, as] of [[trip, "bo"], [randomUUID(), "ann"]] as const) expect(await send("GET", `/esims/trips/${id}`, undefined, as)).toMatchObject({ status: 404, body: { code: "trip_not_found" } });
    expect((await send("GET", "/esims/trips/x")).status).toBe(404);
    expect((await app().send("GET", `/esims/trips/${trip}`)).status).toBe(401);
    expect(await testClient(database.db, { esimsEnabled: false }).as("ann").send("GET", `/esims/trips/${trip}`)).toMatchObject({ status: 404, body: { code: "esims_off" } });
  });

  it("stand by themselves when the hotel is cancelled", async () => {
    await database.db.run("insert into fx.rates (currency, per_eur, source, as_of, created_at) values ('AUD', 1.6, 'ECB', '2027-01-31', $1), ('USD', 1.1, 'ECB', '2027-01-31', $1)", [new Date(start.getTime() - 60_000)]);
    const { id, reference } = await book(inn("03-02", "03-12"));
    hotelIn("GB", reference);
    const plan = await sell(database.db, now, ["GB"], { prices: { AUD: 3000 } });
    supplier.prices[plan.sku] = 4;
    const wanted = { currency: "AUD", devices: [{ count: 1, plans: [{ planId: plan.productId, versionId: plan.versionId, places: ["GB"], from: "2027-03-02", to: "2027-03-12" }] }], tripId: trip };
    expect(await send("POST", "/esims/quotes", { ...wanted, tripId: randomUUID() })).toMatchObject({ status: 404, body: { code: "trip_not_found" } });
    expect(await send("POST", "/esims/quotes", wanted, "bo")).toMatchObject({ status: 404, body: { code: "trip_not_found" } });
    const quote = await send("POST", "/esims/quotes", wanted);
    expect(quote).toMatchObject({ status: 201, body: { tripId: trip, checkoutId: null } });
    const order = await send("POST", "/esims/orders", { quoteId: quote.body.id, total: 30, devicesAreReady: true });
    expect(order).toMatchObject({ status: 201, body: { tripId: trip, status: "AwaitingPayment" } });
    const ofTrip = async (of: string) => (await send("GET", `/esims/orders?tripId=${of}`)).body.orders;
    expect(await ofTrip(trip)).toEqual([order.body]);
    expect(await ofTrip(randomUUID())).toEqual([]);
    expect((await send("GET", "/esims/orders?tripId=x")).status).toBe(400);

    const checkout = (await loadCheckout(database.db, id))!;
    recordCancellation(checkout, checkout.components[0]!, now);
    await saveCheckout(database.db, checkout);
    expect(await planned()).toMatchObject({ stops: [], travellers: 1 });
    expect(await ofTrip(trip)).toEqual([order.body]);
  });
});
