import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

(["info", "warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const [search, verify, prebook] = ["POST /v3.0/flights/rates", "POST /v3.0/flights/verify", "POST /v3.0/flights/prebooks"];

interface Change { family?: string; cabins?: (string | undefined)[]; families?: string[]; left?: number; refundable?: boolean; currency?: string; seats?: string; features?: [string, string][] }

describe("fares for the same flights", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    app = startJourney(database.db);
  });

  const recorded = JSON.parse(recording("flight-rates")).data[0].journeys[0];
  const [avalon] = recorded.segments;
  /** Sydney to Avalon by way of Singapore, which another airline flies for the second half. */
  const segments = [
    { ...avalon, segmentKey: "a", destinationCode: "SIN", departureTime: "2027-02-11T09:00:00", arrivalTime: "2027-02-11T14:00:00" },
    { ...avalon, segmentKey: "b", originCode: "SIN", departureTime: "2027-02-11T16:00:00", arrivalTime: "2027-02-12T02:00:00", carrier: { marketingCode: "JQ", marketingName: "Jetstar Airways", operatingCode: "QF", operatingName: "Qantas" } },
  ];
  const fare = (offerId: string, total: number, { family = offerId, cabins = ["Economy", "Economy"], families = [family, family], left = 9, refundable = false, currency = "AUD", seats, features = [] }: Change = {}) => ({
    ...recorded.cheapestOffer, offerId, pricing: { display: { total, currency, base: total, taxes: 0, fees: 0 } },
    fare: { family, mixedCabin: new Set(cabins).size > 1, mixedFareFamily: new Set(families).size > 1, seatsRemaining: left, features: features.map(([type, status]) => ({ type, status })) },
    terms: { refundable, changeable: refundable }, ...(seats ? { seats: { seatReservation: { status: seats } } } : {}),
    segmentFares: segments.map(({ segmentKey }, index) => ({ segmentKey, cabin: cabins[index], fareFamily: families[index], bookingCode: "Y" })),
  });
  type Fare = ReturnType<typeof fare>;
  const sells = (...offers: Fare[]) => {
    app.supplier.reply("GET /v3.0/data/flights/airports/iatas/SIN", { data: [{ iata: "SIN", name: "Changi", tz: "Asia/Singapore" }] });
    app.supplier.reply(search, { data: [{ journeys: [{ journeyKey: "one", segments, cheapestOffer: { ...offers[0], offerId: "cheapest" }, offers }] }] });
  };
  /** What the final check says about a fare. */
  const checks = (offer: Fare, flights: object[] = segments) => app.supplier.reply(verify, { data: [{ journey: { ...offer, offerId: undefined, segments: flights } }] });
  const found = async () => (await app.search(false)).offers;
  const business = ["Business", "Business"];

  it("are listed with the cheapest of the cabin that was asked for", async () => {
    sells(
      fare("Lite", 500, { left: 4 }), fare("Lite copy", 510, { family: "lite" }), fare("Flex", 700, { refundable: true, seats: "included", features: [["lounge", "not-offered"], ["priority_boarding", "chargeable"], ["mileage_accrual", "included"], ["unheard_of", "included"]] }),
      fare("Mixed", 1200, { cabins: ["Economy", "Business"], families: ["Lite", "Business Saver"] }), fare("Business", 2000, { cabins: business, seats: "chargeable", features: [["lounge", "included"]] }));
    const [offer, ...rest] = await found();
    expect(rest).toEqual([]);
    expect(app.supplier.last(search).body).toMatchObject({ cabinClass: "ECONOMY", filters: { cabinClass: "ECONOMY", cabinClassMatch: "at_least" } });
    expect(offer).toMatchObject({ price: { minimumTotal: 500 }, fare: { name: "Lite" }, seatsLeft: 4, perks: [], segments: [{ cabin: "Economy" }, { cabin: "Economy", operatedBy: "Qantas" }] });
    expect(offer.otherFares.map(({ fare: { name }, price, cabins, perks }: any) => [name, price.minimumTotal, cabins, perks])).toEqual([
      ["Flex", 700, ["Economy", "Economy"], [{ kind: "SeatChoice", status: "Included" }, { kind: "Lounge", status: "NotOffered" }, { kind: "PriorityBoarding", status: "Paid" }]],
      // Each flight keeps its own cabin and name.
      ["Lite / Business Saver", 1200, ["Economy", "Business"], []],
      ["Business", 2000, business, [{ kind: "SeatChoice", status: "Paid" }, { kind: "Lounge", status: "Included" }]],
    ]);
    expect(offer.otherFares[0].fare.refund.allowed).toBe(true);
    expectSchema(schemas["OtherFare"]!["properties"]!["perks"]!, offer.otherFares.map(({ perks }: any) => perks), "perks");
    for (const other of offer.otherFares) expect(Object.keys(other).sort()).toEqual([...schemas["OtherFare"]!.required!].sort());
    expect(Object.keys(offer).sort()).toEqual([...schemas["FlightOfferHttpResponse"]!.required!].sort());
  });

  it("are none when the airline sells only one, or says nothing about cabins", async () => {
    sells(fare("Lite", 500, { cabins: [undefined, undefined], left: undefined as never }));
    expect(await found()).toMatchObject([{ otherFares: [], segments: [{ cabin: null }, { cabin: null }] }]);
  });
  it("count every stop, also those under one flight number", async () => {
    sells(fare("Lite", 500));
    app.supplier.reply(search, { data: [{ journeys: [{ segments: [segments[0], { ...segments[1], stopCount: 1, stops: [{ airportCode: "DRW", airportName: "Darwin" }, {}] }], cheapestOffer: fare("Lite", 500) }] }] });
    expect(await found()).toMatchObject([{ stops: 2, segments: [{ stopsAt: [] }, { stopsAt: ["DRW"] }] }]);
  });
  it("do not bring up flights without a fare in that cabin", async () => {
    sells(fare("Mixed", 400, { cabins: ["Economy", "Business"] }), fare("Business", 2000, { cabins: business }));
    expect(await found()).toEqual([]);
  });
  it("are only compared in one currency, and leave room for every cabin", async () => {
    sells(...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((each) => fare(`Economy ${each}`, 500 + each)), fare("Business", 2000, { cabins: business }), fare("Foreign", 400, { currency: "USD" }));
    const [offer] = await found();
    expect(offer.fare.name).toBe("Economy 1");
    expect(offer.otherFares.map((other: any) => other.fare.name)).toEqual(["Economy 2", "Economy 3", "Economy 4", "Economy 5", "Economy 6", "Economy 7", "Business"]);
  });

  /** Starts a checkout for the other fare of the first flight. */
  const choose = async (): Promise<{ checkout: any; input: any }> => {
    const input = await app.prepare(false);
    const [offer] = await found();
    const checkout = await app.send("POST", "/checkouts", app.createBody({ ...input, offerId: offer.otherFares.at(-1).offerId }));
    return { checkout, input };
  };
  const [lite, flex] = [fare("Lite", 500), fare("Business Flex", 2000, { cabins: business, refundable: true })];

  it("are booked as the one that was chosen", async () => {
    sells(lite, flex);
    checks(flex);
    const { checkout: { body } } = await choose();
    expect(body.currentRevision).toMatchObject({ total: 2000, components: [{ flight: { fare: { name: "Business Flex" }, ways: [[{ cabin: "Business" }, { cabin: "Business" }]] } }] });
    expect(app.supplier.last(verify).body.offerId).toBe("Business Flex");
    await app.accept(body);
    const chosen: JourneyCheckout = { id: body.id, travellerId: body.travellers[0].travellerId, componentId: body.components[0].id };
    app.supplier.reply(prebook, { data: [{ ...JSON.parse(recording("flight-prebook")).data[0], pricing: flex.pricing }] });
    await app.send("POST", `/checkouts/${chosen.id}/payment-session`, {
      contact: { givenName: "Marlowe", familyName: "Pemberton", email: "traveller@example.com", phoneCountryCode: "61", phoneNumber: "491570156" },
      passengers: [{ travellerId: chosen.travellerId, dateOfBirth: "1990-04-12", gender: "X", nationality: "AU", title: "mr" }], returnTo: null });
    expect(app.supplier.last(prebook).body.offerId).toBe("Business Flex");
  });

  it("that are sold out cannot be chosen, and nothing takes their place", async () => {
    sells(lite, flex);
    app.supplier.reply(verify, { error: { code: 404, message: "offer not found" } }, 404);
    const { checkout } = await choose();
    expect([checkout.status, checkout.body.code]).toEqual([409, "checkout_offer_unavailable"]);
    expect(app.supplier.count(prebook)).toBe(0);
  });

  it("are refused when the final check puts one flight into another cabin", async () => {
    sells(lite, flex);
    checks(fare("Business Flex", 2000, { cabins: ["Business", "Economy"], refundable: true }));
    expect((await choose()).checkout.body.code).toBe("checkout_offer_unavailable");
  });

  it("show a new price and new conditions before anybody accepts them", async () => {
    sells(lite, flex);
    checks(fare("Business Flex", 2150, { cabins: business, refundable: false }));
    const { checkout: { body } } = await choose();
    expect(body.currentRevision.total).toBe(2150);
    expect(body.currentRevision.components[0].flight.fare.refund.allowed).toBe(false);
    expect(body.acceptance).toBeNull();
  });
});
