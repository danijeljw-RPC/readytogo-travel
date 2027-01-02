import { beforeEach, describe, expect, it, vi } from "vitest";
import { findOffer, type IssuedOffer } from "../src/search/offers.ts";
import { verifyLiteApiFlight } from "../src/search/liteapi-flights.ts";
import { createLiteApiClient } from "../src/suppliers/liteapi.ts";
import { useDatabase } from "./harness.ts";
import { acceptanceOf, paymentRequest, startJourney } from "./journey.ts";
import { recording, SupplierStub } from "./supplier-stub.ts";

const [verify, prebook] = ["POST /v3.0/flights/verify", "POST /v3.0/flights/prebooks"];
const gone = { error: { code: 42004, description: "The offer has expired or is invalid", message: "offer expired" } };

describe("what a flight supplier says when it is asked again", () => {
  const offer = {
    supplierOfferId: "offer-1", currency: "AUD", party: { adults: 1, childAges: [], infants: 0, rooms: 0 },
    facts: { product: "Flight", carrier: "Jetstar Airways", terms: "", ways: [[{ origin: "SYD", destination: "AVV", departure: "2027-03-10T09:00:00+11:00", arrival: "", marketingCarrier: "JQ", operatingCarrier: "JQ", flightNumber: "1" }]] },
  } as unknown as IssuedOffer;
  const ask = (stub: SupplierStub) => verifyLiteApiFlight(createLiteApiClient(stub.fetch as never, "sand_test"), new Map(), offer);
  const reply = (change: (journey: any) => void = () => {}) => {
    const stub = new SupplierStub();
    const body = JSON.parse(recording("flight-verify"));
    change(body.data[0].journey);
    stub.reply(verify, body);
    return stub;
  };

  it("says who sells and flies it, on which fare, and whether membership numbers are passed on", async () => {
    const loyalty = async (change?: (journey: any) => void) => (await ask(reply(change))).passengers.loyalty;
    expect(await loyalty()).toEqual({ isForwarded: true, flights: [{ marketing: "JQ", operating: "JQ", bookingCode: null, fareFamily: "Starter" }] });
    expect(await loyalty((journey) => {
      delete journey.loyaltyProgramsSupported;
      delete journey.segments[0].carrier.operatingCode;
      journey.segmentFares = [{ segmentKey: "other", bookingCode: "J", fareFamily: "Max" }, { segmentKey: journey.segments[0].segmentKey, bookingCode: "K", fareFamily: "Flex" }];
    })).toEqual({ isForwarded: null, flights: [{ marketing: "JQ", operating: null, bookingCode: "K", fareFamily: "Flex" }] });
    expect(await loyalty((journey) => { journey.fare.mixedFareFamily = true; })).toMatchObject({ flights: [{ fareFamily: null }] });
  });

  it("is read from a real answer of its sandbox", async () => {
    const stub = reply();
    expect(await ask(stub)).toMatchObject({
      total: 119.03, currency: "AUD", breakdown: { base: 93.87, taxes: 25.16, fees: 0 }, carrier: "Jetstar Airways",
      terms: expect.stringMatching(/^Starter fare\. /), expiresAt: new Date("2027-01-01T17:39:01.432Z"),
      ways: [[{ origin: "SYD", destination: "AVV", flightNumber: "605", departure: "2027-03-10T08:10:00+11:00", arrival: "2027-03-10T09:45:00+11:00" }]],
    });
    expect(stub.last(verify).body).toEqual({ offerId: "offer-1" });
  });

  it.each<[string, string, (journey: any) => void]>([
    ["another route", "NotFound", ({ segments }) => { segments[0].destinationCode = "SYD"; }],
    ["another day", "NotFound", ({ segments }) => { segments[0].departureTime = "2027-03-11T08:10:00"; segments[0].arrivalTime = "2027-03-11T09:45:00"; }],
    ["no price", "Unavailable", ({ pricing }) => { delete pricing.display.total; }],
    ["a flight without times", "Unavailable", ({ segments }) => { delete segments[0].departureTime; }],
    ["other people", "Unavailable", ({ passengers }) => { passengers.adults = 2; }],
  ])("is not used with %s", async (_, kind, change) => {
    await expect(ask(reply(change))).rejects.toMatchObject({ kind });
  });
});

describe("a flight that is checked before it is paid for", () => {
  const database = useDatabase();
  beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade"));

  /** The flight as it was found, with something else about it. */
  const now = (change: (journey: any) => void) => {
    const [found] = JSON.parse(recording("flight-rates")).data[0].journeys;
    const journey = { ...found.cheapestOffer, segments: found.segments };
    change(journey);
    return { data: [{ journey }] };
  };
  const changes: [string, (journey: any) => void, object][] = [
    ["a higher fare", ({ pricing }) => { pricing.display.total = 150; }, { total: 150 }],
    ["a lower fare", ({ pricing }) => { pricing.display.total = 99.5; }, { total: 99.5 }],
    ["a later arrival", ({ segments }) => { segments[0].arrivalTime = "2027-02-11T23:25:00"; }, { total: 119.36 }],
    ["another flight number", ({ segments }) => { segments[0].flight.marketingNumber = "615"; }, { total: 119.36 }],
    ["other conditions", ({ terms }) => { terms.changeable = false; }, { total: 119.36 }],
  ];
  const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try { return await work(); } finally { warnings.mockRestore(); }
  };

  it("goes on unchanged, and stands for as long as the supplier says now", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(false);
    app.supplier.reply(verify, now((journey) => { journey.expiration = "2026-12-28T08:40:00.500Z"; }));
    const checkout = await app.ok("POST", "/checkouts", app.createBody(input));
    expect(checkout.currentRevision).toMatchObject({ number: 1, total: 119.36, expiresAt: "2026-12-28T08:40:00.000Z" });
    await app.accept(checkout);
    // A later end is nothing to accept again.
    app.supplier.reply(verify, now((journey) => { journey.expiration = "2026-12-28T08:55:00Z"; }));
    const ready = { id: checkout.id, travellerId: input.travellerId, componentId: checkout.components[0].id };
    await app.openPayment(ready);
    const sent = app.supplier.calls.map(({ route }) => route);
    expect(app.supplier.count(verify)).toBe(2);
    expect(sent.lastIndexOf(verify)).toBeLessThan(sent.indexOf(prebook));
    expect(app.supplier.last(prebook).body.offerId).toBe(app.supplier.last(verify).body.offerId);
    expect((await app.get(ready)).currentRevision.number).toBe(1);
  });

  it.each(changes)("says so when it has %s by the time it is chosen", async (_, change, revision) => {
    const app = startJourney(database.db);
    const input = await app.prepare(false);
    app.supplier.reply(verify, now(change));
    const checkout = await app.ok("POST", "/checkouts", app.createBody(input));
    expect(checkout).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2, ...revision } });
    // The price from the results cannot be accepted any more.
    expect((await app.send("POST", `/checkouts/${checkout.id}/acceptance`, { ...acceptanceOf(checkout), revisionNumber: 1 })).body.code).toBe("checkout_acceptance_mismatch");
    await app.accept(checkout);
    await app.ok("GET", `/checkouts/${checkout.id}`);
  });

  it.each(changes)("is accepted again when it has %s just before payment", async (_, change, revision) => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(false);
    app.supplier.reply(verify, now(change));
    const pay = () => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));
    const refused = await pay();
    expect([refused.status, refused.body.code]).toEqual([409, "price_acceptance_required"]);
    expect(app.supplier.count(prebook)).toBe(0);
    const latest = await app.get(checkout);
    expect(latest).toMatchObject({ status: "AwaitingAcceptance", payments: [], currentRevision: { number: 2, ...revision } });
    await app.accept(latest);
    app.supplier.reply(prebook, recording("flight-prebook").replace("119.36", String(latest.currentRevision.total)));
    expect((await pay()).status).toBe(200);
  });

  it.each<[string, (app: ReturnType<typeof startJourney>) => void, number, string]>([
    ["is sold out", ({ supplier }) => supplier.reply(verify, gone, 404), 409, "checkout_offer_unavailable"],
    ["is not answered for", ({ supplier }) => supplier.fail(verify), 502, "supplier_unavailable"],
    ["fails at the airline", ({ supplier }) => supplier.reply(verify, { error: { code: 52023, message: "provider error" } }, 502), 502, "supplier_unavailable"],
  ])("takes no payment when it %s, and can be tried again", async (_, stop, status, code) => {
    const app = startJourney(database.db);
    const input = await app.prepare(false);
    const again = startJourney(database.db);
    const checkout = await again.acceptOffer(false);
    for (const { supplier } of [app, again]) stop({ supplier } as typeof app);
    const [create, pay] = [
      () => app.send("POST", "/checkouts", app.createBody(input), "same-key-for-create"),
      () => again.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout), "same-key-for-payment"),
    ];
    for (const attempt of [create, pay]) {
      const refused = await quietly(attempt);
      expect([refused.status, refused.body.code]).toEqual([status, code]);
    }
    expect(await app.ok("GET", `/trips/${input.tripId}/checkouts`).catch(() => [])).toEqual([]);
    expect(app.supplier.count(prebook) + again.supplier.count(prebook)).toBe(0);
    expect(await database.db.query("select 1 from booking.payment_attempts")).toEqual([]);
    for (const { supplier } of [app, again]) supplier.reply(verify, now(() => {}));
    expect((await create()).status).toBe(201);
    expect((await pay()).status).toBe(200);
  });

  it("is not sold once the supplier says that its offer has ended", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(false);
    app.supplier.reply(verify, now((journey) => { journey.expiration = "2026-12-28T07:00:00Z"; }));
    const refused = await app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));
    expect([refused.status, refused.body.code, app.supplier.count(prebook)]).toEqual([400, "checkout_offer_expired", 0]);
  });

  it("can be paid for after its first end, for as long as the supplier says now", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(false);
    app.supplier.reply(verify, now((journey) => { journey.expiration = "2026-12-28T08:10:00Z"; }));
    const checkout = await app.ok("POST", "/checkouts", app.createBody(input));
    await app.accept(checkout);
    app.advance(9);
    app.supplier.reply(verify, now((journey) => { journey.expiration = "2026-12-28T08:30:00Z"; }));
    app.supplier.fail(prebook);
    const pay = () => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest({ id: checkout.id, travellerId: input.travellerId, componentId: "" }));
    expect((await quietly(pay)).status).toBe(502);
    app.advance(5);
    app.supplier.reply(prebook, recording("flight-prebook"));
    expect((await pay()).status).toBe(200);
    expect(await app.ok("GET", `/checkouts/${checkout.id}`)).toMatchObject({ status: "PaymentPending", currentRevision: { number: 1, expiresAt: "2026-12-28T08:30:00.000Z" } });
  });

  it("keeps what was said for whoever asks next", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(false);
    app.supplier.reply(verify, now(({ segments, pricing }) => { segments[0].arrivalTime = "2027-02-11T23:25:00"; pricing.display.total = 150; }));
    await app.ok("POST", "/checkouts", app.createBody(input));
    expect(await findOffer(database.db, input.offerId)).toMatchObject({ total: 150, supplierOfferId: "supplier-flight-offer", facts: { ways: [[{ arrival: "2027-02-11T23:25:00+11:00" }]] } });
  });
});
