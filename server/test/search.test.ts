import { beforeEach, describe, expect, it, vi } from "vitest";
import { localTime, withOffset } from "../src/lib/dates.ts";
import { capabilitiesFor } from "../src/search/capabilities.ts";
import { sellingNow } from "../src/search/selling.ts";
import { findOffer, offerRevision, offerTermsHash, resolveOffer } from "../src/search/offers.ts";
import { breakdownOf, supplierPrice } from "../src/search/price.ts";
import { checkFlightSearch, checkHotelSearch } from "../src/search/requests.ts";
import { hotelTerms } from "../src/search/terms.ts";
import { connectSuppliers } from "../src/suppliers/index.ts";
import { testClient, useDatabase } from "./harness.ts";
import { duffelOffer, recording, SupplierStub } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const hotels = {
  destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 1, childAges: [] as number[], rooms: 1,
  requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1" as string | null,
};
const flights = {
  legs: [{ origin: "SYD", destination: "AVV", departureDate: "2027-02-11" }], adults: 1, children: 0, infants: 0,
  cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU",
};
const now = new Date("2026-12-28T08:00:00.123Z");

describe("search rules", () => {
  it("keeps price parts within the total, in whole cents", () => {
    const price = { total: 289.4, currency: "AUD", requestedCurrency: "AUD", base: 220, taxes: 54.4, fees: 15 };
    expect(supplierPrice(price)).toMatchObject({ minimumTotal: 289.4, includedTaxes: 54.4, includedFees: 15, currencyProvenance: "supplierReturned" });
    expect(supplierPrice({ ...price, total: 100, base: 90, taxes: 12, fees: 0 })).toBeNull();
    expect(supplierPrice({ ...price, total: 0.3, base: 0.1, taxes: 0.2, fees: 0 })).toMatchObject({ minimumTotal: 0.3 });
    expect(supplierPrice({ ...price, total: 0 })).toBeNull();
  });

  it("breaks a price down only as far as the supplier does, and only when the parts fit", () => {
    expect(breakdownOf(254.76, { taxes: 22, fees: 12.76 })).toEqual({ base: 220, taxes: 22, fees: 12.76 });
    expect(breakdownOf(0.3, { taxes: 0.1, fees: 0.2 })).toEqual({ base: 0, taxes: 0.1, fees: 0.2 });
    expect(breakdownOf(100, { taxes: 0, fees: 0 })).toEqual({ base: 100, taxes: 0, fees: 0 });
    expect(breakdownOf(100, { taxes: 10, fees: null })).toEqual({ base: 90, taxes: 10, fees: 0 });
    for (const stated of [null, { taxes: null, fees: 10 }, { taxes: 90, fees: 10.01 }, { taxes: -1, fees: 0 }, { taxes: 1, fees: -1 }]) expect(breakdownOf(100, stated)).toBeNull();
  });

  it.each([
    [{ checkOut: "2027-02-11" }, "invalid_stay_dates"], [{ destination: " " }, "invalid_destination"], [{ destinationId: "" }, "invalid_destination"],
    [{ adults: 0 }, "invalid_occupancy"], [{ childAges: [18] }, "invalid_occupancy"], [{ requestedCurrency: "aud" }, "invalid_currency"],
    [{ pointOfSale: "AUS" }, "invalid_point_of_sale"],
  ])("refuses hotel search %j", (change, code) => {
    expect(() => checkHotelSearch({ ...hotels, ...change })).toThrow(code);
  });

  it.each([
    [{ legs: [] }, "invalid_flight_legs"], [{ legs: [{ origin: "Sydney", destination: "MEL", departureDate: "2027-02-11" }] }, "invalid_airport_code"],
    [{ legs: [{ origin: "SYD", destination: "SYD", departureDate: "2027-02-11" }] }, "invalid_flight_legs"],
    [{ infants: 2 }, "invalid_passengers"], [{ cabinClass: "Cargo" }, "invalid_cabin_class"],
  ])("refuses flight search %j", (change, code) => {
    expect(() => checkFlightSearch({ ...flights, ...change })).toThrow(code);
  });

  it("adds the airport's own offset, across daylight saving, and never guesses", () => {
    expect(withOffset("2027-02-11T21:45:00", "Australia/Sydney")).toBe("2027-02-11T21:45:00+11:00");
    expect(withOffset("2027-07-11T21:45:00", "Australia/Sydney")).toBe("2027-07-11T21:45:00+10:00");
    expect(withOffset("2027-04-04T01:30:00", "Australia/Sydney")).toBe("2027-04-04T01:30:00+11:00");
    expect(withOffset("2027-04-04T04:30:00", "Australia/Sydney")).toBe("2027-04-04T04:30:00+10:00");
    expect(withOffset("2027-02-11T21:45:00", "America/St_Johns")).toBe("2027-02-11T21:45:00-03:30");
    expect(withOffset("2027-02-11T21:45:00", "Nowhere/Known")).toBeNull();
    expect(withOffset("2027-02-11T21:45:00", null)).toBeNull();
  });

  it("turns a moment into the local time somewhere, across daylight saving, and never guesses", () => {
    expect(localTime(new Date("2027-02-09T13:00:00Z"), "Australia/Melbourne")).toBe("2027-02-10T00:00:00");
    expect(localTime(new Date("2027-07-09T13:00:00Z"), "Australia/Melbourne")).toBe("2027-07-09T23:00:00");
    expect(localTime(new Date("2027-02-09T03:00:00Z"), "America/New_York")).toBe("2027-02-08T22:00:00");
    expect(localTime(new Date("2027-02-09T13:00:00Z"), "Nowhere/Known")).toBeNull();
    expect(localTime(new Date("2027-02-09T13:00:00Z"), null)).toBeNull();
  });

  it("words hotel terms in the hotel's own time, or in UTC when that is unknown", () => {
    const terms = (timeZone: string | null) => hotelTerms({ refundable: true, freeUntil: new Date("2027-02-09T13:00:00Z"), steps: [], board: "Breakfast", payAtProperty: 12.5, deposit: 0 }, timeZone, "AUD");
    expect(terms("Australia/Melbourne"))
      .toBe("Breakfast. Free cancellation until 10 Feb 2027 00:00 local time at the hotel. AUD 12.50 is payable at the property.");
    expect(terms(null)).toBe("Breakfast. Free cancellation until 9 Feb 2027 13:00 UTC. AUD 12.50 is payable at the property.");
  });

  it("keeps production off and refuses live supplier keys", () => {
    const production = capabilitiesFor({ liteApi: true, duffel: true }).filter((capability) => capability.environment === "Production");
    expect(production.length).toBeGreaterThan(0);
    expect(production.some((capability) => capability.enabled || capability.productionEnabled)).toBe(false);
    expect(() => connectSuppliers({ liteApi: "prod_key" })).toThrow("sandbox key");
    expect(() => connectSuppliers({ duffel: "duffel_live_key" })).toThrow("test-mode");
  });
});

describe("search API", () => {
  const database = useDatabase();
  const setup = (use?: { liteApi?: boolean; duffel?: boolean; sellsDuffel?: boolean }) => {
    const supplier = new SupplierStub();
    const suppliers = supplier.suppliers(use);
    return { supplier, suppliers, client: testClient(database.db, { suppliers, now: () => now }) };
  };

  it("tidies room names and says whether breakfast is included", async () => {
    const { client, supplier } = setup();
    const rates = JSON.parse(recording("hotel-rates"));
    const [rate] = rates.data[0].roomTypes[0].rates;
    for (const [boardType, boardName, breakfast] of [
      ["RO", "Room Only", false], ["BB", "Bed & Breakfast", true], [undefined, "Breakfast Included", true], [undefined, "Breakfast not included", false], ["AI", "All Inclusive", true],
    ] as const) {
      Object.assign(rate, { name: "KING ROOM,WIFI/MINIBAR, ", boardType, boardName });
      supplier.reply("POST /v3.0/hotels/rates", rates);
      const [offer] = (await client.send("POST", "/search/hotels", hotels)).body.offers;
      expect(offer).toMatchObject({ roomName: "KING ROOM,WIFI/MINIBAR", breakfastIncluded: breakfast });
    }
  });

  it("maps hotels without revealing supplier identifiers", async () => {
    const { client, supplier } = setup();
    const { status, body } = await client.send("POST", "/search/hotels", hotels);
    expect(status).toBe(200);
    expect(body).toMatchObject({ environment: "sandbox", searchedAt: now.toISOString() });
    expect(body.offers).toHaveLength(1);
    expect(body.offers[0]).toMatchObject({
      propertyName: "Novotel Melbourne South Wharf", roomName: "Superior Room with 1 King Bed", rateName: "Room Only", refundable: false,
      price: { minimumTotal: 734.81, includedTaxes: 65.49, baseAmount: 669.32 }, expiresAt: "2026-12-28T08:30:00.000Z",
      requiresRevalidation: true, starRating: 4, payAtProperty: 0, freeCancellationUntil: null, freeCancellationUntilLocal: null,
    });
    expect(JSON.stringify(body)).not.toContain("supplier-hotel-offer");
    expect(supplier.last("POST /v3.0/hotels/rates").headers.get("x-api-key")).toBe("sand_test");
    expect(supplier.last("POST /v3.0/hotels/rates").body).toMatchObject({ placeId: "place-1", occupancies: [{ adults: 1, children: [] }] });
    const stored = await findOffer(database.db, body.offers[0].offerId);
    expect(stored).toMatchObject({
      supplierOfferId: "supplier-hotel-offer", total: 734.81,
      productDetail: "Novotel Melbourne South Wharf, Superior Room with 1 King Bed, 11 Feb 2027 to 13 Feb 2027. Room Only. Non-refundable.",
    });
  });

  describe("the page of one hotel", () => {
    // The same hotel says something else in each test.
    beforeEach(() => database.db.run("truncate booking.hotel_details"));
    const room = (id: string | null, name: string, board: string, amount: number, supplierOffer: string) => ({
      offerId: supplierOffer, rateType: "standard", suggestedSellingPrice: { amount, currency: "AUD" }, offerRetailRate: { amount, currency: "AUD" },
      rates: [{ mappedRoomId: id, name, boardName: board, retailRate: { taxesAndFees: [] }, cancellationPolicies: { refundableTag: "NRFN" } }],
    });
    const open = async (change: (supplier: SupplierStub) => void = () => {}, search = hotels) => {
      const { client, supplier } = setup();
      const [offer] = (await client.send("POST", "/search/hotels", search)).body.offers;
      const rates = JSON.parse(recording("hotel-rates"));
      rates.data[0].roomTypes = [
        room("7", "KING", "Breakfast Included", 900, "king-breakfast"), room("8", "TWIN", "Room Only", 500, "twin"), room("7", "KING", "Room Only", 760, "king-again"),
        room("7", "KING", "room only", 750, "king"), room(null, "Attic", "Room Only", 950, "attic")];
      supplier.reply("POST /v3.0/hotels/rates", rates);
      const details = JSON.parse(recording("hotel-details"));
      Object.assign(details.data, {
        starRating: 4, rating: 8.7, reviewCount: 6812, hotelImages: [{ url: "https://p.example/2.jpg" }, { url: "https://p.example/1.jpg", defaultImage: true }, {}],
        rooms: [{
          id: 7, roomName: "King Room", description: "<p>Quiet &amp; high up.</p>", roomSizeSquare: 300, roomSizeUnit: "sqft", maxOccupancy: 2,
          bedTypes: [{ quantity: 1, bedType: "King bed" }, {}], roomAmenities: [{ name: "Shower" }, { name: "Shower" }], photos: [{ url: "https://p.example/r1.jpg" }],
        }],
      });
      supplier.reply("GET /v3.0/data/hotel", details);
      supplier.reply("GET /v3.0/data/reviews", { data: [
        { name: "Ana", averageScore: 9, date: "2026-12-26T00:00:00Z", headline: "", pros: "Great&nbsp;view", cons: "" }, { name: "Bo", averageScore: 10, headline: "", pros: "", cons: "" }] });
      change(supplier);
      return { client, supplier, reply: await client.send("GET", `/search/hotels/${offer.offerId}?locale=de`) };
    };

    it("has every room at current prices, with its pictures, and what guests say", async () => {
      const { client, supplier, reply: { status, body } } = await open(undefined, { ...hotels, adults: 2, childAges: [4] });
      expect(status).toBe(200);
      expect(body).toMatchObject({
        checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 2, children: 1, roomCount: 1,
        hotel: { name: "Novotel Melbourne South Wharf", phone: "+61 3 9000 0000", starRating: 4, guestRating: 8.7, reviewCount: 6812, photos: ["https://p.example/1.jpg", "https://p.example/2.jpg"] },
        reviews: [{ name: "Ana", date: "2026-12-26", score: 9, headline: null, liked: "Great view", disliked: null }],
      });
      expect(body.rooms.map((item: any) => [item.name, item.offers.map((offer: any) => offer.price.minimumTotal)])).toEqual([["TWIN", [500]], ["King Room", [750, 900]], ["Attic", [950]]]);
      expect(body.rooms[1]).toMatchObject({ description: ["Quiet & high up."], photos: ["https://p.example/r1.jpg"], beds: ["1 × King bed"], squareMetres: 28, sleeps: 2, facilities: ["Shower"] });
      expect(body.rooms[0]).toMatchObject({ description: [], photos: [], beds: [], squareMetres: null, sleeps: null, facilities: [] });
      expect(supplier.last("POST /v3.0/hotels/rates").body).toMatchObject({ hotelIds: ["lpb7870"], roomMapping: true, checkin: "2027-02-11", occupancies: [{ adults: 2, children: [4] }] });
      expect(supplier.last("GET /v3.0/data/hotel").url).toContain("language=de");
      expect(JSON.stringify(body)).not.toMatch(/lpb7870|"king|twin"/);
      // Each room can be booked, and leads back to the same page.
      const { offerId } = body.rooms[1].offers[0];
      expect(await findOffer(database.db, offerId)).toMatchObject({ supplierOfferId: "king", total: 750, party: { adults: 2, childAges: [4] } });
      expect((await client.send("GET", `/search/hotels/${offerId}`)).status).toBe(200);
    });

    it("still sells the rooms when only the prices can be read", async () => {
      const { reply: { status, body } } = await open((supplier) => { supplier.fail("GET /v3.0/data/hotel"); supplier.fail("GET /v3.0/data/reviews"); });
      expect(status).toBe(200);
      expect(body.hotel).toMatchObject({ name: "Novotel Melbourne South Wharf", address: "7 Convention Centre Place", starRating: 4, photos: ["https://static.cupid.travel/hotels/220456803.jpg"] });
      expect(body.rooms.map((item: any) => item.name)).toEqual(["TWIN", "KING", "Attic"]);
      expect(body.reviews).toEqual([]);
    });

    it("keeps different pairs of rooms apart, and names both", async () => {
      const pair = (amount: number, id: string, ...rooms: [string | null, string][]) => {
        const priced = room(null, "", "Room Only", amount, id);
        return { ...priced, rates: rooms.map(([mappedRoomId, name]) => ({ ...priced.rates[0], mappedRoomId, name })) };
      };
      const { reply: { body } } = await open((supplier) => {
        const rates = JSON.parse(recording("hotel-rates"));
        rates.data[0].roomTypes = [pair(100, "a", ["7", "KING"], ["7", "KING"]), pair(110, "b", ["7", "KING"], ["9", "SUITE"]), pair(120, "c", ["9", "SUITE"], ["7", "KING"]), pair(130, "d", ["7", "KING"], [null, "Attic"]),
          pair(140, "e", ["7", "KING"], ["9", "SUITE"], ["7", "KING"]), pair(150, "f", ["7", "KING"], ["9", "SUITE"], ["9", "SUITE"])];
        supplier.reply("POST /v3.0/hotels/rates", rates);
        supplier.reply("GET /v3.0/data/hotel", { data: { rooms: [
          { id: 7, roomName: "King Room", maxOccupancy: 2, bedTypes: [{ quantity: 1, bedType: "King bed" }] }, { id: 9, roomName: "Suite", maxOccupancy: 4, bedTypes: [{ quantity: 2, bedType: "Twin bed" }] }] } });
      }, { ...hotels, adults: 3, rooms: 2 });
      expect(body.roomCount).toBe(2);
      expect(body.rooms.map((item: any) => [item.name, item.sleeps, item.beds, item.offers.map((offer: any) => offer.price.minimumTotal)])).toEqual([
        ["2 × King Room", 4, ["2 × King bed"], [100]], ["King Room + Suite", 6, ["1 × King bed", "2 × Twin bed"], [110]], ["KING + Attic", null, [], [130]],
        ["2 × King Room + Suite", 8, ["2 × King bed", "2 × Twin bed"], [140]], ["King Room + 2 × Suite", 10, ["1 × King bed", "4 × Twin bed"], [150]]]);
    });

    it("keeps a dearer rate that can be cancelled for longer", async () => {
      const until = (time: string, amount: number) => {
        const priced = room("7", "KING", "Room Only", amount, time);
        return { ...priced, rates: [{ ...priced.rates[0], cancellationPolicies: { refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: time }] } }] };
      };
      const { reply: { body } } = await open((supplier) => {
        const rates = JSON.parse(recording("hotel-rates"));
        rates.data[0].roomTypes = [until("2027-02-09 00:00:00", 100), until("2027-02-09 23:00:00", 110), until("2027-02-09 23:00:00", 120)];
        Object.assign(rates.hotels[0], { latitude: -37.8245, longitude: 144.9529 });
        supplier.reply("POST /v3.0/hotels/rates", rates);
      });
      expect(body.rooms[0].offers.map((offer: any) => offer.price.minimumTotal)).toEqual([100, 110]);
      expect(body.rooms[0].offers.map((offer: any) => offer.freeCancellationUntilLocal)).toEqual(["2027-02-09T11:00", "2027-02-10T10:00"]);
    });

    it("says when the hotel is full, unknown or out of reach", async () => {
      expect((await open((supplier) => supplier.reply("POST /v3.0/hotels/rates", { error: { code: 2001 } }))).reply.body.rooms).toEqual([]);
      expect((await open((supplier) => supplier.fail("POST /v3.0/hotels/rates"))).reply).toMatchObject({ status: 502, body: { code: "search_supplier_unavailable" } });
      const { client } = setup();
      expect((await client.send("GET", "/search/hotels/off_unknown")).body.code).toBe("checkout_offer_not_found");
    });
  });

  it("adds charges paid at the property to the total, but not to the amount charged", async () => {
    const { client, supplier } = setup();
    const rates = JSON.parse(recording("hotel-rates"));
    const rate = rates.data[0].roomTypes[0].rates[0];
    rate.retailRate.taxesAndFees.push({ included: false, amount: 20.1, currency: "AUD" });
    rate.cancellationPolicies = { refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: "2027-02-10 03:00:00" }, { cancelTime: "2027-02-09T13:00:00" }] };
    supplier.reply("POST /v3.0/hotels/rates", rates);
    const [offer] = (await client.send("POST", "/search/hotels", hotels)).body.offers;
    expect(offer).toMatchObject({ price: { minimumTotal: 754.91, includedFees: 20.1 }, payAtProperty: 20.1, freeCancellationUntil: "2027-02-09T13:00:00.000Z" });
    expect((await findOffer(database.db, offer.offerId))!.total).toBe(734.81);

    rate.retailRate.taxesAndFees[1].currency = "USD";
    supplier.reply("POST /v3.0/hotels/rates", rates);
    expect((await client.send("POST", "/search/hotels", hotels)).body.offers).toEqual([]);
  });

  describe("the breakdown kept with an offer", () => {
    const charge = (description: string, amount: number | null, change: object = {}) => ({ included: true, description, amount, currency: "AUD", ...change });
    /** What is kept for a room with these charges, one list for each of its rates. */
    const kept = async (...lists: unknown[]) => {
      const { client, supplier } = setup();
      const rates = JSON.parse(recording("hotel-rates"));
      const room = rates.data[0].roomTypes[0];
      room.rates = lists.map((taxesAndFees) => ({ ...room.rates[0], retailRate: { ...room.rates[0].retailRate, taxesAndFees } }));
      supplier.reply("POST /v3.0/hotels/rates", rates);
      const [offer] = (await client.send("POST", "/search/hotels", hotels)).body.offers;
      expect(offer).not.toHaveProperty("breakdown");
      return (await findOffer(database.db, offer.offerId))!.breakdown;
    };

    it("tells a hotel's fees from its taxes by their names", async () => {
      const [fees, taxes] = [
        ["Property service charge", "14, Service charge on accommodation", "Resort Fee", "LODGING FACILITY FEE", "property fee", "Destination fee", "Cleaning fee", "Booking fee", "Processing Fee",
          "Facility Fee", "Daily Facilities Fee", "Service fee", "Destination amenity fee", "Local amenity usage/maintenance fee", "Extra person charge", "Extra child charge", "Crib fee", "Rollaway fee", "Surcharge", "Total surcharges"],
        ["Sales tax", "VAT", "19, VAT National taxes on accommodation", "", "LODGING", "Taxes and fees", "Property tax", "Destination tax",
          "NYC Javits Center Fee", "City hotel fee", "Local Government fee", "Local ordinance surcharge", "Tourism marketing fee", "Miscellaneous", "Taxes and service fees", "Resort fee tax"],
      ];
      expect(await kept([...fees.map((name) => charge(name, 1.1)), ...taxes.map((name) => charge(name, 2.3))])).toEqual({ base: 676.01, taxes: 36.8, fees: 22 });
    });

    it("adds up all rooms, and leaves out what is paid at the hotel", async () => {
      const atHotel = charge("Resort fee", 30, { included: false });
      expect(await kept([charge("VAT", 20)], [charge("VAT", 30), charge("Resort fee", 4.81), atHotel])).toEqual({ base: 680, taxes: 50, fees: 4.81 });
      expect(await kept([atHotel])).toEqual({ base: 734.81, taxes: 0, fees: 0 });
      expect(await kept([])).toEqual({ base: 734.81, taxes: 0, fees: 0 });
    });

    it.each([
      ["no list", [null]], ["no list for one of the rooms", [[charge("VAT", 20)], null]], ["no amount", [[charge("VAT", null)]]], ["another currency", [[charge("VAT", 20, { currency: "USD" })]]],
      ["more than the price", [[charge("VAT", 734.82)]]], ["a fee below zero", [[charge("VAT", 20), charge("Resort fee", -1)]]],
    ])("is none with %s", async (_, lists) => {
      expect(await kept(...lists)).toBeNull();
    });

    it("is what the supplier says of a flight", async () => {
      const { client, supplier } = setup({ liteApi: true, duffel: true });
      const found = async (provider: string) => {
        const { offers } = (await client.send("POST", "/search/flights", flights)).body;
        const stored = await Promise.all(offers.map(({ offerId }: { offerId: string }) => findOffer(database.db, offerId)));
        return stored.find((offer) => offer.provider === provider).breakdown;
      };
      expect(await found("LiteAPI")).toEqual({ base: 119.36, taxes: 0, fees: 0 });
      expect(await found("Duffel")).toEqual({ base: 94.13, taxes: 25.23, fees: 0 });
      const rates = JSON.parse(recording("flight-rates"));
      const { display } = rates.data[0].journeys[0].cheapestOffer.pricing;
      const say = (change: object) => supplier.reply("POST /v3.0/flights/rates", (Object.assign(display, change), rates));
      say({ taxes: 20.13, fees: 5.1 });
      expect(await found("LiteAPI")).toEqual({ base: 94.13, taxes: 20.13, fees: 5.1 });
      say({ taxes: null });
      expect(await found("LiteAPI")).toBeNull();
      supplier.reply("POST /air/offer_requests", { data: { offers: [{ ...duffelOffer, tax_amount: null }] } });
      expect(await found("Duffel")).toBeNull();
    });
  });

  it.each([
    [{ latitude: -37.8245, longitude: 144.9529 }, "10 Feb 2027 00:00 local time at the hotel"],
    [{}, "9 Feb 2027 13:00 UTC"], [{ latitude: 0, longitude: 0 }, "9 Feb 2027 13:00 UTC"], [{ latitude: 999, longitude: 144 }, "9 Feb 2027 13:00 UTC"],
  ])("gives the free cancellation deadline for a hotel at %j", async (position, expected) => {
    const { client, supplier } = setup();
    const rates = JSON.parse(recording("hotel-rates"));
    Object.assign(rates.hotels[0], position);
    rates.data[0].roomTypes[0].rates[0].cancellationPolicies = { refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: "2027-02-09 13:00:00" }] };
    supplier.reply("POST /v3.0/hotels/rates", rates);
    const [offer] = (await client.send("POST", "/search/hotels", hotels)).body.offers;
    expect(offer.freeCancellationUntil).toBe("2027-02-09T13:00:00.000Z");
    expect((await findOffer(database.db, offer.offerId))!.productDetail).toContain(`Free cancellation until ${expected}.`);
  });

  const melbourne = { latitude: -37.8245, longitude: 144.9529 };
  const london = { latitude: 51.5074, longitude: -0.1278 };
  it.each([
    ["Melbourne in summer", melbourne, "2027-02-15 22:59:00", "2027-02-16T09:59"],
    ["Melbourne in winter", melbourne, "2027-07-15 23:59:00", "2027-07-16T09:59"],
    ["London in winter", london, "2027-02-15 22:59:00", "2027-02-15T22:59"],
    ["London in summer", london, "2027-07-15 22:59:00", "2027-07-15T23:59"],
    ["London as its clocks go forward", london, "2027-03-28 01:30:00", "2027-03-28T02:30"],
    ["a hotel with no position", {}, "2027-02-15 22:59:00", null],
    ["a hotel in open sea", { latitude: 0, longitude: 0 }, "2027-02-15 22:59:00", null],
    ["no deadline", melbourne, null, null],
  ])("says the free cancellation deadline on the hotel's own clock: %s", async (_, position, cancelTime, local) => {
    const { client, supplier } = setup();
    const rates = JSON.parse(recording("hotel-rates"));
    Object.assign(rates.hotels[0], { latitude: undefined, longitude: undefined }, position);
    rates.data[0].roomTypes[0].rates[0].cancellationPolicies = { refundableTag: "RFN", cancelPolicyInfos: cancelTime ? [{ cancelTime }] : [] };
    supplier.reply("POST /v3.0/hotels/rates", rates);
    const [offer] = (await client.send("POST", "/search/hotels", hotels)).body.offers;
    expect(offer).toMatchObject({
      freeCancellationUntil: cancelTime && `${cancelTime.replace(" ", "T")}.000Z`, freeCancellationUntilLocal: local,
    });
  });

  it("prefers the customer's own country and splits people between rooms", async () => {
    const { client, supplier } = setup();
    supplier.reply("GET /v3.0/data/places", { data: [
      { placeId: "florida", displayName: "Melbourne", formattedAddress: "FL, USA" },
      { placeId: "victoria", displayName: "Melbourne", formattedAddress: "VIC, Australia" },
    ] });
    await client.send("POST", "/search/hotels", { ...hotels, destinationId: null, adults: 3, rooms: 2, childAges: [4, 9, 12] });
    expect(supplier.last("POST /v3.0/hotels/rates").body).toMatchObject({
      placeId: "victoria", occupancies: [{ adults: 2, children: [4, 12] }, { adults: 1, children: [9] }],
    });
  });

  it("treats an empty supplier reply as no results", async () => {
    const { client, supplier } = setup();
    supplier.reply("POST /v3.0/hotels/rates", "", 204);
    const { status, body } = await client.send("POST", "/search/hotels", hotels);
    expect([status, body.offers]).toEqual([200, []]);
  });

  it("combines flight suppliers, cheapest first, with airport time zones", async () => {
    const { client, supplier } = setup({ liteApi: true, duffel: true });
    supplier.reply("POST /air/offer_requests", { data: { offers: [{ ...duffelOffer, total_amount: "99.00" }, { ...duffelOffer, total_currency: "USD" },
      { ...duffelOffer, passenger_identity_documents_required: true }] } });
    const { status, body } = await client.send("POST", "/search/flights", { ...flights, cabinClass: "economy" });
    expect(status).toBe(200);
    expect(body.offers.map((offer: any) => [offer.marketingCarrier, offer.price.minimumTotal])).toEqual([["ZZ", 99], ["JQ", 119.36]]);
    expect(body.offers[0]).toMatchObject({ carrierName: "Duffel Airways", cabinClass: "Economy", stops: 0, expiresAt: "2026-12-28T08:30:00.000Z",
      fare: { name: "Basic", bags: [{ kind: "checked", pieces: 1, weightKg: null }], refund: { allowed: false, isFree: false, fee: null }, change: { allowed: true, isFree: false, fee: null } } });
    expect(body.offers[1]).toMatchObject({ fare: {
      name: "Starter", bags: [{ kind: "cabin", pieces: 1, weightKg: null }], refund: { allowed: false }, change: { allowed: true, isFree: false, fee: { amount: 102.14, currency: "AUD" } } } });
    expect(body.offers[1].segments[0]).toMatchObject({ departure: "2027-02-11T21:45:00+11:00", flightNumber: "613" });
    expect(JSON.stringify(body)).not.toMatch(/supplier-flight-offer|off_example/);
    expect((await findOffer(database.db, body.offers[1].offerId))!.productDetail)
      .toBe("JQ613 SYD to AVV, 11 Feb 2027 21:45. Starter fare. Includes 1 x cabin bag. Non-refundable. Changes allowed, fee up to AUD 102.14.");
  });

  it("reads each bag, and the fees that apply before departure", async () => {
    const { client, supplier } = setup({ liteApi: true, duffel: true });
    const reply = JSON.parse(recording("flight-rates"));
    const offer = reply.data[0].journeys[0].cheapestOffer;
    const bag = (bagType: string | null, description: string, pieces: number | null, weightKg: number | null) => ({ bagType, description, pieces, weightKg });
    offer.baggage.included = [bag("personal", "Handbag", 1, null), bag("cabin", "1 Cabin Bag", 1, 8), bag("checked", "1 Checked Bag", 1, 23), bag("checked", "1 Checked Bag", 1, 23),
      bag("checked", "Extra Bag For Pc", 1, 32), bag("checked", "2 Pieces Per", 2, null), bag("checked", "Checked bag 20.5kg", null, null), bag(null, "Golf clubs", 1, null)];
    const fee = (amount: number, applicability: string) => ({ pricing: { display: { amount, currency: "AUD" }, converted: true }, applicability });
    offer.terms = { refundable: true, changeable: true, refundFee: fee(856.04, "anytime"), changeFee: fee(90, "afterDeparture") };
    supplier.reply("POST /v3.0/flights/rates", reply);
    const conditions = { refund_before_departure: { allowed: true, penalty_amount: "250", penalty_currency: "USD" }, change_before_departure: { allowed: true, penalty_amount: "0.00", penalty_currency: "AUD" } };
    supplier.reply("POST /air/offer_requests", { data: { offers: [{ ...duffelOffer, conditions }] } });
    const { body } = await client.send("POST", "/search/flights", flights);
    const fareFrom = (carrier: string) => body.offers.find((found: any) => found.marketingCarrier === carrier).fare;
    expect(fareFrom("JQ")).toMatchObject({
      bags: [
        { kind: "checked", pieces: 1, weightKg: 23 }, { kind: "checked", pieces: 1, weightKg: 32 }, { kind: "checked", pieces: 2, weightKg: null }, { kind: "checked", pieces: 1, weightKg: 20.5 },
        { kind: "cabin", pieces: 1, weightKg: 8 }, { kind: "personal", pieces: 1, weightKg: null }, { kind: "other", pieces: 1, weightKg: null }],
      refund: { allowed: true, isFree: false, fee: { amount: 856.04, currency: "AUD" } }, change: { allowed: true, isFree: false, fee: null },
    });
    expect(fareFrom("ZZ")).toMatchObject({ refund: { allowed: true, isFree: false, fee: { amount: 250, currency: "USD" } }, change: { allowed: true, isFree: true, fee: null } });

    // Not turning up has a fee of its own, which says nothing about cancelling or changing in time.
    offer.terms = { refundable: true, changeable: true, refundFee: fee(0, "noShow"), changeFee: fee(75, "beforeDeparture") };
    supplier.reply("POST /v3.0/flights/rates", reply);
    const again = await client.send("POST", "/search/flights", flights);
    expect(again.body.offers.find((found: any) => found.marketingCarrier === "JQ").fare).toMatchObject({
      refund: { allowed: true, isFree: false, fee: null }, change: { allowed: true, isFree: false, fee: { amount: 75, currency: "AUD" } } });
  });

  it("leaves Duffel out of search until it is turned on, because its flights take no payment", async () => {
    const { client, supplier } = setup({ liteApi: true, duffel: true, sellsDuffel: false });
    const { body } = await client.send("POST", "/search/flights", flights);
    expect(body.offers.map((offer: any) => offer.marketingCarrier)).toEqual(["JQ"]);
    expect(supplier.count("POST /air/offer_requests")).toBe(0);
    const { body: capabilities } = await client.send("GET", "/search/capabilities?pointOfSale=AU");
    expect(capabilities.filter((capability: any) => capability.provider === "Duffel")).toEqual([]);
  });

  it("keeps a long connection apart from the stay, for either supplier", async () => {
    const { client, supplier } = setup({ liteApi: true, duffel: true });
    const hops = [["SYD", "SIN", "2027-02-11T08:00:00", "2027-02-11T14:00:00"], ["SIN", "BKK", "2027-02-12T12:00:00", "2027-02-12T14:00:00"], ["BKK", "SYD", "2027-02-13T06:00:00", "2027-02-13T19:00:00"]];
    for (const [iata, tz] of [["SIN", "Asia/Singapore"], ["BKK", "Asia/Bangkok"]]) supplier.reply(`GET /v3.0/data/flights/airports/iatas/${iata}`, { data: [{ iata, name: iata, tz }] });
    const journey = JSON.parse(recording("flight-rates"));
    journey.data[0].journeys[0].segments = hops.map(([originCode, destinationCode, departureTime, arrivalTime]) =>
      ({ ...journey.data[0].journeys[0].segments[0], originCode, destinationCode, departureTime, arrivalTime }));
    supplier.reply("POST /v3.0/flights/rates", journey);
    const zone = { SYD: "Australia/Sydney", SIN: "Asia/Singapore", BKK: "Asia/Bangkok" } as Record<string, string>;
    const [slice] = duffelOffer.slices;
    const segments = hops.map(([from, to, departing_at, arriving_at]) => ({ ...slice!.segments[0], departing_at, arriving_at,
      origin: { iata_code: from, time_zone: zone[from!] }, destination: { iata_code: to, time_zone: zone[to!] } }));
    supplier.reply("POST /air/offer_requests", { data: { offers: [{ ...duffelOffer, slices: [{ ...slice, segments: segments.slice(0, 2) }, { ...slice, segments: segments.slice(2) }] }] } });
    const { body } = await client.send("POST", "/search/flights", { ...flights, legs: [
      { origin: "SYD", destination: "BKK", departureDate: "2027-02-11" }, { origin: "BKK", destination: "SYD", departureDate: "2027-02-13" }] });
    expect(body.offers.map((offer: any) => [offer.marketingCarrier, offer.segmentsPerLeg]).sort()).toEqual([["JQ", [2, 1]], ["ZZ", [2, 1]]]);
    for (const { offerId } of body.offers) expect((await findOffer(database.db, offerId))!.productDetail).toMatch(/^\S+ SYD to BKK, 11 Feb 2027 08:00; \S+ BKK to SYD, 13 Feb 2027 06:00\. /);
  });

  it("leaves out flights on another day", async () => {
    const { client } = setup();
    const { body } = await client.send("POST", "/search/flights", { ...flights, legs: [{ ...flights.legs[0], departureDate: "2027-02-12" }] });
    expect(body.offers).toEqual([]);
  });

  it("finds the flights of the right day behind many of other days", async () => {
    const { client, supplier } = setup();
    const reply = JSON.parse(recording("flight-rates"));
    const [found] = reply.data[0].journeys;
    const other = { ...found, segments: [{ ...found.segments[0], departureTime: "2027-02-12T21:45:00", arrivalTime: "2027-02-12T23:15:00" }] };
    reply.data[0].journeys = [...Array(45).fill(other), found];
    supplier.reply("POST /v3.0/flights/rates", reply);
    const { body } = await client.send("POST", "/search/flights", flights);
    expect(body.offers.map((offer: any) => offer.segments[0].departure.slice(0, 10))).toEqual(["2027-02-11"]);
  });

  it("shows one supplier's flights when the other fails, and explains when all fail", async () => {
    const { client, supplier } = setup({ liteApi: true, duffel: true });
    supplier.fail("POST /v3.0/flights/rates");
    expect((await client.send("POST", "/search/flights", flights)).body.offers.map((offer: any) => offer.marketingCarrier)).toEqual(["ZZ"]);
    supplier.reply("POST /air/offer_requests", "<html>bad gateway</html>", 502);
    const failed = await client.send("POST", "/search/flights", flights);
    expect([failed.status, failed.body.code]).toEqual([502, "search_supplier_unavailable"]);
    supplier.reply("POST /air/offer_requests", { errors: [{ code: "validation_error", message: "private text" }] }, 422);
    const rejected = await client.send("POST", "/search/flights", flights);
    expect([rejected.status, rejected.body.code]).toEqual([400, "search_rejected_by_supplier"]);
    expect(JSON.stringify(rejected.body)).not.toContain("private text");
  });

  it("finds destinations and airports", async () => {
    const { client, supplier } = setup();
    supplier.reply("GET /v3.0/data/places", { data: [{ placeId: "p1", displayName: "Hobart", formattedAddress: "TAS" }, { placeId: "p2" }] });
    supplier.reply("GET /v3.0/data/flights/airports/", { data: [
      { airports: [{ iata: "HBA", name: "Hobart", city: "Hobart", country: "AU", tz: "Australia/Hobart" }] }, { iata: "HBA" }] });
    expect((await client.send("GET", "/search/destinations?query=hobart")).body).toEqual([{ destinationId: "p1", name: "Hobart", region: "TAS" }]);
    expect((await client.send("GET", "/search/airports?query=hobart")).body)
      .toEqual([{ iataCode: "HBA", name: "Hobart", city: "Hobart", countryCode: "AU", timeZoneId: "Australia/Hobart" }]);
    expect((await client.send("GET", "/search/airports?query=h")).body.code).toBe("invalid_query");
  });

  it("refuses invalid requests with a stable code and unknown fields", async () => {
    const { client } = setup();
    const invalid = await client.send("POST", "/search/flights", { ...flights, legs: [{ ...flights.legs[0], origin: "Sydney" }] });
    expect([invalid.status, invalid.body.code]).toEqual([400, "invalid_airport_code"]);
    expect(invalid.body.correlationId).toBeTruthy();
    expect((await client.send("POST", "/search/hotels", { ...hotels, supplier: "LiteAPI" })).status).toBe(400);
  });

  it("is unavailable without suppliers or in another market", async () => {
    const none = setup({}).client;
    for (const [path, body] of [["/search/hotels", hotels], ["/search/flights", flights]] as const) {
      const response = await none.send("POST", path, body);
      expect([response.status, response.body.code]).toEqual([503, "search_capability_unavailable"]);
    }
    expect((await setup().client.send("POST", "/search/hotels", { ...hotels, pointOfSale: "NZ" })).status).toBe(503);
  });

  it("lists what can be searched without claiming production", async () => {
    const { client } = setup({ liteApi: true, duffel: true });
    const { body } = await client.send("GET", "/search/capabilities?pointOfSale=AU");
    expect(body.filter((capability: any) => capability.operation === "flightSearch")).toMatchObject([
      { provider: "LiteAPI", carrierCode: "*", enabled: true, productionEnabled: false, evidenceStatus: "observedSearchOnly" },
      { provider: "Duffel", carrierCode: "*", enabled: true, productionEnabled: false },
    ]);
    expect((await client.send("GET", "/search/capabilities?pointOfSale=au")).body.code).toBe("invalid_point_of_sale");
  });

  it("uses the search allowance only", async () => {
    const limits: string[] = [];
    await testClient(database.db, { allow: async (limit) => { limits.push(limit); return true; } }).send("GET", "/search/capabilities");
    expect(limits).toEqual(["SEARCH"]);
  });

  it("resolves an offer until it expires, and only where it can be booked", async () => {
    const { client, suppliers } = setup();
    const id = (await client.send("POST", "/search/hotels", hotels)).body.offers[0].offerId;
    const selling = await sellingNow(database.db, suppliers);
    const resolve = (offerId = id, at = now, capabilities = selling.capabilities) => resolveOffer(database.db, { ...selling, capabilities }, at, offerId);
    const [first, again] = [await resolve(), await resolve()];
    expect(first).toEqual(again);
    expect(first.ok && [offerTermsHash(first.offer).length, offerRevision(first.offer).length]).toEqual([64, 32]);
    expect(await resolve(id.slice(0, -1) + (id.endsWith("0") ? "1" : "0"))).toEqual({ ok: false, code: "checkout_offer_not_found" });
    expect(await resolve(id, new Date("2026-12-28T08:30:00Z"))).toEqual({ ok: false, code: "checkout_offer_expired" });
    expect(await resolveOffer(database.db, { ...selling, environment: "Production" }, now, id)).toEqual({ ok: false, code: "checkout_offer_not_found" });
    const without = (change: object) => selling.capabilities.map((capability) =>
      capability.product === "Accommodation" && capability.operation === "Booking" ? { ...capability, ...change } : capability);
    for (const change of [{ enabled: false }, { pointOfSale: "NZ" }, { provider: "Other" }, { product: "Flight" as const }]) {
      expect(await resolve(id, now, without(change))).toEqual({ ok: false, code: "booking_capability_unavailable" });
    }
  });
});
