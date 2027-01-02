import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { canonicalSnapshot, describeChange } from "../src/booking/versions.ts";
import { bookedPerks, missingPerks, perksOf } from "../src/search/perks.ts";
import { testClient, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording, SupplierStub } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const perk = (name: string, amount: number | null = 0, level: string | null = "HOTEL", currency: string | null = "USD") => ({ perkId: 1, name, amount, currency, level });
const breakfast = perk("Daily breakfast for 2", 40);
const late = perk("Late check-out if available", 20);
const early = perk("Early check-in, subject to availability");

describe("perks from a hotel", () => {
  const database = useDatabase();
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'Perks', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  beforeEach(() => turn(true));
  const ratesOf = (...perks: unknown[]) => {
    const reply = JSON.parse(recording("hotel-rates"));
    const [room] = reply.data[0].roomTypes;
    room.rates = perks.map((list) => ({ ...room.rates[0], perks: list }));
    return reply;
  };
  const find = async (...perks: unknown[]) => {
    const supplier = new SupplierStub();
    supplier.reply("POST /v3.0/hotels/rates", ratesOf(...perks));
    const reply = await testClient(database.db, { suppliers: supplier.suppliers(), now: () => new Date("2026-12-28T08:00:00Z") }).send("POST", "/search/hotels",
      { destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 2, childAges: [], rooms: perks.length, requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1" });
    return reply.body.offers[0];
  };

  it("are listed once for the stay, or with their room, and are in no price", async () => {
    const plain = await find([], []);
    const offer = await find([breakfast, late, perk("Welcome drink", 0, "ROOM")], [breakfast, late, perk("Room upgrade", 60, "ROOM_RATE"), perk("Gift", 5, "GALAXY")]);
    expect(offer.perks).toEqual([
      { name: "Daily breakfast for 2", isGuaranteed: true, rooms: [], value: { amount: 40, currency: "USD" } }, { name: "Late check-out if available", isGuaranteed: false, rooms: [], value: { amount: 20, currency: "USD" } },
      { name: "Welcome drink", isGuaranteed: true, rooms: [1], value: null }, { name: "Room upgrade", isGuaranteed: true, rooms: [2], value: { amount: 60, currency: "USD" } },
      { name: "Gift", isGuaranteed: true, rooms: [], value: { amount: 5, currency: "USD" } }]);
    expect([offer.price, offer.usualPrice]).toEqual([plain.price, null]);
    expectSchema(schemas["HotelOfferHttpResponse"]!.properties!["perks"]!, [offer.perks], "perks");
  });

  it("put up with what is missing or unknown", async () => {
    for (const none of [[], null, undefined, "x", [{}, null, perk(" ")]]) expect((await find(none)).perks).toEqual([]);
    expect(perksOf([{ perks: [perk("Spa. Every day.", null, null, null), perk("Spa. Every day.", 10, "ROOM", "dollars"), perk("Parking; free", -1)] }])).toEqual([
      { name: "Spa Every day", isGuaranteed: true, rooms: [], value: null }, { name: "Parking free", isGuaranteed: true, rooms: [], value: null }]);
    for (const name of ["Upgrade upon availability", "Early check-in on request", "Late checkout when possible", "Subject to hotel approval: upgrade"]) expect(perksOf([{ perks: [perk(name)] }])[0]!.isGuaranteed, name).toBe(false);
  });

  it("are shown to nobody while they are switched off", async () => {
    await turn(false);
    expect((await find([breakfast])).perks).toEqual([]);
  });

  describe("at checkout", () => {
    beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade"));
    const start = async (searched: unknown[], final: unknown) => {
      const app = startJourney(database.db);
      const prebook = JSON.parse(recording("hotel-prebook"));
      prebook.data.roomTypes[0].rates[0].perks = final;
      app.supplier.reply("POST /v3.0/hotels/rates", ratesOf(searched));
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      return { app, checkout: await app.acceptOffer(true) };
    };
    const shown = (checkout: any) => checkout.currentRevision.components[0].lines.find(({ label }: any) => label === "Perks from the hotel")?.values;

    it("are accepted with the other conditions, and stay with the booking", async () => {
      const { app, checkout } = await start([breakfast, early], [early, breakfast]);
      const lines = ["Daily breakfast for 2 · Value: USD 40.00", "Early check-in, subject to availability · Not guaranteed"];
      const before = await app.get(checkout);
      expect(shown(before)).toEqual(lines);
      expect(before.currentRevision.components[0].lines.find(({ label }: any) => label === "Cancellation").values).toEqual(["Non-refundable"]);
      expect(before.currentRevision.components[0].productDetail).toContain("Hotel perks: Daily breakfast for 2 (USD 40.00); Early check-in, subject to availability.");
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      expect(shown(await app.get(checkout)).toSorted()).toEqual(lines);
    });

    it.each([
      ["lost", [early], ["Early check-in, subject to availability · Not guaranteed"]], ["worth less", [perk("Daily breakfast for 2", 20), early], ["Daily breakfast for 2 · Value: USD 20.00", "Early check-in, subject to availability · Not guaranteed"]],
      ["not mentioned", null, undefined],
    ])("ask again when one is %s", async (_, final, left) => {
      const { app, checkout } = await start([breakfast, early], final);
      await expect(app.openPayment(checkout)).rejects.toThrow();
      const now = await app.get(checkout);
      expect(now).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2 } });
      expect(shown(now)).toEqual(left);
    });

    it("do not appear at the last moment when none were shown", async () => {
      await turn(false);
      const { app, checkout } = await start([breakfast], [breakfast]);
      expect(await app.openPayment(checkout)).toMatch(/^\/pay\//);
      expect(shown(await app.get(checkout))).toBeUndefined();
    });

    it.each([[[late], 1], [[breakfast, late], 0], [undefined, 0]])("tell staff when the booking has only %j", async (booked, cases) => {
      const { app, checkout } = await start([breakfast], [breakfast]);
      const booking = JSON.parse(recording("hotel-booking"));
      booking.data.bookedRooms[0].rate = { perks: booked };
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", booking);
      await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01'");
      await checkBookings(app.services);
      expect(await database.db.query("select reason from booking.operational_cases where category = 'Perks'")).toHaveLength(cases);
      const [version] = await database.db.query<{ json: string }>("select canonical_snapshot_json as json from booking.booking_versions");
      expect(JSON.parse(version!.json).hotel.perks).toEqual(booked?.map(({ name }) => ({ name, rooms: [] })));
    });

    it("tell staff once the supplier lists them, and again only about a further loss", async () => {
      const { app, checkout } = await start([breakfast, late], [breakfast, late]);
      const booking = JSON.parse(recording("hotel-booking"));
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      const check = async (status: string, perks: unknown) => {
        Object.assign(booking.data, { status });
        booking.data.bookedRooms[0].rate = { perks };
        app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", booking);
        app.advance(60);
        await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01'");
        await checkBookings(app.services);
        return (await database.db.query("select 1 from booking.operational_cases where category = 'Perks'")).length;
      };
      const settle = () => database.db.run("update booking.operational_cases set resolved_at = created_at where category = 'Perks'");
      expect([await check("PENDING", [breakfast, late]), await check("CONFIRMED", undefined), await check("CONFIRMED", [late])]).toEqual([0, 0, 1]);
      await settle();
      expect([await check("CONFIRMED", [late]), await check("CONFIRMED", [])]).toEqual([1, 2]);
      await settle();
      expect(await check("CONFIRMED", [])).toBe(2);
    });

    it("stay as they were while the supplier says nothing about them", async () => {
      const { app, checkout } = await start([breakfast], [breakfast]);
      const booking = JSON.parse(recording("hotel-booking"));
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      const versions = async (perks: unknown, change = {}) => {
        Object.assign(booking.data, change);
        booking.data.bookedRooms[0].rate = { perks };
        app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", booking);
        app.advance(60);
        await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01'");
        await checkBookings(app.services);
        const rows = await database.db.query<{ flags: string; perks: unknown }>("select flags_json as flags, canonical_snapshot_json::jsonb -> 'hotel' -> 'perks' as perks from booking.booking_versions order by version_number");
        return rows.map(({ flags, perks: kept }) => [flags, Array.isArray(kept) ? kept.length : 0]);
      };
      const first = ['["initial"]', 1];
      for (const perks of [[breakfast], undefined, [breakfast]]) expect(await versions(perks)).toEqual([first]);
      // What is known stays known through another change, until the supplier says that there are none.
      const changed = ['["details"]', 1];
      expect(await versions(undefined, { hotelConfirmationCode: "NEW-1" })).toEqual([first, changed]);
      expect(await versions([])).toEqual([first, changed, ['["inclusion"]', 0]]);
    });
  });

  it("are missed in every room that a perk for the whole stay no longer covers", () => {
    const room = (occupancy: number, ...perks: unknown[]) => ({ occupancy_number: occupancy, rate: { perks } });
    const inRoom = perk("Breakfast", 0, "ROOM");
    const accepted = perksOf([{ perks: [perk("Breakfast")] }, { perks: [perk("Breakfast")] }]);
    expect(missingPerks(accepted, bookedPerks([room(1, inRoom), room(2)]), 2)).toEqual(["Breakfast, room 2"]);
    expect(missingPerks(accepted, bookedPerks([room(1, inRoom), room(2, inRoom)]), 2)).toEqual([]);
    expect(missingPerks(accepted, bookedPerks([room(1, perk("Breakfast")), room(2)]), 2)).toEqual([]);
    // One that comes back for a room misses less than before, and nothing new.
    expect(missingPerks(accepted, bookedPerks([room(1), room(2)]), 2)).toEqual(["Breakfast, room 1", "Breakfast, room 2"]);
  });

  it("are missed in one of two rooms", () => {
    const room = (occupancy: number, ...perks: unknown[]) => ({ occupancy_number: occupancy, rate: { perks } });
    const inRoom = (name: string) => perk(name, 0, "ROOM");
    const accepted = perksOf([{ perks: [inRoom("Breakfast"), late] }, { perks: [inRoom("Breakfast"), late] }]);
    const both = bookedPerks([room(2, inRoom("Breakfast"), late), room(1, inRoom("Breakfast"), late)]);
    const one = bookedPerks([room(2, late), room(1, inRoom("Breakfast"), late)]);
    expect(both).toEqual([{ name: "Breakfast", rooms: [1, 2] }, { name: "Late check-out if available", rooms: [] }]);
    expect([missingPerks(accepted, both, 2), missingPerks(accepted, one, 2), missingPerks(accepted, [{ name: "Breakfast", rooms: [] }], 2)]).toEqual([[], ["Breakfast, room 2"], ["Late check-out if available, room 1", "Late check-out if available, room 2"]]);
    const hotel = { propertyName: "Novotel", checkIn: "2027-02-11", checkOut: "2027-02-13", room: "Queen", inclusions: [], cancellationPolicy: "" };
    const snapshot = (perks: typeof one) => canonicalSnapshot({ product: "Hotel", status: "Confirmed", customerConfirmation: "x", hotel: { ...hotel, perks }, flightSegments: [], total: 1, currency: "AUD", supplierObservedAt: null });
    expect(describeChange(snapshot(both), snapshot(one))).toMatchObject({ flags: ["inclusion"], severity: "Material", tellCustomer: true });
  });
});
