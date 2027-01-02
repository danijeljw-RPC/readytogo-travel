import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { enqueueCheck, loadCheckout } from "../src/booking/store.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { askAirline, forgetFlightRequests } from "../src/booking/flight-requests.ts";
import { testServices, useDatabase } from "./harness.ts";
import { acceptanceOf, type JourneyCheckout, startJourney } from "./journey.ts";
import { described, expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

describe("requests to an airline", () => {
  const database = useDatabase();
  let [app, checkout, adult, other] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout, string, string];
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'FlightRequests', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  const [{ booking: recorded }] = JSON.parse(recording("flight-booking")).data;
  const [first] = recorded.journey.segments;
  /** A way back, two days later. */
  const back = { ...first, originCode: first.destinationCode, destinationCode: first.originCode, flight: { marketingNumber: "0606" }, departureTime: "2027-02-13T08:10:00", arrivalTime: "2027-02-13T09:40:00" };
  const says = (segments: object[], change: object = {}) => app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1", { data: [{ booking: { ...recorded, status: "CONFIRMED", ...change, journey: { ...recorded.journey, segments } } }] });
  const check = async () => {
    app.advance(10);
    const { components: [component] } = (await loadCheckout(database.db, checkout.id))!;
    await enqueueCheck(database.db, component!, "Customer", "test", app.services.now());
    await checkBookings(app.services);
  };
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await turn(true);
    app = startJourney(database.db);
    const { tripId, travellerId } = await app.prepare(false);
    adult = travellerId;
    other = (await app.ok("POST", "/travellers", { givenName: "Wren", familyName: "Pemberton", isMinor: false, guardianAuthorityConfirmed: false })).id;
    const { offers } = await app.ok("POST", "/search/flights", { legs: [{ origin: "SYD", destination: "AVV", departureDate: "2027-02-11" }], adults: 2, children: 0, infants: 0, cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU" });
    const started = await app.ok("POST", "/checkouts", { tripId, offerIds: [offers[0].offerId], travellerAssignments: [{ travellerId: adult }, { travellerId: other }] });
    await app.ok("POST", `/checkouts/${started.id}/acceptance`, acceptanceOf(started));
    checkout = { id: started.id, travellerId: adult, componentId: started.components[0].id };
    const person = { dateOfBirth: "1990-04-12", gender: "X", nationality: "AU", title: "mr" };
    const { paymentSession } = await app.ok("POST", `/checkouts/${checkout.id}/payment-session`, {
      contact: { givenName: "Marlowe", familyName: "Pemberton", email: "traveller@example.com", phoneCountryCode: "61", phoneNumber: "491570156" }, passengers: [adult, other].map((id) => ({ travellerId: id, ...person })), returnTo: null,
    });
    await app.ok("POST", `${new URL(paymentSession.paymentUrl).pathname}/complete`);
    says([first, back]);
    await check();
    for (const log of logs) log.mockClear();
  });

  const path = (rest = "") => `/checkouts/${checkout.id}/components/${checkout.componentId}/flight-requests${rest}`;
  const shown = () => app.ok("GET", path());
  const ask = (body: object, key?: string) => { app.advance(1); return app.send("POST", path(), { travellerId: adult, hasConsent: true, ...body }, key); };
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where category = 'FlightRequests' and resolved_at is null order by reason")).map(({ reason }) => reason);
  const flights = async (): Promise<string[]> => (await shown()).flights.map(({ id }: any) => id);
  const admin = (roles = ["support-agent"]) => createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff", email: "s@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
  const record = (id: string, answer: string, roles?: string[]) => admin(roles).request(`/staff/bookings/${checkout.id}/flight-requests/${id}`, {
    method: "POST", headers: { origin: "http://localhost", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ answer }).toString(),
  });

  it("are kept for each traveller and flight, and each has its own answer", async () => {
    const [out, home] = await flights();
    expect([out, home].map((id) => id!.split("-").slice(1))).toEqual([["SYD", "AVV", "20270211"], ["AVV", "SYD", "20270213"]]);
    const key = randomUUID();
    for (let i = 0; i < 2; i++) expect((await ask({ flights: [out, home], kind: "Wheelchair", note: "Cannot  climb stairs" }, key)).body.requests).toHaveLength(2);
    expect((await ask({ travellerId: other, flights: [home], kind: "Meal", meal: "Halal" })).status).toBe(200);
    expect(await cases()).toEqual(["flight_request_waiting"]);
    const { requests } = await shown();
    expect(requests.map(({ travellerId, flight, kind, meal, note, status }: any) => [travellerId, flight.id, kind, meal, note, status])).toEqual([
      [adult, out, "Wheelchair", null, "Cannot climb stairs", "Requested"], [adult, home, "Wheelchair", null, "Cannot climb stairs", "Requested"], [other, home, "Meal", "Halal", null, "Requested"]]);

    expect((await record(requests[0].id, "Confirmed")).status).toBe(303);
    expect((await record(requests[1].id, "Declined")).status).toBe(303);
    const now = await shown();
    expect(now.requests.map(({ status }: any) => status)).toEqual(["Confirmed", "Declined", "Requested"]);
    expectSchema(described("GET", "/checkouts/{checkoutId}/components/{componentId}/flight-requests").responses["200"]!.content!["application/json"]!.schema, [now], "flight requests");
    expect(Object.keys(schemas["AskAirlineRequest"]!.properties!)).toEqual(["travellerId", "flights", "kind", "meal", "note", "hasConsent"]);
    // Nothing is charged, and the supplier is sent nothing.
    expect((await app.get(checkout)).payments).toHaveLength(1);
    expect(app.supplier.calls.filter(({ route }) => !route.startsWith("GET")).at(-1)!.route).toBe("POST /v3.0/flights/bookings/");
    // What was turned down can be asked for again.
    expect((await ask({ flights: [home], kind: "Wheelchair" })).status).toBe(200);
  });

  it("are refused without consent, twice, or when they make no sense", async () => {
    const [out] = await flights();
    for (const [body, code] of [
      [{ kind: "Vision", hasConsent: false }, "flight_request_consent_required"], [{ kind: "Meal" }, "flight_request_invalid"], [{ kind: "Pet", meal: "Vegan" }, "flight_request_invalid"],
      [{ kind: "Other" }, "flight_request_invalid"], [{ kind: "Pet", travellerId: randomUUID() }, "flight_request_invalid"], [{ kind: "Pet", flights: [out, out] }, "flight_request_invalid"],
      [{ kind: "Pet", flights: ["QF1-SYD-SIN-20270211"] }, "flight_request_not_possible"],
    ] as const) expect((await ask({ flights: [out], ...body })).body.code, JSON.stringify(body)).toBe(code);
    expect([(await shown()).requests, await cases()]).toEqual([[], []]);
    await ask({ flights: [out], kind: "Hearing" });
    expect((await ask({ flights: [out], kind: "Hearing" })).body.code).toBe("flight_request_repeated");
    expect((await ask({ flights: [out], kind: "Hearing", travellerId: other })).status).toBe(200);
    await turn(false);
    expect(await flights()).toEqual([]);
    expect((await ask({ flights: [out], kind: "Pet" })).body.code).toBe("flight_request_not_possible");
    expect((await app.everyone.as("somebody-else").send("GET", path())).status).toBe(404);
  });

  it("are readable only for support staff and the customer, and stay out of logs and the database's plain text", async () => {
    const [out] = await flights();
    await ask({ flights: [out], kind: "MedicalEquipment", note: "Oxygen concentrator" });
    const page = await admin().request(`/staff/bookings/${checkout.id}`);
    expect(await page.text()).toContain("Oxygen concentrator");
    const refused = await admin(["content-editor"]).request(`/staff/bookings/${checkout.id}`);
    expect([refused.status, (await refused.text()).includes("Oxygen")]).toEqual([403, false]);
    expect((await record((await shown()).requests[0].id, "Confirmed", ["content-editor"])).status).toBe(403);
    const kept = await database.db.query(`select to_jsonb(r)::text as row from booking.flight_requests r union all select to_jsonb(i)::text from booking.idempotency_records i union all select to_jsonb(o)::text from booking.operational_cases o`);
    expect(JSON.stringify([kept, logs.map((log) => log.mock.calls), await app.get(checkout)])).not.toMatch(/Oxygen|MedicalEquipment/);
    for (const [id, answer, status] of [[randomUUID(), "Confirmed", 404], [(await shown()).requests[0].id, "Maybe", 400]] as const) expect((await record(id, answer)).status).toBe(status);
  });

  it("can be withdrawn, and staff hear of it", async () => {
    const [out] = await flights();
    const { body } = await ask({ flights: [out], kind: "Pet" });
    for (let i = 0; i < 2; i++) expect((await app.ok("DELETE", path(`/${body.requests[0].id}`))).requests).toEqual([]);
    expect(await cases()).toEqual(["flight_request_waiting", "flight_request_withdrawn"]);
  });

  it("are forgotten at once when the customer cancels", async () => {
    const [out] = await flights();
    await ask({ flights: [out], kind: "Bassinet" });
    app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1/cancellations", { data: [{ confidence: "confirmed", refund: { display: { amount: 100, currency: "AUD" } }, penalty: { display: { amount: 0, currency: "AUD" } } }] });
    app.supplier.reply("POST /v3.0/flights/bookings/flight-booking-1/cancellations", { data: [{ status: "cancelled" }] });
    const flight = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    const { refundAmount } = await app.ok("GET", `${flight}/cancellation-quote`);
    says([first, back], { status: "CANCELLED" });
    await app.ok("POST", `${flight}/cancellation`, { acceptedRefundAmount: refundAmount });
    expect((await app.get(checkout)).components[0].status).toBe("Cancelled");
    expect(await database.db.query("select 1 from booking.flight_requests")).toEqual([]);
  });

  it("leave staff the traveller and the flight to cancel with the airline, and nothing of what was asked", async () => {
    const [out, home] = await flights();
    await ask({ flights: [out, home], kind: "MedicalEquipment", note: "Oxygen concentrator" });
    await ask({ flights: [out], kind: "Pet", travellerId: other });
    const mine = (await shown()).requests.find(({ travellerId, flight }: any) => travellerId === adult && flight.id === home);
    await record(mine.id, "Confirmed");
    await app.ok("DELETE", path(`/${mine.id}`));
    const page = async () => await (await admin().request(`/staff/bookings/${checkout.id}`)).text();
    const toCancel = async () => /To cancel with the airline<\/h3>([\s\S]*?)<\/section>/.exec(await page())?.[1];
    const listed = (await toCancel())!;
    expect(listed).toContain(`${mine.flight.number}, ${mine.flight.origin} – ${mine.flight.destination}`);
    expect(listed).toMatch(/Confirmed/);
    expect(listed).not.toMatch(/Wren|Oxygen|Medical/);
    expect(JSON.stringify(await database.db.query("select * from booking.flight_request_withdrawals"))).not.toMatch(/Oxygen|MedicalEquipment/);
    const done = (id: string, roles?: string[]) => admin(roles).request(`/staff/bookings/${checkout.id}/flight-withdrawals/${id}`, { method: "POST", headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } });
    expect([(await done(mine.id, ["content-editor"])).status, (await done(randomUUID())).status, (await done(mine.id)).status]).toEqual([403, 404, 303]);
    expect(await toCancel()).toBeUndefined();
    expect(await cases()).toEqual(["flight_request_waiting"]);
  });

  it("are refused for a flight that has just been changed", async () => {
    const [out] = await flights();
    const { db } = database;
    const before = (await loadCheckout(db, checkout.id))!;
    // The airline's change is saved after the checkout was read, and before the booking is locked.
    let isChanged = false;
    const transaction: typeof db.transaction = async (work) => {
      if (!isChanged) {
        isChanged = true;
        says([{ ...first, flight: { marketingNumber: "0701" } }, back]);
        await check();
      }
      return db.transaction(work);
    };
    const services = { ...app.services, db: Object.assign(Object.create(db), { transaction }) };
    expect(await askAirline(services, before, before.components[0]!, { travellerId: adult, flights: [out!], kind: "Bassinet", hasConsent: true }, "k")).toBe("flight_request_not_possible");
    expect(await db.query("select 1 from booking.flight_requests")).toEqual([]);
  });

  it("are not brought back by a late repeat after they were withdrawn", async () => {
    const [out] = await flights();
    const key = randomUUID();
    const { body } = await ask({ flights: [out], kind: "Bassinet" }, key);
    await app.ok("DELETE", path(`/${body.requests[0].id}`));
    expect((await ask({ flights: [out], kind: "Bassinet" }, key)).body.requests).toEqual([]);
    expect((await ask({ flights: [out], kind: "Bassinet" })).body.requests).toHaveLength(1);
  });

  it("are only put aside when they are withdrawn or the flight is cancelled while they are under a legal hold", async () => {
    const [out] = await flights();
    await ask({ flights: [out], kind: "Bassinet" });
    await database.db.run(`with held as (insert into retention.legal_holds (id, matter_reference, reason, authorized_owner_subject, created_at_utc, review_by_utc) values (gen_random_uuid(), 'M-1', 'x', 'x', now(), now()) returning id)
      insert into retention.legal_hold_scopes (id, legal_hold_id, record_class, component_booking_id) select gen_random_uuid(), id, 'FlightRequests', $1 from held`, [checkout.componentId]);
    const kept = async () => (await database.db.query("select 1 from booking.flight_requests")).length;
    const sweep = (days: number) => sweepRetention({ ...testServices(database.db), now: () => new Date(app.services.now().getTime() + days * 24 * 60 * 60_000) });
    const { requests: [one] } = await shown();
    for (let i = 0; i < 2; i++) expect((await app.ok("DELETE", path(`/${one.id}`))).requests).toEqual([]);
    expect([await kept(), await cases()]).toEqual([1, ["flight_request_waiting", "flight_request_withdrawn"]]);
    expect((await record(one.id, "Confirmed")).status).toBe(404);
    await ask({ flights: [out], kind: "Bassinet" });
    await forgetFlightRequests(database.db, app.services.now(), checkout.componentId);
    expect([await kept(), (await shown()).requests]).toEqual([2, []]);
    const noted = () => database.db.query("select done_at is not null as done from booking.flight_request_withdrawals");
    expect(await noted()).toEqual([{ done: true }]);
    await sweep(8);
    expect(await kept()).toBe(2);
    await database.db.run("update retention.legal_holds set released_at_utc = now()");
    await sweep(6);
    expect(await kept()).toBe(2);
    await sweep(8);
    expect(await kept()).toBe(0);
    await sweep(60);
    expect(await noted()).toEqual([]);
  });

  it("go back to staff when the airline changes the flight, and are forgotten when it is cancelled", async () => {
    const [out, home] = await flights();
    await ask({ flights: [out], kind: "Bassinet" });
    says([first, { ...back, flight: { marketingNumber: "0700" } }]);
    await check();
    expect(await cases()).toEqual(["flight_request_waiting"]);
    says([{ ...first, flight: { marketingNumber: "0701" } }, back]);
    await check();
    expect(await cases()).toEqual(["flight_request_flight_changed", "flight_request_waiting"]);
    expect((await shown()).requests[0].flight.id).toBe(out);
    expect(await flights()).toContain(home);
    says([first, back], { status: "CANCELLED" });
    await check();
    expect((await shown()).requests).toEqual([]);
  });

  it("are kept for as long as the trip now lasts", async () => {
    const [out] = await flights();
    await ask({ flights: [out], kind: "Bassinet" });
    says([first, { ...back, departureTime: "2027-02-20T08:10:00", arrivalTime: "2027-02-20T09:40:00" }]);
    await check();
    expect(await database.db.query("select trip_ends_on::text as day from booking.flight_requests")).toEqual([{ day: "2027-02-20" }]);
  });

  it("end with the departure", async () => {
    app.advance(46 * 24 * 60);
    expect((await flights()).map((id) => id.split("-")[3])).toEqual(["20270213"]);
  });
});
