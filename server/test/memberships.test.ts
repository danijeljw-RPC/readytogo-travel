import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { keepChoices, masked, sealMembershipsAgain } from "../src/loyalty/memberships.ts";
import { loadCheckout } from "../src/booking/store.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { testServices, useDatabase } from "./harness.ts";
import { acceptanceOf, type JourneyCheckout, startJourney } from "./journey.ts";
import { described, expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const logged = () => JSON.stringify(logs.map((log) => log.mock.calls));
const qantas = { programmeKey: "qantas-frequent-flyer" };

describe("memberships", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await database.db.run("truncate consumer.memberships");
    await database.db.run("update loyalty.programmes set retired_on = null");
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
  });
  const person = async (givenName: string): Promise<string> => (await app.ok("POST", "/travellers", { givenName, familyName: "Pemberton", isMinor: false, guardianAuthorityConfirmed: false })).id;
  const add = (travellerId: string, body: object) => { app.advance(1); return app.send("POST", `/travellers/${travellerId}/memberships`, body); };
  const list = () => app.ok("GET", "/memberships");
  const count = async (table: string) => (await database.db.one<{ n: number }>(`select count(*)::int as n from ${table}`))!.n;

  describe("of travellers", () => {
    let [ann, ben] = ["", ""];
    beforeEach(async () => {
      await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
      [ann, ben] = [await person("Ann"), await person("Ben")];
    });

    it("keep each traveller's own number for the same programme, with its zeros", async () => {
      expect((await add(ann, { ...qantas, number: " 0012345678 " })).status).toBe(200);
      expect((await add(ben, { ...qantas, number: "0087654321" })).status).toBe(200);
      expect((await add(ben, { name: "  Regional  Club ", kind: "Airline", number: "AB-1" })).status).toBe(200);
      const all = await list();
      expect(all.map(({ travellerId, programme, number }: any) => [travellerId, programme.key, programme.name, number])).toEqual([
        [ann, "qantas-frequent-flyer", "Qantas Frequent Flyer", "0012345678"], [ben, "qantas-frequent-flyer", "Qantas Frequent Flyer", "0087654321"], [ben, null, "Regional Club", "AB-1"]]);
      expectSchema(described("GET", "/memberships").responses["200"]!.content!["application/json"]!.schema, [all], "memberships");
      expect(JSON.stringify(await database.db.query("select * from consumer.memberships"))).not.toMatch(/0012345678|0087654321|AB-1/);
      expect(logged()).not.toContain("0012345678");
    });

    it("refuse what cannot be right, and the same programme twice", async () => {
      await add(ann, { ...qantas, number: "001" });
      await add(ann, { name: "Regional Club", kind: "Airline", number: "1234" });
      const refused = async (body: object, traveller = ann) => { const { status, body: answer } = await add(traveller, body); return [status, answer.code]; };
      expect(await refused({ ...qantas, number: "002" })).toEqual([409, "membership_exists"]);
      expect(await refused({ name: "regional club", kind: "Airline", number: "002" })).toEqual([409, "membership_exists"]);
      for (const body of [{ ...qantas, number: "1" }, { ...qantas, number: "<b>12" }, { ...qantas, number: "1".repeat(41) }, { programmeKey: "nothing", number: "123" }, { ...qantas, name: "X", number: "123" },
        { name: "X", number: "123" }, { name: "X", kind: "Boat", number: "123" }, { name: " - ", kind: "Airline", number: "123" }, { number: "123" }]) expect(await refused(body, ben), JSON.stringify(body)).toEqual([400, "membership_invalid"]);
      expect(await list()).toHaveLength(2);
    });

    it("can be changed and removed, and go with the traveller", async () => {
      await add(ann, { ...qantas, number: "001" });
      await add(ben, { ...qantas, number: "002" });
      const [first] = await list();
      expect((await app.ok("PUT", `/memberships/${first.id}`, { number: "0099" }))[0]).toMatchObject({ id: first.id, number: "0099" });
      expect((await app.send("PUT", `/memberships/${first.id}`, { number: "!" })).status).toBe(400);
      expect(await app.ok("DELETE", `/memberships/${first.id}`)).toHaveLength(1);
      expect((await app.send("PUT", `/memberships/${first.id}`, { number: "0099" })).status).toBe(404);
      await app.send("DELETE", `/travellers/${ben}`);
      expect(await count("consumer.memberships")).toBe(0);
    });

    it("are nobody else's business", async () => {
      await add(ann, { ...qantas, number: "001" });
      const [{ id }] = await list();
      const other = app.everyone.as("somebody-else");
      expect((await other.send("GET", "/memberships")).status).toBe(409);
      await other.send("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
      expect((await other.send("GET", "/memberships")).body).toEqual([]);
      expect((await other.send("POST", `/travellers/${ann}/memberships`, { ...qantas, number: "666" })).status).toBe(404);
      expect((await other.send("PUT", `/memberships/${id}`, { number: "666" })).status).toBe(404);
      await other.send("DELETE", `/memberships/${id}`);
      expect((await app.everyone.send("GET", "/memberships")).status).toBe(401);
      expect((await list())[0].number).toBe("001");
    });

    it("stay when a programme is retired, which nobody else can choose", async () => {
      await add(ann, { ...qantas, number: "001" });
      await database.db.run("update loyalty.programmes set retired_on = '2026-01-01' where key = 'qantas-frequent-flyer'");
      expect(await list()).toMatchObject([{ isRetired: true, number: "001", programme: { name: "Qantas Frequent Flyer" } }]);
      expect((await add(ben, { ...qantas, number: "002" })).body.code).toBe("membership_invalid");
    });

    it("are deleted when the account is closed", async () => {
      await add(ann, { ...qantas, number: "001" });
      expect((await app.send("POST", "/me/close")).status).toBe(204);
      expect(await count("consumer.memberships")).toBe(0);
    });

    it("are encrypted again when the key changes", async () => {
      await add(ann, { ...qantas, number: "0012345" });
      const { payments } = app.services;
      const old = payments.dataKeys[0];
      const next = { ...app.services, payments: { ...payments, dataKeys: ["the-next-key", old] as const } };
      const before = await database.db.one("select protected_number, key_mark from consumer.memberships");
      await sealMembershipsAgain(next);
      const after = await database.db.one("select protected_number, key_mark from consumer.memberships");
      expect(after).not.toEqual(before);
      await sealMembershipsAgain(next);
      expect(await database.db.one("select protected_number, key_mark from consumer.memberships")).toEqual(after);
      // The old key alone opens nothing any more, and says so without the number.
      expect(await list()).toEqual([]);
      expect(logged()).toContain("a membership number cannot be read");
      expect(logged()).not.toContain("0012345");
    });
  });

  describe("of a booking", () => {
    let [checkout, ann, ben] = [] as unknown as [JourneyCheckout, string, string];
    const contact = { givenName: "Marlowe", familyName: "Pemberton", email: "traveller@example.com", phoneCountryCode: "61", phoneNumber: "491570156" };
    const pay = (memberships: unknown[] | null) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, {
      contact, passengers: [ann, ben].map((travellerId) => ({ travellerId, dateOfBirth: "1990-04-12", gender: "X", nationality: "AU", title: "mr" })), ...(memberships ? { memberships } : {}), returnTo: "app",
    });
    const chosen = () => app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/memberships`);
    beforeEach(async () => {
      const { tripId, travellerId } = await app.prepare(false);
      [ann, ben] = [travellerId, await person("Ben")];
      const { offers } = await app.ok("POST", "/search/flights", {
        legs: [{ origin: "SYD", destination: "AVV", departureDate: "2027-02-11" }], adults: 2, children: 0, infants: 0, cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU" });
      const started = await app.ok("POST", "/checkouts", { tripId, offerIds: [offers[0].offerId], travellerAssignments: [{ travellerId: ann }, { travellerId: ben }] });
      await app.ok("POST", `/checkouts/${started.id}/acceptance`, acceptanceOf(started));
      checkout = { id: started.id, travellerId: ann, componentId: started.components[0].id };
    });

    it("keep what each passenger chose, whatever happens to their list later", async () => {
      await add(ann, { ...qantas, number: "0012345678" });
      expect((await pay([{ travellerId: ann, ...qantas, number: "0012345678" }, { travellerId: ben, ...qantas, number: "0087654321" }])).status).toBe(200);
      const [saved] = await list();
      await app.ok("PUT", `/memberships/${saved.id}`, { number: "555" });
      await app.ok("DELETE", `/memberships/${saved.id}`);
      await app.send("DELETE", `/travellers/${ann}`);
      await database.db.run("update loyalty.programmes set name = 'Renamed' where key = 'qantas-frequent-flyer'");
      const shown = await chosen();
      await database.db.run("update loyalty.programmes set name = 'Qantas Frequent Flyer' where key = 'qantas-frequent-flyer'");
      const programme = { key: "qantas-frequent-flyer", kind: "Airline", name: "Qantas Frequent Flyer" };
      expect(shown).toHaveLength(2);
      expect(shown).toEqual(expect.arrayContaining([{ travellerId: ann, programme, number: "•••• 678", outcome: "SavedOnly" }, { travellerId: ben, programme, number: "•••• 321", outcome: "SavedOnly" }]));
      expectSchema(schemas.MembershipChoice!, [...shown, { ...shown[0], programme: { ...programme, key: null } }], "choice");
      // Nothing of it went to the supplier, into the kept details or into the logs.
      expect(JSON.stringify(app.supplier.calls)).not.toContain("0012345678");
      expect(JSON.stringify(await database.db.query("select * from booking.membership_choices, booking.idempotency_records"))).not.toMatch(/0012345678|0087654321/);
      expect(logged()).not.toMatch(/0012345678|0087654321/);
    });

    it("are kept aside under a legal hold when other ones are chosen for the next payment", async () => {
      await database.db.run(`with held as (insert into retention.legal_holds (id, matter_reference, reason, authorized_owner_subject, created_at_utc, review_by_utc) values (gen_random_uuid(), 'M-1', 'x', 'x', now(), now()) returning id)
        insert into retention.legal_hold_scopes (id, legal_hold_id, record_class, component_booking_id) select gen_random_uuid(), id, 'MembershipNumbers', $1 from held`, [checkout.componentId]);
      const saved = (await loadCheckout(database.db, checkout.id))!;
      const keep = (number: string) => database.db.transaction((tx) => keepChoices(tx, app.services.payments.dataKeys, app.services.now(), saved, checkout.componentId, "2027-02-11",
        [{ travellerId: ann, programme: { key: null, kind: "Airline", name: "Regional Club" }, number, mayBeSent: false }], () => "SavedOnly"));
      for (const number of ["1111111", "2222222", "3333333"]) await keep(number);
      expect((await chosen()).map(({ number }: any) => number)).toEqual(["•••• 333"]);
      expect(await count("booking.membership_choices")).toBe(3);
      await database.db.run("update retention.legal_holds set released_at_utc = now()");
      await keep("4444444");
      expect(await count("booking.membership_choices")).toBe(3);
      const sweep = (days: number) => sweepRetention({ ...testServices(database.db), ...app.services, now: () => new Date(app.services.now().getTime() + days * 24 * 60 * 60_000) });
      // Payment has begun, so the checkout itself stays.
      await database.db.run("update booking.checkout_sessions set status = 'PaymentPending'");
      await sweep(91);
      expect((await chosen()).map(({ number }: any) => number)).toEqual(["•••• 444"]);
      expect(await count("booking.membership_choices")).toBe(1);
    });

    it("do without, for one passenger or all", async () => {
      expect((await pay([{ travellerId: ben, name: "Regional Club", kind: "Airline", number: "42" }])).status).toBe(200);
      expect(await chosen()).toEqual([{ travellerId: ben, programme: { key: null, kind: "Airline", name: "Regional Club" }, number: "••••", outcome: "SavedOnly" }]);
    });

    it("refuse what does not belong, before anything is held", async () => {
      const stranger = randomUUID();
      for (const memberships of [[{ travellerId: stranger, ...qantas, number: "123" }], [{ travellerId: ann, ...qantas, number: "?" }], [{ travellerId: ann, programmeKey: "hilton-honors", number: "123" }],
        [{ travellerId: ann, ...qantas, number: "123" }, { travellerId: ann, programmeKey: "krisflyer", number: "123" }]]) {
        const { status, body } = await pay(memberships);
        expect([status, body.code]).toEqual([400, "membership_invalid"]);
      }
      expect(await count("booking.supplier_prebooks")).toBe(0);
      expect((await pay(null)).status).toBe(200);
      expect(await chosen()).toEqual([]);
    });

    it("are only for the owner, and masked for staff", async () => {
      await pay([{ travellerId: ann, ...qantas, number: "0012345678" }]);
      const other = app.everyone.as("somebody-else");
      expect((await other.send("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/memberships`)).status).toBe(404);
      const admin = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
      const html = await (await admin.request(`http://localhost/staff/bookings/${checkout.id}`)).text();
      expect(html).toContain("•••• 678");
      expect(html).toContain("Not sent to the supplier");
      expect(html).not.toContain("0012345678");
    });

    it("are kept until 90 days after the trip as it is now", async () => {
      const { paymentSession } = (await pay([{ travellerId: ann, ...qantas, number: "0012345678" }])).body;
      await app.ok("POST", `${new URL(paymentSession.paymentUrl).pathname}/complete`);
      const reply = JSON.parse(recording("flight-booking"));
      const [{ booking }] = reply.data;
      booking.status = "CONFIRMED";
      Object.assign(booking.journey.segments.at(-1), { departureTime: "2027-02-20T08:10:00", arrivalTime: "2027-02-20T09:40:00" });
      app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1", reply);
      app.advance(10);
      await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
      await checkBookings(app.services);
      expect(await database.db.query("select trip_ends_on::text as day from booking.membership_choices")).toEqual([{ day: "2027-02-20" }]);
    });

    it("are deleted 90 days after the trip", async () => {
      await pay([{ travellerId: ann, ...qantas, number: "0012345678" }]);
      const sweep = (at: string) => sweepRetention({ ...testServices(database.db), ...app.services, now: () => new Date(at) });
      const { ends } = (await database.db.one<{ ends: string }>("select trip_ends_on::text as ends from booking.membership_choices"))!;
      expect(ends).toBe("2027-02-11");
      // Keeps the unfinished checkout itself out of the way.
      await database.db.run("update booking.component_bookings set status = 'Confirmed'");
      await sweep("2027-05-11T00:00:00Z");
      expect(await count("booking.membership_choices")).toBe(1);
      await sweep("2027-05-14T00:00:00Z");
      expect(await count("booking.membership_choices")).toBe(0);
    });
  });

  it("show nothing of a short number", () => {
    expect(["1234567", "00 12-345", "123456", ""].map(masked)).toEqual(["•••• 567", "•••• 345", "••••", "••••"]);
  });
});
