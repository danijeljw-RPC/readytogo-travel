import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { sendGuestNames, sendNamesAgain } from "../src/booking/guest-names.ts";
import { followReplacement } from "../src/booking/replaced.ts";
import { requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";
import { described, expectSchema } from "./openapi.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const amend = "PUT /v3.0/bookings/hotel-booking-1/amend";
const reading = "GET /v3.0/bookings/hotel-booking-1";

describe("names on a hotel booking", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'GuestNames', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  const { data: recorded } = JSON.parse(recording("hotel-booking"));
  const person = (text: string) => { const [firstName, lastName] = text.split(" "); return { firstName, lastName }; };
  const answer = (holder = "Marlowe Pemberton", guest = "Marlowe Pemberton", more = {}) => app.supplier.reply(reading, {
    data: { ...recorded, holder: person(holder), bookedRooms: [{ ...recorded.bookedRooms[0], occupancy_number: 1, ...person(guest), guests: [{ occupancyNumber: 1, ...person(guest) }] }], ...more },
  });
  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await turn(true);
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
    checkout = await app.acceptOffer(true);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    answer();
    await check();
  });

  const path = () => `/checkouts/${checkout.id}/components/${checkout.componentId}/names`;
  const change = (roomNumber: number | null, givenName: string, familyName = "Pemberton", key?: string) => { app.advance(1); return app.send("POST", path(), { roomNumber, givenName, familyName }, key); };
  const shown = () => app.ok("GET", path());
  const statuses = async () => (await shown()).changes.map(({ status }: any) => status);
  const sent = () => app.supplier.calls.filter(({ route }) => route === amend).map(({ body }) => body);
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where category = 'GuestNames' and resolved_at is null order by reason")).map(({ reason }) => reason);
  const staff = () => createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
  const record = (id: string, form: string) => staff().request(`/staff/bookings/${checkout.id}/names/${id}`, {
    method: "POST", headers: { origin: "http://localhost", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: `answer=${form}`,
  });

  it("are corrected for the room alone, kept with the name before, and answered by the hotel through staff", async () => {
    expect(await shown()).toEqual({ names: [{ roomNumber: null, givenName: "Marlowe", familyName: "Pemberton" }, { roomNumber: 1, givenName: "Marlowe", familyName: "Pemberton" }], changes: [] });
    const before = await app.get(checkout);
    const key = randomUUID();
    for (let i = 0; i < 2; i++) expect((await change(1, " Marlow ", "Pemberton", key)).body.changes).toMatchObject([{ roomNumber: 1, from: { givenName: "Marlowe" }, to: { givenName: "Marlow", familyName: "Pemberton" }, status: "Requested" }]);
    app.supplier.answer(amend, async () => { answer("Marlowe Pemberton", "Marlow Pemberton"); return Response.json({ status: "PENDING" }); });
    await sendGuestNames(app.services);
    await sendGuestNames(app.services);
    expect(sent()).toEqual([{ guests: [{ occupancyNumber: 1, firstName: "Marlow", lastName: "Pemberton" }] }]);
    const now = await shown();
    expect([now.names[1].givenName, await statuses(), await cases()]).toEqual(["Marlow", ["Sent"], ["guest_name_to_confirm"]]);
    expect(await (await staff().request(`/staff/bookings/${checkout.id}`)).text()).toMatch(/Corrected names[\s\S]*Marlowe Pemberton[\s\S]*The hotel has Marlow Pemberton/);
    expect((await record(now.changes[0].id, "Maybe")).status).toBe(404);
    expect((await record(randomUUID(), "Accepted")).status).toBe(404);
    expect((await record(now.changes[0].id, "Accepted")).status).toBe(303);
    expect([await statuses(), await cases()]).toEqual([["Accepted"], []]);
    // Our own booking, its reference and its price stay what they were.
    expect(await app.get(checkout)).toMatchObject({ currentRevision: { total: before.currentRevision.total } });
    expect(await database.db.query("select provider_booking_reference as r, (select string_agg(given_name, ',') from booking.traveller_snapshots) as n from booking.component_bookings")).toEqual([{ r: "hotel-booking-1", n: "Marlowe" }]);
    expectSchema(described("GET", "/checkouts/{checkoutId}/components/{componentId}/names").responses["200"]!.content!["application/json"]!.schema,
      [{ ...now, changes: [...now.changes, { ...now.changes[0], roomNumber: null }] }], "names");
    const kept = JSON.stringify([await database.db.query("select * from booking.guest_name_changes"), logs.map((log) => log.mock.calls)]);
    expect(kept).not.toMatch(/Marlow /);
    expect(JSON.stringify(await database.db.query("select * from booking.guest_name_changes"))).not.toContain("Marlow");
  });

  it("are corrected for who booked alone, and for both together", async () => {
    await change(null, "Marla");
    app.supplier.answer(amend, async () => { answer("Marla Pemberton"); return Response.json({}); });
    await sendGuestNames(app.services);
    expect(sent()).toEqual([{ holder: { firstName: "Marla", lastName: "Pemberton" } }]);
    await change(null, "Marlo");
    await change(1, "Marli");
    // Changed his mind before it went out.
    await change(1, "Marlo");
    app.supplier.answer(amend, async () => { answer("Marlo Pemberton", "Marlo Pemberton"); return Response.json({}); });
    await sendGuestNames(app.services);
    expect(sent().at(-1)).toEqual({ holder: { firstName: "Marlo", lastName: "Pemberton" }, guests: [{ occupancyNumber: 1, firstName: "Marlo", lastName: "Pemberton" }] });
    expect(await statuses()).toEqual(["Sent", "Sent", "Sent"]);
  });

  it("are not sent twice when only the answer was lost", async () => {
    await change(1, "Marlow");
    app.supplier.answer(amend, async () => { answer("Marlowe Pemberton", "Marlow Pemberton"); return new Response("", { status: 503 }); });
    await sendGuestNames(app.services);
    expect(await statuses()).toEqual(["Requested"]);
    app.advance(11);
    await sendGuestNames(app.services);
    expect([sent().length, await statuses(), await cases()]).toEqual([1, ["Sent"], ["guest_name_to_confirm"]]);
  });

  it("go to staff after a refusal at once, and when the booking does not take them", async () => {
    await change(1, "Marlow");
    app.supplier.reply(amend, { error: { code: 4000, message: "invalid guest", description: "invalid guest: Marlow Pemberton" } }, 400);
    for (let i = 0; i < 3; i++) { await sendGuestNames(app.services); app.advance(11); }
    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    expect([logged.includes("supplier request failed"), logged.includes("Marlow")]).toEqual([true, false]);
    expect([sent().length, await statuses(), await cases()]).toEqual([1, ["Requested"], ["guest_name_not_sent"]]);
    await change(null, "Marlow");
    app.supplier.reply(amend, {});
    for (let i = 0; i < 6; i++) { await sendGuestNames(app.services); app.advance(11); }
    expect(sent()).toHaveLength(5);
    expect(app.supplier.calls.some(({ route, body }) => route === "PUT /v3.0/bookings/hotel-booking-1" || route.endsWith("/rebook") || body?.method === "NONE")).toBe(false);
  });

  it("are brought to a booking by one run at a time, so that an older one never puts back what a newer one wrote", async () => {
    await change(1, "Marlow");
    let meanwhile = 0;
    app.supplier.answer(amend, async () => {
      if (sent().length === 1) {
        await change(1, "Marla");
        await sendGuestNames(app.services);
        meanwhile = sent().length;
      }
      answer("Marlowe Pemberton", `${sent().at(-1).guests[0].firstName} Pemberton`);
      return Response.json({});
    });
    await sendGuestNames(app.services);
    expect(meanwhile).toBe(1);
    await sendGuestNames(app.services);
    expect(sent().map((body: any) => body.guests[0].firstName)).toEqual(["Marlow", "Marla"]);
    expect([(await shown()).names[1].givenName, await statuses()]).toEqual(["Marla", ["Sent"]]);
  });

  it("do not meet requests for the same booking on their way", async () => {
    await change(1, "Marlow");
    await database.db.run("insert into booking.stay_request_runs (component_booking_id, ends_at) values ($1, $2)", [checkout.componentId, new Date(app.services.now().getTime() + 60_000)]);
    await sendGuestNames(app.services);
    expect([sent(), await database.db.query("select attempts from booking.guest_name_changes")]).toEqual([[], [{ attempts: 0 }]]);
  });

  describe("when Nuitée replaces the booking while the old one is told", () => {
    const unsent = () => database.db.query("select attempts, sent_at from booking.guest_name_changes");
    const replace = () => followReplacement(database.db, app.services.now(), { componentId: checkout.componentId, from: "hotel-booking-1", to: "hotel-booking-2" });

    it("still go to the new one when the old one took them", async () => {
      await change(1, "Marlow");
      app.supplier.answer(amend, async () => { answer("Marlowe Pemberton", "Marlow Pemberton"); await replace(); return Response.json({}); });
      await sendGuestNames(app.services);
      expect([await unsent(), await cases()]).toEqual([[{ attempts: 0, sent_at: null }], []]);
    });

    it("still go to the new one when the old one refused them", async () => {
      await change(1, "Marlow");
      app.supplier.answer(amend, async () => { await replace(); return Response.json({ error: { code: 404, message: "not found" } }, { status: 404 }); });
      await sendGuestNames(app.services);
      expect([await unsent(), await cases()]).toEqual([[{ attempts: 0, sent_at: null }], []]);
    });
  });

  it("go to staff once when the last try was interrupted", async () => {
    await change(1, "Marlow");
    await database.db.run("update booking.guest_name_changes set attempts = 4, tried_at = $1", [app.services.now()]);
    app.advance(9);
    await sendGuestNames(app.services);
    expect(await cases()).toEqual([]);
    app.advance(2);
    await sendGuestNames(app.services);
    expect([await cases(), sent()]).toEqual([["guest_name_not_sent"], []]);
    await database.db.run("delete from booking.operational_cases");
    app.advance(11);
    await sendGuestNames(app.services);
    expect(await cases()).toEqual([]);
  });

  it("are not tried again once staff have them, when another name is corrected", async () => {
    app.supplier.reply(amend, { error: { code: 4000, message: "no" } }, 400);
    await change(1, "Marlow");
    await sendGuestNames(app.services);
    expect(await cases()).toEqual(["guest_name_not_sent"]);
    app.supplier.answer(amend, async () => { answer("Marla Pemberton"); return Response.json({ status: "PENDING" }); });
    await change(null, "Marla");
    await sendGuestNames(app.services);
    expect(sent().at(-1)).toEqual({ holder: { firstName: "Marla", lastName: "Pemberton" } });
    expect(await statuses()).toEqual(["Requested", "Sent"]);
    app.advance(60);
    await sendGuestNames(app.services);
    expect(sent()).toHaveLength(2);
  });

  it("are not brought back by a late repeat of an earlier request", async () => {
    const key = randomUUID();
    await change(1, "Marlow", "Pemberton", key);
    await change(1, "Marlon");
    const { changes } = (await change(1, "Marlow", "Pemberton", key)).body;
    expect(changes.map(({ to, status }: any) => [to.givenName, status])).toEqual([["Marlon", "Requested"]]);
    app.supplier.answer(amend, async () => { answer("Marlowe Pemberton", "Marlon Pemberton"); return Response.json({ status: "PENDING" }); });
    await sendGuestNames(app.services);
    expect(sent()).toMatchObject([{ guests: [{ firstName: "Marlon" }] }]);
    expect(await statuses()).toEqual(["Sent"]);
  });

  it("have to be confirmed again by the hotel of a booking that took the place of theirs", async () => {
    app.supplier.answer(amend, async () => { answer("Marlowe Pemberton", "Marlow Pemberton"); return Response.json({ status: "PENDING" }); });
    await change(1, "Marlow");
    await sendGuestNames(app.services);
    await record((await shown()).changes[0].id, "Accepted");
    expect([await statuses(), await cases()]).toEqual([["Accepted"], []]);
    await sendNamesAgain(database.db, checkout.componentId);
    expect(await statuses()).toEqual(["Requested"]);
    await sendGuestNames(app.services);
    expect([await statuses(), await cases()]).toEqual([["Sent"], ["guest_name_to_confirm"]]);
  });

  it("are kept until 90 days after the stay as it is now", async () => {
    app.supplier.reply(amend, { status: "PENDING" });
    await change(1, "Marlow");
    answer("Marlowe Pemberton", "Marlow Pemberton", { checkout: "2027-02-20" });
    await check();
    expect(await database.db.query("select stay_ends_on::text as day from booking.guest_name_changes")).toEqual([{ day: "2027-02-20" }]);
  });

  it("are refused when they make no sense, are someone else's, or cannot change any more", async () => {
    expect((await change(1, "Marlowe")).body.code).toBe("guest_name_unchanged");
    expect((await change(2, "Marlow")).body.code).toBe("guest_name_invalid");
    for (const bad of ["", "  ", "<b>", "R2D2", "x".repeat(101)]) expect((await change(1, bad)).status, bad).toBe(400);
    const other = app.everyone.as("somebody-else");
    expect((await other.send("GET", path())).status).toBe(404);
    expect((await other.send("POST", path(), { roomNumber: 1, givenName: "A", familyName: "B" }, { "idempotency-key": randomUUID() })).status).toBe(404);
    app.supplier.fail(reading);
    expect(await shown()).toEqual({ names: [], changes: [] });
    answer();
    await turn(false);
    expect([(await shown()).names, (await change(1, "Marlow")).body.code]).toEqual([[], "guest_name_not_changeable"]);
    await turn(true);
    app.advance(60 * 24 * 400);
    expect((await change(1, "Marlow")).body.code).toBe("guest_name_not_changeable");
  });

  it("can never carry anything else to the supplier", () => {
    const may = (body: unknown) => () => requireCustomerFunded("LiteAPI", "x", "PUT", "bookings/b/amend", body);
    const named = { firstName: "A", lastName: "B" };
    for (const body of [{ holder: named }, { guests: [{ ...named, occupancyNumber: 1 }] }, { holder: named, guests: [{ ...named, occupancyNumber: 1 }] }]) expect(may(body)).not.toThrow();
    for (const body of [{ holder: { ...named, email: "x" } }, { holder: named, remarks: "x" }, { guests: [{ ...named, occupancyNumber: 1, remarks: "x" }] }, { guests: [named] }, { holder: named, guests: [] }, { holder: named, payment: {} }]) expect(may(body), JSON.stringify(body)).toThrow();
  });
});
