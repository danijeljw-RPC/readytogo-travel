import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { leadsOf } from "../src/booking/party.ts";
import { allocateRooms } from "../src/booking/rooms.ts";
import { findPrebookByPayment, protect, readDetails } from "../src/booking/prebooks.ts";
import { occupanciesOf } from "../src/search/occupancy.ts";
import { testPayments, testServices, useDatabase } from "./harness.ts";
import { acceptanceOf, paymentRequest, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";

const contact = { givenName: "Payer", familyName: "Elsewhere", email: "payer@example.com", phoneCountryCode: "61", phoneNumber: "491570156" };

describe("who sleeps in which room", () => {
  const party = (adults: number, childAges: number[], rooms: number) => ({ adults, childAges, infants: 0, rooms });
  const person = (travellerId: string, change: object = {}) => ({ travellerId, isMinor: false, ageAtTravel: null as number | null, roomNumber: null as number | null, isLead: false, ...change });
  const child = (travellerId: string, change: object = {}) => person(travellerId, { isMinor: true, ...change });
  const codeOf = (...[where, guests]: Parameters<typeof allocateRooms>) => { const found = allocateRooms(where, guests); return found.ok ? found.guests.map(({ travellerId, roomNumber, isLead }) => `${travellerId}${roomNumber}${isLead ? "*" : ""}`).join(" ") : found.code; };

  it("prices each room for its own people", () => {
    expect(occupanciesOf(party(3, [4, 9, 12], 2))).toEqual([{ adults: 2, childAges: [4, 12] }, { adults: 1, childAges: [9] }]);
    expect(occupanciesOf(party(1, [], 3))).toEqual([{ adults: 1, childAges: [] }]);
  });

  it("asks nothing about a single room", () => {
    expect(codeOf(party(2, [5], 1), [child("c"), person("a"), person("b")])).toBe("c1 a1* b1");
    expect(codeOf(party(2, [], 1), [person("a"), person("b", { isLead: true })])).toBe("a1 b1*");
    expect(codeOf(party(2, [], 1), [person("a")])).toBe("a1*");
  });

  it("needs a room for everybody, and an adult for every room", () => {
    const two = party(3, [7], 2);
    expect(codeOf(two, [person("a"), person("b")])).toBe("room_allocation_required");
    expect(codeOf(two, [person("a", { roomNumber: 1 }), person("b")])).toBe("room_allocation_required");
    expect(codeOf(two, [person("a", { roomNumber: 1 })])).toBe("room_lead_required");
    expect(codeOf(two, [person("a", { roomNumber: 1 }), child("c", { roomNumber: 1 })])).toBe("room_lead_required");
    expect(codeOf(two, [person("a", { roomNumber: 1 }), person("b", { roomNumber: 1 }), person("d", { roomNumber: 2 })])).toBe("room_lead_required");
    expect(codeOf(two, [person("a", { roomNumber: 1, isLead: true }), person("b", { roomNumber: 1, isLead: true }), person("d", { roomNumber: 2 })])).toBe("room_lead_required");
    expect(codeOf(two, [person("a", { roomNumber: 1 }), child("c", { roomNumber: 1, isLead: true }), person("d", { roomNumber: 2 })])).toBe("room_lead_required");
    expect(codeOf(two, [person("a", { roomNumber: 1 }), person("b", { roomNumber: 1, isLead: true }), person("d", { roomNumber: 2 }), child("c", { roomNumber: 1 })])).toBe("a1 b1* d2* c1");
    for (const roomNumber of [0, 3, -1]) expect(codeOf(two, [person("a", { roomNumber: 1 }), person("b", { roomNumber })])).toBe("room_allocation_invalid");
  });

  it("holds each room to the people and ages that it was priced for", () => {
    const two = party(2, [4, 9], 2);
    const adults = [person("a", { roomNumber: 1 }), person("b", { roomNumber: 2 })];
    expect(codeOf(two, [...adults, child("c", { roomNumber: 1, ageAtTravel: 4 }), child("d", { roomNumber: 2, ageAtTravel: 9 })])).toBe("a1* b2* c1 d2");
    expect(codeOf(two, [...adults, child("c", { roomNumber: 2, ageAtTravel: 4 })])).toBe("traveller_party_mismatch");
    expect(codeOf(two, [...adults, child("c", { roomNumber: 1 }), child("d", { roomNumber: 1 })])).toBe("traveller_party_mismatch");
    expect(codeOf(two, [...adults, person("e", { roomNumber: 1, isLead: true })])).toBe("traveller_party_mismatch");
    expect(codeOf(party(1, [4, 4], 1), [person("a"), child("c", { ageAtTravel: 4 }), child("d", { ageAtTravel: 4 })])).toBe("a1* c1 d1");
    expect(codeOf(party(1, [4, 5], 1), [person("a"), child("c", { ageAtTravel: 4 }), child("d", { ageAtTravel: 4 })])).toBe("traveller_party_mismatch");
  });

  describe("when a stay is booked", () => {
    const database = useDatabase();
    beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade"));
    const book = "POST /v3.0/rates/book";
    const prepare = async (app: ReturnType<typeof startJourney>) => {
      await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
      const trip = await app.ok("POST", "/trips", { title: "Melbourne", startDate: "2027-02-11", endDate: "2027-02-13" });
      const add = async (givenName: string, isMinor = false): Promise<string> => (await app.ok("POST", "/travellers", { givenName, familyName: "Example", isMinor, guardianAuthorityConfirmed: isMinor })).id;
      const people = { ann: await add("Ann"), bob: await add("Bob"), cleo: await add("Cleo"), kim: await add("Kim", true) };
      const { offers } = await app.ok("POST", "/search/hotels", { destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 3, childAges: [6], rooms: 2, requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1" });
      const offerId: string = offers[0].offerId;
      const start = (travellerAssignments: object[]) => app.send("POST", "/checkouts", { tripId: trip.id, offerIds: [offerId], travellerAssignments });
      return { people, offerId, start };
    };

    it("gives the hotel one name for each room, and the payer apart from them", async () => {
      const app = startJourney(database.db);
      const { people: { ann, bob, cleo, kim }, offerId, start } = await prepare(app);
      const page = await app.ok("GET", `/search/hotels/${offerId}`);
      expect([page.roomCount, page.occupancies]).toEqual([2, [{ adults: 2, childAges: [6] }, { adults: 1, childAges: [] }]]);
      expectSchema(schemas["RoomOccupancy"]!, page.occupancies, "RoomOccupancy");

      for (const [assignments, code] of [
        [[{ travellerId: ann }, { travellerId: bob }], "room_allocation_required"], [[{ travellerId: ann, roomNumber: 1 }], "room_lead_required"],
        [[{ travellerId: ann, roomNumber: 1 }, { travellerId: bob, roomNumber: 3 }], "room_allocation_invalid"],
        [[{ travellerId: ann, roomNumber: 1 }, { travellerId: bob, roomNumber: 2 }, { travellerId: cleo, roomNumber: 2 }], "traveller_party_mismatch"],
        [[{ travellerId: ann, roomNumber: 1 }, { travellerId: ann, roomNumber: 2 }], "invalid_checkout_travellers"],
      ] as const) expect((await start([...assignments])).body.code, JSON.stringify(assignments)).toBe(code);

      const { status, body: checkout } = await start([
        { travellerId: kim, roomNumber: 1, ageAtTravel: 6 }, { travellerId: cleo, roomNumber: 2 }, { travellerId: ann, roomNumber: 1 }, { travellerId: bob, roomNumber: 1, isLead: true }]);
      expect(status).toBe(201);
      await app.ok("POST", `/checkouts/${checkout.id}/acceptance`, acceptanceOf(checkout));
      const { paymentSession } = await app.ok("POST", `/checkouts/${checkout.id}/payment-session`, { contact, passengers: null, returnTo: null });
      await app.ok("POST", `${new URL(paymentSession.paymentUrl).pathname}/complete`);
      expect(app.supplier.last(book).body).toMatchObject({ holder: { firstName: "Payer", lastName: "Elsewhere" } });
      expect(app.supplier.last(book).body.guests).toEqual([
        { occupancyNumber: 1, firstName: "Bob", lastName: "Example", email: contact.email }, { occupancyNumber: 2, firstName: "Cleo", lastName: "Example", email: contact.email }]);

      // It stays with the booking, whatever becomes of the travellers in the account.
      const shown = await app.ok("GET", `/checkouts/${checkout.id}`);
      expect(shown.travellers.map(({ givenName, roomNumber, isLead }: any) => [givenName, roomNumber, isLead]).sort()).toEqual([["Ann", 1, false], ["Bob", 1, true], ["Cleo", 2, true], ["Kim", 1, false]]);
      expect(Object.keys(shown.travellers[0]).sort()).toEqual(schemas["CheckoutTravellerResponse"]!.required!.toSorted());
      const staff = app.everyone.as("staff", ["support-agent"]);
      const forStaff = await staff.send("GET", `/staff/bookings/${checkout.id}`);
      expect(forStaff.body.travellers).toContainEqual(expect.objectContaining({ name: "Bob Example", isMinor: false, roomNumber: 1, isLead: true }));
      const admin = createAdminApp({ ...testServices(database.db), authenticate: async () => ({ subject: "s", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
      expect(await (await admin.request(`/staff/bookings/${checkout.id}`)).text()).toContain("Kim Example (child), room 1");
    });

    it("books a stay as it was paid for before rooms were asked about", async () => {
      const app = startJourney(database.db);
      const checkout = await app.acceptOffer(true);
      const page = await app.openPayment(checkout);
      const keys = testPayments.dataKeys;
      const { reference } = (await database.db.one<{ reference: string }>("select payment_reference as reference from booking.supplier_prebooks"))!;
      const details = readDetails(keys, (await findPrebookByPayment(database.db, reference))!) as any;
      const { rooms: _, ...party } = details.party;
      const old = { ...details, party: { ...party, guests: [{ givenName: "Kid", familyName: "Example", isMinor: true }, { givenName: "Ann", familyName: "Example", isMinor: false }] } };
      await database.db.run("update booking.supplier_prebooks set protected_details = $1", [protect(keys[0]!, reference, old)]);
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
      expect(app.supplier.last(book).body.guests).toMatchObject([{ occupancyNumber: 1, firstName: "Ann", lastName: "Example" }]);
      expect(leadsOf(old.party, { adults: 3, childAges: [], infants: 0, rooms: 2 }).map(({ givenName }) => givenName)).toEqual(["Ann", "Ann"]);
    });

    it("has no rooms on a flight", async () => {
      const app = startJourney(database.db);
      const input = await app.prepare(false);
      const body = (change: object) => ({ ...app.createBody(input), travellerAssignments: [{ travellerId: input.travellerId, ...change }] });
      for (const change of [{ roomNumber: 1 }, { isLead: true }]) expect((await app.send("POST", "/checkouts", body(change))).body.code).toBe("room_allocation_invalid");
      const { travellers, id } = await app.ok("POST", "/checkouts", body({ roomNumber: null, isLead: false }));
      expect(travellers[0]).toMatchObject({ roomNumber: null, isLead: false });
      expect(paymentRequest({ id, travellerId: input.travellerId, componentId: randomUUID() }).passengers).toHaveLength(1);
    });
  });
});
