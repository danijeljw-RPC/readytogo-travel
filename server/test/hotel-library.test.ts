import { beforeEach, describe, expect, it, vi } from "vitest";
import { amenitiesOf, kilometresBetween, sweepHotelLibrary } from "../src/search/hotel-library.ts";
import { testClient, useDatabase } from "./harness.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording, SupplierStub } from "./supplier-stub.ts";

const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
const list = "GET /v3.0/data/hotels";
const details = "GET /v3.0/data/hotel";
const rates = "POST /v3.0/hotels/rates";
const search = { destination: "Melbourne", destinationId: "place-1", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 1, childAges: [], rooms: 1, requestedCurrency: "AUD", pointOfSale: "AU" };
const centre = { latitude: -37.8136, longitude: 144.9631 };
const hotel = { id: "lpb7870", latitude: -37.8183, longitude: 144.9671, facilityIds: [107, 2, 301, 185, 99999] };

it("names only what a hotel lists", () => {
  expect(amenitiesOf([107, 185, 1])).toEqual(["FreeWifi", "WheelchairAccessible"]);
  // No parking, facilities for disabled guests, and a charge for Wi-Fi: none of them says what somebody would look for.
  expect(amenitiesOf([12115, 12116, 25, 512])).toEqual([]);
  expect(amenitiesOf(null)).toBeNull();
});

it("measures in a straight line", () => {
  expect(kilometresBetween(centre, centre)).toBe(0);
  expect(kilometresBetween({ latitude: -33.8688, longitude: 151.2093 }, centre)).toBeCloseTo(713.4, 0);
  expect(kilometresBetween({ latitude: 0, longitude: 179.9 }, { latitude: 0, longitude: -179.9 })).toBeCloseTo(22.2, 0);
});

describe("what hotels say about themselves", () => {
  const database = useDatabase();
  let supplier: SupplierStub;
  let at: Date;
  beforeEach(async () => {
    await database.db.run("truncate booking.hotel_facts, booking.hotel_details, booking.place_centres");
    supplier = new SupplierStub();
    at = new Date("2026-12-28T02:00:00Z");
    logged.mockClear();
  });
  const client = () => testClient(database.db, { now: () => at, suppliers: supplier.suppliers() });
  const days = (count: number) => { at = new Date(at.getTime() + count * 86_400_000); };
  /** The place and the hotels are asked for at the same address. */
  const lists = (hotels: object[] | null, types: string[] | null = ["locality", "political"]) => supplier.answer(list, async () => {
    const { searchParams } = new URL(supplier.last(list).url);
    if (searchParams.has("placeId") ? types === null : hotels === null) return Response.json({ error: { code: 1 } }, { status: 500 });
    return Response.json(searchParams.has("placeId") ? { data: [], place: { placeId: "place-1", types, location: centre } } : { data: hotels, total: hotels!.length });
  });
  const find = async (change: object = {}) => {
    const reply = await client().send("POST", "/search/hotels", { ...search, ...change });
    expect(reply.status).toBe(200);
    return (reply.body as any).offers as any[];
  };
  const facts = async (change: object = {}) => { const [{ amenities, distanceKm }] = await find(change) as [any]; return { amenities, distanceKm }; };
  const known = { amenities: ["FreeWifi", "Parking", "Pool", "WheelchairAccessible"], distanceKm: 0.6 };

  it("are read once a week, and the middle of a place once a month", async () => {
    lists([hotel]);
    expect(await facts()).toEqual(known);
    expect(supplier.calls.filter(({ route }) => route === list).map(({ url }) => new URL(url).search)).toEqual(expect.arrayContaining(["?placeId=place-1&limit=1", "?hotelIds=lpb7870&limit=1"]));
    days(6);
    expect(await facts()).toEqual(known);
    expect([supplier.count(list), supplier.count(rates)]).toEqual([2, 2]);
    days(2);
    lists([{ ...hotel, facilityIds: [3] }]);
    expect(await facts()).toEqual({ amenities: ["Restaurant"], distanceKm: 0.6 });
    expect(supplier.count(list)).toBe(3);
  });

  it("are unknown, not missing, when nobody says", async () => {
    lists([{ id: "lpb7870", facilityIds: [], latitude: 0, longitude: 0 }]);
    expect(await facts()).toEqual({ amenities: null, distanceKm: null });
    await database.db.run("truncate booking.hotel_facts");
    lists([]);
    expect(await facts()).toEqual({ amenities: null, distanceKm: null });
    // It is not asked for again each time.
    await facts();
    expect(supplier.count(list)).toBe(3);
  });

  it("never stop a search, and older facts are used while the supplier does not answer", async () => {
    lists(null, null);
    expect(await facts()).toEqual({ amenities: null, distanceKm: null });
    lists([hotel]);
    expect(await facts()).toEqual(known);
    days(8);
    lists(null, null);
    expect(await facts()).toEqual(known);
    await database.db.run("update booking.place_centres set read_at = read_at - interval '31 days'");
    expect(await facts()).toEqual(known);
  });

  it("stay as they were when an answer says nothing at all", async () => {
    lists([hotel]);
    await facts();
    days(8);
    supplier.answer(list, async () => Response.json({ success: true }));
    expect(await facts()).toEqual(known);
    // It was no answer, so it is asked for again.
    lists([{ ...hotel, facilityIds: [3] }]);
    expect(await facts()).toEqual({ amenities: ["Restaurant"], distanceKm: 0.6 });
  });

  it("give no distance from the middle of a whole country, or of a place that was only typed", async () => {
    lists([hotel], ["country", "political"]);
    expect((await facts()).distanceKm).toBeNull();
    supplier.reply("GET /v3.0/data/places", { data: [{ placeId: "place-2", displayName: "Melbourne" }] });
    expect((await facts({ destinationId: undefined }))).toEqual({ ...known, distanceKm: null });
  });

  it("answers as the API description says", async () => {
    lists([hotel]);
    const offers = await find();
    lists([]);
    await database.db.run("truncate booking.hotel_facts, booking.place_centres");
    const unknown = await find();
    for (const name of ["amenities", "distanceKm"]) expectSchema(schemas["HotelOfferHttpResponse"]!.properties![name]!, [...offers, ...unknown].map((offer) => offer[name]), name);
  });

  describe("on a hotel's page", () => {
    const open = async (locale = "en-AU") => {
      const [{ offerId }] = await find() as [any];
      const reply = await client().send("GET", `/search/hotels/${offerId}?locale=${locale}`);
      expect(reply.status).toBe(200);
      return reply.body as any;
    };
    const written = (change: object = {}) => supplier.reply(details, { data: { ...JSON.parse(recording("hotel-details")).data, ...change } });

    it("are read once a day for each language, while rooms and prices always are", async () => {
      written({ hotelDescription: "<p>By the river</p>" });
      expect((await open()).hotel.overview).toEqual(["By the river"]);
      written({ hotelDescription: "<p>Now with a garden</p>" });
      expect((await open()).hotel.overview).toEqual(["By the river"]);
      expect([supplier.count(details), supplier.count(rates)]).toEqual([1, 4]);
      await open("de");
      expect(supplier.count(details)).toBe(2);
      days(1.1);
      expect((await open()).hotel.overview).toEqual(["Now with a garden"]);
    });

    it("stay while the supplier does not answer, and a room that is gone is not offered", async () => {
      written({ hotelDescription: "<p>By the river</p>" });
      await open();
      days(2);
      supplier.fail(details);
      const page = await open();
      expect(page.hotel.overview).toEqual(["By the river"]);
      expect(page.rooms.length).toBeGreaterThan(0);
      const [{ offerId }] = await find() as [any];
      supplier.reply(rates, { data: [], hotels: [] });
      expect((await client().send("GET", `/search/hotels/${offerId}?locale=en-AU`)).body).toMatchObject({ rooms: [], hotel: { overview: ["By the river"] } });
    });

    it("stay when an answer says nothing at all", async () => {
      written({ hotelDescription: "<p>By the river</p>" });
      await open();
      days(2);
      supplier.reply(details, { success: true });
      expect((await open()).hotel.overview).toEqual(["By the river"]);
    });

    it("are all that is kept: no price, and nothing that we do not show", async () => {
      written({ legalEntity: { owner: "Somebody" }, sentiment_analysis: { pros: [] } });
      const page = await open();
      const kept = JSON.stringify(await database.db.query("select h::text from booking.hotel_details h union all select f::text from booking.hotel_facts f"));
      expect(kept).toContain(page.hotel.name);
      for (const secret of ["Somebody", "sentiment", "734.81", "offerId", "AUD"]) expect(kept).not.toContain(secret);
    });

    it("are gone a month after they were last read", async () => {
      lists([hotel]);
      await open();
      const sweep = async (after: number) => {
        await sweepHotelLibrary({ db: database.db, now: () => new Date(at.getTime() + after * 86_400_000) });
        return (await database.db.query("select 1 from booking.hotel_details union all select 1 from booking.hotel_facts union all select 1 from booking.place_centres")).length;
      };
      expect([await sweep(29), await sweep(31)]).toEqual([3, 0]);
    });
  });
});
