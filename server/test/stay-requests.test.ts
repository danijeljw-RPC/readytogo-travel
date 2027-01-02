import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { followReplacement } from "../src/booking/replaced.ts";
import { answerRequest, forgetStayRequests, sendStayRequests } from "../src/booking/stay-requests.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";
import { described, expectSchema, schemas } from "./openapi.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const amend = "PUT /v3.0/bookings/hotel-booking-1/amend";
const reading = "GET /v3.0/bookings/hotel-booking-1";

describe("requests to a hotel", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'StayRequests', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await turn(true);
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
  });

  const path = (rest = "") => `/checkouts/${checkout.id}/components/${checkout.componentId}/requests${rest}`;
  const ask = (body: object, key?: string) => { app.advance(1); return app.send("POST", path(), { roomNumber: 1, ...body }, key); };
  const shown = () => app.ok("GET", path());
  const pay = async () => app.ok("POST", `${await app.openPayment(checkout)}/complete`);
  const { data: recorded } = JSON.parse(recording("hotel-booking"));
  const answer = (remarks: string | null, lastName = "Pemberton") => app.supplier.reply(reading, {
    data: { ...recorded, holder: { firstName: "Marlowe", lastName: "Pemberton" }, bookedRooms: [{ ...recorded.bookedRooms[0], occupancy_number: 1, firstName: "Marlowe", lastName, guests: remarks === null ? null : [{ occupancyNumber: 1, firstName: "Marlowe", lastName, remarks }] }] },
  });
  const booked = async () => {
    checkout = await app.acceptOffer(true);
    await pay();
    answer(null);
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  const holdThem = () => database.db.run(
    `with held as (insert into retention.legal_holds (id, matter_reference, reason, authorized_owner_subject, created_at_utc, review_by_utc) values (gen_random_uuid(), 'M-1', 'x', 'x', now(), now()) returning id)
      insert into retention.legal_hold_scopes (id, legal_hold_id, record_class, component_booking_id) select gen_random_uuid(), id, 'StayRequests', $1 from held`, [checkout.componentId]);
  const release = () => database.db.run("update retention.legal_holds set released_at_utc = now()");
  const sweep = (days: number) => sweepRetention({ ...testServices(database.db), now: () => new Date(app.services.now().getTime() + days * 24 * 60 * 60_000) });
  const sent = () => app.supplier.calls.filter(({ route }) => route === amend);
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where category = 'StayRequests' order by reason")).map(({ reason }) => reason);
  const isSent = async () => (await database.db.query<{ sent: boolean }>("select sent_at is not null as sent from booking.stay_requests order by created_at, id")).map((row) => row.sent);

  it("go out with the booking, for the room they are about", async () => {
    checkout = await app.acceptOffer(true);
    expect(await shown()).toEqual({ canAsk: true, roomCount: 1, requests: [] });
    const key = randomUUID();
    for (let i = 0; i < 2; i++) expect((await ask({ kind: "Cot" }, key)).body.requests).toHaveLength(1);
    expect((await ask({ kind: "ArrivalTime", arrivalTime: "21:00" })).status).toBe(200);
    // A new time takes the place of the old one.
    expect((await ask({ kind: "ArrivalTime", arrivalTime: "22:30" })).body.requests.map(({ arrivalTime }: any) => arrivalTime)).toEqual([null, "22:30"]);
    const { body } = await ask({ kind: "Other", note: "  High\n floor " });
    const parking = (await ask({ kind: "Parking" })).body.requests.at(-1);
    expect(parking).toMatchObject({ kind: "Parking", status: "Requested", canWithdraw: true });
    for (let i = 0; i < 2; i++) expect(await app.ok("DELETE", path(`/${parking.id}`))).toEqual(body);
    expect(app.supplier.calls.some(({ route }) => route === "POST /v3.0/rates/book")).toBe(false);

    await pay();
    expect(app.supplier.last("POST /v3.0/rates/book").body.guests).toEqual([
      { occupancyNumber: 1, firstName: "Marlowe", lastName: "Pemberton", email: "traveller@example.com", remarks: "Cot; Arrival time 22:30; High floor" }]);
    expect(await isSent()).toEqual([false, false, false]);
    answer("Cot; Arrival time 22:30; High floor");
    await sendStayRequests(app.services);
    expect([await isSent(), sent(), await cases()]).toEqual([[true, true, true], [], []]);
    expect((await app.send("DELETE", path(`/${body.requests[0].id}`))).body.code).toBe("stay_request_not_possible");
  });

  it("change only the remarks of a stay that is booked, and are read back", async () => {
    await booked();
    expect((await ask({ kind: "QuietRoom", note: "Light sleeper" })).status).toBe(200);
    app.supplier.answer(amend, async () => { answer("Quiet room (Light sleeper)"); return Response.json({ bookingId: "hotel-booking-1", status: "PENDING" }); });
    await sendStayRequests(app.services);
    expect(sent().map(({ body }) => body)).toEqual([{ guests: [{ occupancyNumber: 1, remarks: "Quiet room (Light sleeper)" }] }]);
    expect([await isSent(), await cases()]).toEqual([[true], []]);
    await sendStayRequests(app.services);
    expect(sent()).toHaveLength(1);
    // The next one keeps what was asked for before.
    await ask({ kind: "Cot" });
    app.supplier.answer(amend, async () => { answer("Quiet room (Light sleeper); Cot"); return Response.json({}); });
    await sendStayRequests(app.services);
    expect(sent().at(-1)!.body).toEqual({ guests: [{ occupancyNumber: 1, remarks: "Quiet room (Light sleeper); Cot" }] });
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain("Light sleeper");
    expect(JSON.stringify(await database.db.query("select * from booking.stay_requests"))).not.toMatch(/Light sleeper|QuietRoom/);
  });

  it("are not sent twice when only the answer was lost", async () => {
    await booked();
    await ask({ kind: "Cot" });
    app.supplier.answer(amend, async () => { answer("Cot"); return new Response("", { status: 503 }); });
    await sendStayRequests(app.services);
    expect(await isSent()).toEqual([false]);
    await sendStayRequests(app.services);
    app.advance(11);
    await sendStayRequests(app.services);
    expect([sent().length, await isSent(), await cases()]).toEqual([1, [true], []]);
  });

  it("are brought to a booking by one run at a time, so that an older one never takes away what a newer one wrote", async () => {
    await booked();
    await ask({ kind: "Cot" });
    let isFirst = true;
    app.supplier.answer(amend, async () => {
      if (isFirst) {
        isFirst = false;
        await ask({ kind: "Parking" });
        await sendStayRequests(app.services);
      }
      // What is written last is what the booking has.
      answer(sent().length === 1 ? "Cot" : "Cot; Parking");
      return Response.json({});
    });
    await sendStayRequests(app.services);
    expect([sent().length, await isSent()]).toEqual([1, [true, false]]);
    await sendStayRequests(app.services);
    expect([sent().length, await isSent(), await cases()]).toEqual([2, [true, true], []]);
  });

  it("are brought to a booking again when a run stopped in the middle", async () => {
    await booked();
    await ask({ kind: "Cot" });
    await database.db.run("insert into booking.stay_request_runs (component_booking_id, ends_at) values ($1, $2)", [checkout.componentId, new Date(app.services.now().getTime() + 60_000)]);
    answer("Cot");
    await sendStayRequests(app.services);
    expect(await isSent()).toEqual([false]);
    app.advance(2);
    await sendStayRequests(app.services);
    expect(await isSent()).toEqual([true]);
    expect(await database.db.query("select 1 from booking.stay_request_runs")).toEqual([]);
  });

  it("go to staff once when the last try was interrupted", async () => {
    await booked();
    await ask({ kind: "Cot" });
    // As a run leaves it that ends before it can say how it went.
    await database.db.run("update booking.stay_requests set attempts = 4, tried_at = $1", [app.services.now()]);
    await database.db.run("insert into booking.stay_request_runs (component_booking_id, ends_at) values ($1, $2)", [checkout.componentId, new Date(app.services.now().getTime() + 10 * 60_000)]);
    app.advance(9);
    await sendStayRequests(app.services);
    expect(await cases()).toEqual([]);
    app.advance(2);
    await sendStayRequests(app.services);
    expect([await cases(), sent(), await isSent()]).toEqual([["stay_requests_not_sent"], [], [false]]);
    await database.db.run("delete from booking.operational_cases");
    app.advance(11);
    await sendStayRequests(app.services);
    expect(await cases()).toEqual([]);
  });

  it("go to staff when the booking does not keep them, or comes back with another name", async () => {
    await booked();
    await ask({ kind: "Cot" });
    app.supplier.answer(amend, async () => { answer(null, "Somebody"); return Response.json({}); });
    for (let i = 0; i < 6; i++) { await sendStayRequests(app.services); app.advance(11); }
    expect([sent().length, await isSent(), await cases()]).toEqual([4, [false], ["stay_guest_changed", "stay_requests_not_sent"]]);
  });

  it("go to staff at once when they are refused or no longer switched on", async () => {
    await booked();
    await ask({ kind: "Cot" });
    await turn(false);
    await sendStayRequests(app.services);
    expect([sent(), await cases()]).toEqual([[], ["stay_requests_not_sent"]]);
    expect((await shown()).canAsk).toBe(false);
    expect((await ask({ kind: "Parking" })).body.code).toBe("stay_request_not_possible");
  });

  it("are answered by staff, and a charge at the hotel is no part of the price", async () => {
    await booked();
    const { body } = await ask({ kind: "ExtraBed" });
    await ask({ kind: "AccessibleRoom" });
    await ask({ kind: "Parking" });
    const total = (await app.get(checkout)).currentRevision.total;
    const admin = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
    const record = (id: string, form: Record<string, string>) => admin.request(`/staff/bookings/${checkout.id}/requests/${id}`, {
      method: "POST", headers: { origin: "http://localhost", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString(),
    });
    const ids = (await shown()).requests.map(({ id }: any) => id);
    expect((await record(ids[0], { answer: "Accepted", amount: "45.50", currency: "aud" })).status).toBe(303);
    expect((await record(ids[1], { answer: "Declined", amount: "", currency: "" })).status).toBe(303);
    expect((await record(ids[2], { answer: "AwaitingQuote", amount: "", currency: "" })).status).toBe(303);
    for (const form of [{ answer: "Requested" }, { answer: "Declined", amount: "4", currency: "AUD" }, { answer: "Accepted", amount: "x", currency: "AUD" }, { answer: "Accepted", amount: "4", currency: "" }]) {
      expect((await record(ids[0], form as Record<string, string>)).status, JSON.stringify(form)).toBe(400);
    }
    expect((await record(randomUUID(), { answer: "Declined" })).status).toBe(404);
    const now = await shown();
    expect(now.requests.map(({ status, charge }: any) => [status, charge])).toEqual([["Accepted", { amount: 45.5, currency: "AUD" }], ["Declined", null], ["AwaitingQuote", null]]);
    expect((await app.get(checkout)).currentRevision.total).toBe(total);
    expect(await (await admin.request(`/staff/bookings/${checkout.id}`)).text()).toMatch(/Extra bed[\s\S]*Awaiting quote/);
    expectSchema(described("GET", "/checkouts/{checkoutId}/components/{componentId}/requests").responses["200"]!.content!["application/json"]!.schema, [
      { ...now, requests: [...now.requests, { ...body.requests[0], arrivalTime: "22:30", note: "x" }] }], "requests");
    expect(Object.keys(schemas["AskHotelRequest"]!.properties!)).toEqual(["roomNumber", "kind", "arrivalTime", "note"]);
  });

  it("are refused when they make no sense, and belong to one customer", async () => {
    checkout = await app.acceptOffer(true);
    for (const body of [{ kind: "Other" }, { kind: "ArrivalTime" }, { kind: "Cot", arrivalTime: "10:00" }, { kind: "Cot", roomNumber: 2 }]) expect((await ask(body)).body.code, JSON.stringify(body)).toBe("stay_request_invalid");
    for (const body of [{ kind: "Helicopter" }, { kind: "ArrivalTime", arrivalTime: "25:00" }, { kind: "Cot", roomNumber: 0 }]) expect((await ask(body)).status).toBe(400);
    await ask({ kind: "Cot" });
    expect((await ask({ kind: "Cot" })).body.code).toBe("stay_request_repeated");
    expect((await app.everyone.as("somebody-else").send("GET", path())).status).toBe(404);
  });

  it("are forgotten when the stay is cancelled", async () => {
    await booked();
    await ask({ kind: "Cot" });
    app.supplier.reply(reading, { data: { ...recorded, status: "CANCELLED" } });
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
    expect(await isSent()).toEqual([]);
  });

  it("are forgotten at once when the customer cancels", async () => {
    await booked();
    await ask({ kind: "Cot" });
    app.supplier.reply(reading, { data: { ...recorded, cancellationPolicies: { cancelPolicyInfos: [], refundableTag: "RFN" } } });
    app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { bookingId: "hotel-booking-1", status: "CANCELLED" } });
    const stay = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    const { refundAmount } = await app.ok("GET", `${stay}/cancellation-quote`);
    await app.ok("POST", `${stay}/cancellation`, { acceptedRefundAmount: refundAmount });
    expect((await app.get(checkout)).components[0].status).toBe("Cancelled");
    expect(await isSent()).toEqual([]);
  });

  it("stay when the customer cancels while they are under a legal hold", async () => {
    await booked();
    await ask({ kind: "Cot" });
    await holdThem();
    await forgetStayRequests(database.db, app.services.now(), checkout.componentId);
    expect([await isSent(), (await shown()).requests]).toEqual([[false], []]);
    await sendStayRequests(app.services);
    await followReplacement(database.db, app.services.now(), { componentId: checkout.componentId, from: "hotel-booking-1", to: "hotel-booking-2" });
    expect([sent(), await database.db.query("select attempts from booking.stay_requests")]).toEqual([[], [{ attempts: 0 }]]);
    await sweep(8);
    expect(await isSent()).toEqual([false]);
    await release();
    await sweep(6);
    expect(await isSent()).toEqual([false]);
    // Counted from when they were taken back, which was before the stay.
    await sweep(8);
    expect(await isSent()).toEqual([]);
  });

  it("are not brought back by a late repeat of an earlier request", async () => {
    checkout = await app.acceptOffer(true);
    const [first, second] = [randomUUID(), randomUUID()];
    await ask({ kind: "ArrivalTime", arrivalTime: "20:00" }, first);
    await ask({ kind: "ArrivalTime", arrivalTime: "22:00" }, second);
    const times = ({ requests }: any) => requests.map(({ arrivalTime }: any) => arrivalTime);
    const again = await ask({ kind: "ArrivalTime", arrivalTime: "20:00" }, first);
    expect([again.status, times(again.body)]).toEqual([200, ["22:00"]]);
    const [{ id }] = (await shown()).requests;
    expect((await app.send("DELETE", path(`/${id}`))).status).toBe(200);
    expect(times((await ask({ kind: "ArrivalTime", arrivalTime: "22:00" }, second)).body)).toEqual([]);
    // One that was refused may be sent again.
    const third = randomUUID();
    await ask({ kind: "Cot" });
    expect((await ask({ kind: "Cot" }, third)).status).toBe(409);
    for (const request of (await shown()).requests) await app.send("DELETE", path(`/${request.id}`));
    expect((await ask({ kind: "Cot" }, third)).body.requests).toHaveLength(1);
    expect(JSON.stringify(await database.db.query("select * from booking.idempotency_records where operation like 'AskHotel%'"))).not.toMatch(/Cot|Arrival|2[02]:00"/);
  });

  it("do not reach the logs when Nuitée repeats them in a refusal", async () => {
    await booked();
    await ask({ kind: "Other", note: "Needs insulin kept cold" });
    app.supplier.answer(amend, async () => Response.json({ error: { code: 4002, message: "invalid remarks", description: "invalid remarks: Needs insulin kept cold" } }, { status: 400 }));
    await sendStayRequests(app.services);
    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    expect([await cases(), logged.includes("supplier request failed"), logged.includes("4002")]).toEqual([["stay_requests_not_sent"], true, true]);
    expect(logged).not.toMatch(/insulin/);
  });

  it("do not reach the logs when Nuitée repeats them while it refuses the booking", async () => {
    checkout = await app.acceptOffer(true);
    await ask({ kind: "Other", note: "Needs insulin kept cold" });
    const page = await app.openPayment(checkout);
    app.supplier.reply("POST /v3.0/rates/book", { error: { code: 4002, message: "invalid remarks", description: "invalid remarks: Needs insulin kept cold" } }, 400);
    await app.send("POST", `${page}/complete`);
    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    expect([logged.includes("supplier request failed"), logged.includes("insulin")]).toEqual([true, false]);
  });

  it("are kept aside when a guest changes or takes them back while they are under a legal hold", async () => {
    checkout = await app.acceptOffer(true);
    await holdThem();
    await ask({ kind: "ArrivalTime", arrivalTime: "20:00" });
    const key = randomUUID();
    await ask({ kind: "ArrivalTime", arrivalTime: "22:00" }, key);
    await ask({ kind: "Cot" });
    const all = (await shown()).requests;
    expect(all.map(({ kind, arrivalTime }: any) => [kind, arrivalTime])).toEqual([["ArrivalTime", "22:00"], ["Cot", null]]);
    for (const { id } of all) expect((await app.send("DELETE", path(`/${id}`))).status).toBeLessThan(300);
    expect([(await shown()).requests, (await isSent()).length]).toEqual([[], 3]);
    // A late repeat brings nothing back.
    await ask({ kind: "ArrivalTime", arrivalTime: "22:00" }, key);
    expect((await shown()).requests).toEqual([]);
    expect((await ask({ kind: "Cot" })).body.requests).toHaveLength(1);
  });

  describe("when Nuitée replaces the booking", () => {
    const replace = () => followReplacement(database.db, app.services.now(), { componentId: checkout.componentId, from: "hotel-booking-1", to: "hotel-booking-2" });

    it("have no answer yet, and the new hotel is asked for all of them", async () => {
      await booked();
      for (const kind of ["ExtraBed", "AccessibleRoom", "Parking"]) await ask({ kind });
      const ids = (await shown()).requests.map(({ id }: any) => id);
      expect(await answerRequest(app.services, checkout.id, ids[0], "Accepted", { amount: 45.5, currency: "AUD" }, "staff")).toBeNull();
      expect(await answerRequest(app.services, checkout.id, ids[1], "Declined", null, "staff")).toBeNull();
      expect(await isSent()).toEqual([true, true, false]);
      expect(await replace()).toBe(true);
      expect((await shown()).requests.map(({ status, charge }: any) => [status, charge])).toEqual(Array(3).fill(["Requested", null]));
      expect(await isSent()).toEqual([false, false, false]);
    });

    it("are not taken as sent when it happens while the old one is told", async () => {
      await booked();
      await ask({ kind: "Cot" });
      app.supplier.answer(amend, async () => { answer("Cot"); await replace(); return Response.json({}); });
      await sendStayRequests(app.services);
      expect(await isSent()).toEqual([false]);
    });
  });

  it("still go to the new hotel when the old booking refuses them after it was replaced", async () => {
    await booked();
    await ask({ kind: "Cot" });
    app.supplier.answer(amend, async () => {
      await followReplacement(database.db, app.services.now(), { componentId: checkout.componentId, from: "hotel-booking-1", to: "hotel-booking-2" });
      return Response.json({ error: { code: 404, message: "not found" } }, { status: 404 });
    });
    await sendStayRequests(app.services);
    expect(await database.db.query("select attempts, sent_at from booking.stay_requests")).toEqual([{ attempts: 0, sent_at: null }]);
    expect(await cases()).toEqual([]);
  });

  it("are kept for as long as the stay now lasts", async () => {
    await booked();
    await ask({ kind: "Cot" });
    app.supplier.reply(reading, { data: { ...recorded, checkout: "2027-02-20" } });
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
    expect(await database.db.query("select stay_ends_on::text as day from booking.stay_requests")).toEqual([{ day: "2027-02-20" }]);
  });

  it("can never change a name or pay for anything", () => {
    const may = (body: unknown) => () => requireCustomerFunded("LiteAPI", "x", "PUT", "bookings/b/amend", body);
    expect(may({ guests: [{ occupancyNumber: 1, remarks: "Cot" }] })).not.toThrow();
    for (const body of [undefined, {}, { guests: [] }, { holder: { firstName: "x" }, guests: [{ occupancyNumber: 1, remarks: "x" }] }, { guests: [{ occupancyNumber: 1, remarks: "x", firstName: "x" }] }, { remarks: "x" }]) expect(may(body), JSON.stringify(body)).toThrow();
  });
});
