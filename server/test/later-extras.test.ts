import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { followUpLaterExtras } from "../src/booking/later-extras.ts";
import { enqueueCheck, loadCheckout } from "../src/booking/store.ts";
import { recordExtraRefundPaid } from "../src/booking/extra-sales.ts";
import { chargedWithoutExtraRefunds, refundableLeft, refundedPayment } from "../src/booking/checkout.ts";
import { requireApprovedRead, requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});

const look = "GET /v3.0/flights/bookings/flight-booking-1";
const services = `${look}/services`;
const select = "POST /v3.0/flights/bookings/flight-booking-1/services";
const confirm = `${select}/confirm`;

describe("seats and bags after ticketing", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'LaterSeatsAndBags', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  const [{ booking: recorded }] = JSON.parse(recording("flight-booking")).data;
  const segments = recorded.journey.segments.map((segment: object) => ({ ...segment, segmentKey: "one" }));
  const service = (serviceId: string, name: string, category: string, amount: number, metadata: object = {}) =>
    ({ serviceId, name, category, passengerType: "ALL", segmentKey: "one", pricing: { display: { amount, currency: "AUD" } }, metadata });
  const bag = service("s-bag", "Checked bag 23kg", "baggage", 45, { baggage: { bagType: "checked", weightKg: 23, maxQuantity: 2 } });
  const seat = service("s-seat", "Seat 7A", "seat", 12.5, { seat: { available: true, seatNumber: "7A", seatRow: 7, seatColumn: "A", seatType: "standard", position: "window" } });
  let booking: any;
  /** What the supplier says of the booking from now on. */
  const says = (change: object) => {
    booking = { ...booking, ...change };
    app.supplier.reply(look, { data: [{ booking }] });
  };
  const offers = (listed: object[], expiresAt = "2027-02-11T00:00:00Z") =>
    app.supplier.reply(services, { data: [{ expiresAt, groups: [{ category: "seat", services: listed }], bookedServices: [] }] });
  let intents: Record<string, { status: string; amount: number }>;
  let batch: number;
  const batches: Record<string, object[]> = {};

  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.notification_outbox cascade");
    await turn(true);
    app = startJourney(database.db);
    checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout);
    await app.ok("POST", `${page}/complete`);
    booking = { ...recorded, status: "CONFIRMED", canAddServicesAfterTicketing: true, journey: { ...recorded.journey, segments } };
    const { travellers } = (await loadCheckout(database.db, checkout.id))!;
    says({ passengers: travellers.map(({ givenName, familyName }) => ({ type: "ADT", firstName: givenName.toUpperCase(), lastName: familyName })) });
    await check();
    offers([bag, seat]);
    [intents, batch] = [{}, 0];
    app.supplier.answer(select, async () => {
      const { selectedServices } = app.supplier.last(select).body as any;
      if (selectedServices.length === 0) return Response.json({ data: {} });
      const id = `pi_later${++batch}`;
      const amount = selectedServices.reduce((sum: number, { serviceId, quantity }: any) => sum + [bag, seat].find((each) => each.serviceId === serviceId)!.pricing.display.amount * quantity, 0);
      intents[id] = { status: "requires_payment_method", amount: Math.round(amount * 100) };
      batches[`batch-${batch}`] = selectedServices;
      app.supplier.answer(`GET /v1/payment_intents/${id}`, async () => Response.json({ currency: "aud", ...intents[id] }));
      return Response.json({ data: { batchId: `batch-${batch}`, pendingTotal: amount, servicesAmount: amount, currency: "AUD", paymentTypes: ["TRANSACTION_ID"], transactionId: `tr_${batch}`, secretKey: `${id}_secret_x` } });
    });
  });

  const check = async () => {
    app.advance(10);
    const { components: [component] } = (await loadCheckout(database.db, checkout.id))!;
    await enqueueCheck(database.db, component!, "Customer", "test", app.services.now());
    await checkBookings(app.services);
  };
  const path = () => `/checkouts/${checkout.id}/components/${checkout.componentId}/extras`;
  const shown = () => app.ok("GET", path());
  const choose = async (names: string[], key?: string, quantity = 1) => {
    app.advance(1);
    const { extras } = await shown();
    return app.send("PUT", path(), { returnTo: "app", extras: names.map((name) => ({ travellerId: checkout.travellerId, extraId: extras.find((each: any) => each.name === name).id, quantity })) }, key);
  };
  const pageOf = ({ body }: { body: any }) => new URL(body.paymentUrl).pathname;
  const pay = () => { intents[`pi_later${batch}`]!.status = "requires_capture"; };
  const sells = (status: string, sold = batches[`batch-${batch}`], code = 200) => app.supplier.answer(confirm, async () => {
    intents[`pi_later${batch}`]!.status = ["sold", "partially_sold"].includes(status) ? "succeeded" : status === "failed" ? "canceled" : "requires_capture";
    return Response.json({ data: { sale: { batchId: `batch-${batch}`, status, soldServices: sold } } }, { status: code });
  });
  const refuses = (status: number, code: number) => app.supplier.reply(confirm, { error: { code, description: "no" } }, status);
  const bought = async () => (await app.get(checkout)).components[0].extras.map(({ name, status, amount, refund }: any) => [name, status, amount, refund && refund.amount]).sort((a: any, b: any) => (a.join() < b.join() ? -1 : 1));
  const rows = async () => (await database.db.query<{ status: string }>("select status from booking.later_extras order by created_at, id")).map(({ status }) => status);
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where category = 'Extras' order by created_at, id")).map(({ reason }) => reason);
  const followUp = (minutes: number) => { app.advance(minutes); return followUpLaterExtras(app.services); };

  it("are paid for by themselves, sold once, and part of the booking then", async () => {
    const empty = await shown();
    expect(empty.extras.map(({ name, amount }: any) => [name, amount])).toEqual([["Checked bag 23kg", 45], ["Seat 7A", 12.5]]);
    const key = randomUUID();
    const answer = await choose(["Checked bag 23kg", "Seat 7A"], key);
    expect(answer.status).toBe(200);
    expectSchema(described("PUT", "/checkouts/{checkoutId}/components/{componentId}/extras").responses["200"]!.content!["application/json"]!.schema, [answer.body, { paymentUrl: null }], "payment");
    expect((await app.send("PUT", path(), { returnTo: "app", extras: [] }, key)).body).toEqual(answer.body);
    expect(app.supplier.count(select)).toBe(1);
    expect(app.supplier.last(select).body).toEqual({ selectedServices: [{ passengerIndex: 0, serviceId: "s-bag", quantity: 1 }, { passengerIndex: 0, serviceId: "s-seat", quantity: 1 }] });
    const waiting = await shown();
    expect(waiting.pending).toMatchObject({ status: "AwaitingPayment", total: 57.5, currency: "AUD", paymentUrl: answer.body.paymentUrl });
    const html = (await app.page(pageOf(answer))).body;
    for (const text of ["57.50", "7A", "Checked bag 23kg", "pi_later1_secret_x"]) expect(html).toContain(text);

    // Nobody has paid yet, so nothing is sold.
    expect((await app.ok("POST", `${pageOf(answer)}/complete`)).status).toBe("unpaid");
    expect(app.supplier.count(confirm)).toBe(0);
    pay();
    sells("sold");
    for (let i = 0; i < 2; i++) expect(await app.ok("POST", `${pageOf(answer)}/complete`)).toMatchObject({ status: "confirmed", location: expect.stringContaining(checkout.id) });
    expect(app.supplier.count(confirm)).toBe(1);
    expect(app.supplier.last(confirm).body).toEqual({ batchId: "batch-1" });
    expect(await bought()).toEqual([["Checked bag 23kg", "Confirmed", 45, null], ["Seat 7A", "Confirmed", 12.5, null]]);

    const after = await shown();
    expect([after.pending, after.taken.map(({ category }: any) => category)]).toEqual([null, ["seat", "bag"]]);
    expect((await choose(["Seat 7A"])).body.code).toBe("flight_services_taken");
    expectSchema(described("GET", "/checkouts/{checkoutId}/components/{componentId}/extras").responses["200"]!.content!["application/json"]!.schema, [empty, { ...waiting, extras: waiting.extras.map((extra: any) => ({ ...extra, amount: null, seat: extra.seat && { ...extra.seat, position: null }, bag: extra.bag && { ...extra.bag, weightKg: null, most: extra.bag.most === null ? 2 : null } })) }, after, { ...waiting, pending: { ...waiting.pending, paymentUrl: null, extras: waiting.pending.extras.map((extra: object) => ({ ...extra, name: "Bag", seat: null, origin: null, destination: null })) } }], "later extras");
    await followUp(1);
    expect([await cases(), (await database.db.query("select 1 from booking.later_extras where protected_details is not null or due_at is not null")).length]).toEqual([[], 0]);
    // The payment of the flight is as it was.
    expect((await app.get(checkout)).payments).toHaveLength(1);
  });

  it("are replaced or taken off before they are paid for, and an old page cannot pay then", async () => {
    const old = await choose(["Seat 7A"]);
    const next = await choose(["Checked bag 23kg"], undefined, 2);
    expect(await rows()).toEqual(["Cancelled", "AwaitingPayment"]);
    expect((await shown()).pending.total).toBe(90);
    expect(await app.ok("GET", `${pageOf(old)}/standing`)).toEqual({ isCurrent: false });
    expect((await app.ok("POST", `${pageOf(old)}/complete`)).status).toBe("cancelled");
    expect((await app.send("PUT", path(), { returnTo: "app", extras: [] })).body).toEqual({ paymentUrl: null });
    expect(app.supplier.last(select).body).toEqual({ selectedServices: [] });
    expect([await rows(), (await shown()).pending]).toEqual([["Cancelled", "Cancelled"], null]);
    expect((await app.ok("POST", `${pageOf(next)}/complete`)).status).toBe("cancelled");
    expect(app.supplier.count(confirm)).toBe(0);
  });

  it("cannot be changed once they are paid for", async () => {
    const answer = await choose(["Seat 7A"]);
    pay();
    expect((await choose(["Checked bag 23kg"])).body.code).toBe("payment_already_started");
    sells("sold");
    expect((await app.ok("POST", `${pageOf(answer)}/cancel`)).status).toBe("confirmed");
  });

  it("are not offered for a booking that does not allow it", async () => {
    for (const change of [{ canAddServicesAfterTicketing: false }, { canAddServicesAfterTicketing: undefined }, { canAddServicesAfterTicketing: true, status: "PENDING_CONFIRMATION" }, { status: "CONFIRMED", passengers: [{ type: "ADT", firstName: "Somebody", lastName: "Else" }] }]) {
      says(change);
      expect((await shown()).travellers).toEqual([]);
    }
    says({ passengers: [{ type: "ADT", firstName: "A", lastName: "B" }] });
    offers([bag], "2026-01-01T00:00:00Z");
    expect((await shown()).isOpen).toBe(false);
    await turn(false);
    const before = app.supplier.calls.length;
    expect((await shown()).isOpen).toBe(false);
    expect((await app.send("PUT", path(), { returnTo: "app", extras: [{ travellerId: checkout.travellerId, extraId: "x", quantity: 1 }] })).body.code).toBe("flight_services_closed");
    expect(app.supplier.calls.length).toBe(before);
    expect((await app.everyone.as("somebody-else").send("GET", path())).status).toBe(404);
  });

  it("are never paid for by us", async () => {
    app.supplier.reply(select, { data: { batchId: "b", pendingTotal: 45, currency: "AUD", paymentTypes: ["CREDIT"] } });
    expect((await choose(["Checked bag 23kg"])).status).toBe(409);
    app.supplier.reply(select, { data: { batchId: "b", pendingTotal: 50, currency: "AUD", paymentTypes: ["TRANSACTION_ID"], transactionId: "t", secretKey: "pi_1_secret_x" } });
    expect((await choose(["Checked bag 23kg"])).body.code).toBe("flight_services_unavailable");
    expect(await rows()).toEqual([]);
    const sends = (at: string, body: unknown) => () => requireCustomerFunded("LiteAPI", "test", "POST", `flights/bookings/b1/${at}`, body);
    expect(sends("services", { selectedServices: [], payment: { method: "CREDIT" } })).toThrow();
    expect(sends("services/confirm", { batchId: "b", method: "CREDIT" })).toThrow();
    expect(() => requireApprovedRead("LiteAPI", "test", "flights/bookings/b1/services?other=1")).toThrow();
  });

  it("show a part that was not sold, without a refund, because nothing was taken for it", async () => {
    const answer = await choose(["Checked bag 23kg", "Seat 7A"]);
    pay();
    sells("partially_sold", [{ serviceId: "s-bag", passengerIndex: 0 }]);
    await app.ok("POST", `${pageOf(answer)}/complete`);
    expect(await bought()).toEqual([["Checked bag 23kg", "Confirmed", 45, null], ["Seat 7A", "Failed", 12.5, null]]);
    const [{ payload }] = await database.db.query<{ payload: any }>("select payload_json::json as payload from booking.notification_outbox where template = 'extras-failed-v1'") as [{ payload: any }];
    expect(payload).toMatchObject({ isCharged: false, extras: [{ name: "7A", refund: 0 }] });
    // It can be bought again, and the one that failed stays as it is.
    says({ bookedServices: [{ ...bag, passengerIndex: 0, quantity: 1, status: "confirmed" }] });
    const again = await choose(["Seat 7A"]);
    pay();
    sells("sold");
    await app.ok("POST", `${pageOf(again)}/complete`);
    says({ bookedServices: [bag, seat].map((each) => ({ ...each, passengerIndex: 0, quantity: 1, status: "confirmed" })) });
    await check();
    expect((await bought()).map(([name, status]: any) => [name, status])).toEqual([["Checked bag 23kg", "Confirmed"], ["Seat 7A", "Confirmed"], ["Seat 7A", "Failed"]]);
  });

  it("stay one at a time until the supplier has let go of the ones that were taken off", async () => {
    await choose(["Seat 7A"]);
    let meanwhile: any;
    const usual = select;
    app.supplier.answer(usual, async () => {
      meanwhile = await choose(["Checked bag 23kg"]);
      return Response.json({ data: {} });
    });
    await app.ok("PUT", path(), { returnTo: "app", extras: [] });
    expect([meanwhile.status, meanwhile.body.code, app.supplier.count(select)]).toEqual([409, "flight_services_changing", 2]);
    expect(await rows()).toEqual(["Cancelled"]);
  });

  it("stay closed to others until the supplier answers that it has let go of them", async () => {
    await choose(["Seat 7A"]);
    const clears = () => app.supplier.calls.filter(({ route, body }) => route === select && (body as any).selectedServices.length === 0).length;
    app.supplier.fail(select);
    await app.ok("PUT", path(), { returnTo: "app", extras: [] });
    expect([await rows(), (await choose(["Checked bag 23kg"])).body.code]).toEqual([["Clearing"], "flight_services_changing"]);
    await followUp(6);
    expect([await rows(), clears()]).toEqual([["Clearing"], 2]);
    app.supplier.reply(select, { data: {} });
    await followUp(6);
    expect([await rows(), clears()]).toEqual([["Cancelled"], 3]);
  });

  it("are not closed to others for ever when the supplier never answers, nor when it has nothing to let go", async () => {
    await choose(["Seat 7A"]);
    app.supplier.fail(select);
    await app.ok("PUT", path(), { returnTo: "app", extras: [] });
    for (let i = 0; i < 10; i++) await followUp(6);
    expect(await rows()).toEqual(["Cancelled"]);
    await database.db.run("update booking.later_extras set status = 'Clearing', expires_at = $1, due_at = $2", [new Date(app.services.now().getTime() + 30 * 60_000), app.services.now()]);
    app.supplier.reply(select, { error: { code: 44100, description: "nothing selected" } }, 409);
    await followUp(1);
    expect(await rows()).toEqual(["Cancelled"]);
  });

  it("are not taken off by a late repeat of an earlier request", async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const remove = (key: string) => app.send("PUT", path(), { returnTo: "app", extras: [] }, key);
    // There was nothing to take off yet, and that stays the answer.
    expect((await remove(first)).body).toEqual({ paymentUrl: null });
    await choose(["Seat 7A"]);
    expect((await remove(first)).body).toEqual({ paymentUrl: null });
    expect(await rows()).toEqual(["AwaitingPayment"]);
    await remove(second);
    await choose(["Checked bag 23kg"]);
    expect((await remove(second)).body).toEqual({ paymentUrl: null });
    expect(await rows()).toEqual(["Cancelled", "AwaitingPayment"]);
  });

  it("are closed to others while the supplier lets go of something that nobody asked for", async () => {
    const usual = async () => Response.json({ data: { batchId: "other", pendingTotal: 999, servicesAmount: 999, currency: "AUD", paymentTypes: ["TRANSACTION_ID"], transactionId: "tr_x", secretKey: "pi_x_secret_x" } });
    app.supplier.answer(select, async () => ((app.supplier.last(select).body as any).selectedServices.length > 0 ? usual() : new Response("", { status: 503 })));
    const key = randomUUID();
    expect((await choose(["Seat 7A"], key)).body.code).toBe("flight_services_unavailable");
    expect([await rows(), (await choose(["Checked bag 23kg"])).body.code]).toEqual([["Clearing"], "flight_services_changing"]);
    app.supplier.answer(select, async () => Response.json({ data: {} }));
    await followUp(6);
    expect([await rows(), await cases()]).toEqual([[], []]);
  });

  it("are let go of when the supplier did not answer whether it took them", async () => {
    app.supplier.answer(select, async () => ((app.supplier.last(select).body as any).selectedServices.length > 0 ? new Response("", { status: 503 }) : Response.json({ data: {} })));
    expect((await choose(["Seat 7A"])).body.code).toBe("supplier_unavailable");
    expect([await rows(), app.supplier.last(select).body]).toEqual([[], { selectedServices: [] }]);
    app.supplier.fail(select);
    await choose(["Seat 7A"]);
    expect([await rows(), (await choose(["Checked bag 23kg"])).body.code]).toEqual([["Clearing"], "flight_services_changing"]);
  });

  it("are taken up one by one, so that a slow run never lets go of what was chosen since", async () => {
    await choose(["Seat 7A"]);
    await database.db.run("update booking.later_extras set status = 'Clearing', due_at = $1", [app.services.now()]);
    // Another booking's, which the slow run takes up first.
    await app.ok("POST", `${await app.openPayment(await app.acceptOffer(true))}/complete`);
    await database.db.run(
      `insert into booking.later_extras select (jsonb_populate_record(l, jsonb_build_object('id', gen_random_uuid(), 'component_booking_id', c.id, 'checkout_session_id', c.checkout_session_id,
         'request_key', 'other', 'payment_reference', 'other', 'browser_token_hash', 'other', 'due_at', l.due_at - interval '1 minute'))).*
       from booking.later_extras l, booking.component_bookings c where c.id <> l.component_booking_id limit 1`);
    const claimed: number[] = [];
    for (const route of [select, select.replace("flight-booking-1", "hotel-booking-1")]) app.supplier.answer(route, async () => {
      claimed.push(Number((await database.db.one<{ n: string }>("select count(*) as n from booking.later_extras where status = 'Clearing' and due_at > $1", [app.services.now()]))!.n));
      return Response.json({ data: {} });
    });
    await followUp(1);
    expect(claimed).toEqual([1, 1]);
    expect(await rows()).toEqual(["Cancelled", "Cancelled"]);
  });

  it("are let go of by the job when a run that took them off ended in the middle", async () => {
    const answer = await choose(["Seat 7A"]);
    await database.db.run("update booking.later_extras set status = 'Clearing', due_at = $1", [app.services.now()]);
    expect((await choose(["Checked bag 23kg"])).body.code).toBe("flight_services_changing");
    expect([(await shown()).pending, (await app.ok("POST", `${pageOf(answer)}/complete`)).status]).toEqual([null, "cancelled"]);
    await followUp(1);
    expect([await rows(), app.supplier.last(select).body]).toEqual([["Cancelled"], { selectedServices: [] }]);
    expect((await choose(["Checked bag 23kg"])).status).toBe(200);
  });

  describe("once part of them is sold", () => {
    const taken = async (received: number | undefined, status = "partially_sold") => {
      const answer = await choose(["Checked bag 23kg", "Seat 7A"]);
      pay();
      sells(status, status === "sold" ? undefined : [{ serviceId: "s-bag", passengerIndex: 0 }]);
      await app.ok("POST", `${pageOf(answer)}/complete`);
      Object.assign(intents["pi_later1"]!, { status: "succeeded", amount_received: received });
      await database.db.run("delete from booking.operational_cases");
      await followUp(1);
      return [await cases(), (await database.db.query("select 1 from booking.later_extras where due_at is not null")).length];
    };
    it("are right when just that was taken", async () => expect(await taken(4500)).toEqual([[], 0]));
    it("go to staff when all of it was taken", async () => expect(await taken(5750)).toEqual([["later_extras_amount_differs"], 0]));
    it("go to staff when nobody says how much was taken", async () => expect(await taken(undefined)).toEqual([["later_extras_amount_not_stated"], 0]));
    it("need no such answer when all of them were sold", async () => expect(await taken(undefined, "sold")).toEqual([[], 0]));
    it("go to staff when too little was taken for all of them", async () => expect(await taken(4500, "sold")).toEqual([["later_extras_amount_differs"], 0]));
  });

  it.each([[409, 44115], [409, 44108], [502, 54105]])("end without a sale when the airline refuses them (%i, %i)", async (status, code) => {
    const answer = await choose(["Seat 7A"]);
    pay();
    refuses(status, code);
    expect((await app.ok("POST", `${pageOf(answer)}/complete`)).status).toBe("failed");
    expect((await app.page(pageOf(answer))).body).toContain("You were not charged for them.");
    intents["pi_later1"]!.status = "canceled";
    await followUp(1);
    expect([await bought(), await cases()]).toEqual([[["Seat 7A", "Failed", 12.5, null]], []]);
  });

  it("stay open while nobody knows, and are never sold or paid for twice", async () => {
    const answer = await choose(["Seat 7A"]);
    pay();
    app.supplier.fail(confirm);
    expect((await app.ok("POST", `${pageOf(answer)}/complete`)).status).toBe("pending");
    expect(await shown()).toMatchObject({ isOpen: false, pending: { status: "Confirming", paymentUrl: null } });
    expect((await app.send("PUT", path(), { returnTo: "app", extras: [] })).body.code).toBe("payment_already_started");
    const sale = (status: string) => says({ ticketedServices: [{ batchId: "batch-1", status, soldServices: [{ serviceId: "s-seat", passengerIndex: 0 }] }] });
    // Asked again only while the supplier says that it never began.
    sale("requested");
    await followUp(5);
    expect(app.supplier.count(confirm)).toBe(1);
    for (let hours = 0; hours < 30; hours++) await followUp(60);
    expect(await cases()).toEqual(["later_extras_not_confirmed"]);
    sale("sold");
    intents["pi_later1"]!.status = "succeeded";
    await followUp(6 * 60);
    await followUp(1);
    expect([await rows(), await bought()]).toEqual([["Sold"], [["Seat 7A", "Confirmed", 12.5, null]]]);
  });

  it("are sold by the job for a customer who paid and closed the page", async () => {
    await choose(["Seat 7A"]);
    pay();
    refuses(402, 44114);
    await followUp(5);
    expect(await rows()).toEqual(["Confirming"]);
    says({ ticketedServices: [{ batchId: "batch-1", status: "pending" }] });
    sells("sold");
    await followUp(5);
    expect([await rows(), app.supplier.count(confirm)]).toEqual([["Sold"], 2]);
  });

  it("are given up when nobody pays, and staff hear of money that was not let go", async () => {
    const answer = await choose(["Seat 7A"]);
    for (let i = 0; i < 12; i++) await followUp(5);
    expect(await rows()).toEqual(["Cancelled"]);
    expect((await app.ok("POST", `${pageOf(answer)}/complete`)).status).toBe("cancelled");
    pay();
    for (let i = 0; i < 20; i++) await followUp(15);
    expect(await cases()).toEqual(["later_extras_payment_not_released"]);
  });

  it.each(["has another amount", "cannot be read"])("do not keep others out for ever when their payment %s, and staff hear of it", async (what) => {
    await choose(["Seat 7A"]);
    if (what === "cannot be read") app.supplier.answer("GET /v1/payment_intents/pi_later1", async () => new Response("", { status: 503 }));
    else Object.assign(intents["pi_later1"]!, { status: "requires_capture", amount: 999 });
    for (let i = 0; i < 12; i++) await followUp(10);
    expect([await rows(), await cases()]).toEqual([["AwaitingPayment"], []]);
    for (let i = 0; i < 12; i++) await followUp(10);
    expect([await rows(), app.supplier.count(confirm)]).toEqual([["Cancelled"], 0]);
    for (let i = 0; i < 20; i++) await followUp(20);
    expect(await cases()).toEqual(["later_extras_payment_not_released"]);
    expect((await choose(["Checked bag 23kg"])).status).toBe(200);
  });

  it("have a refund of their own when the booking is cancelled", async () => {
    const answer = await choose(["Checked bag 23kg"]);
    pay();
    sells("sold");
    await app.ok("POST", `${pageOf(answer)}/complete`);
    says({ status: "CANCELLED" });
    await check();
    expect([await bought(), await cases()]).toEqual([[["Checked bag 23kg", "Confirmed", 45, null]], ["later_extras_on_cancelled_booking"]]);
    const saved = (await loadCheckout(database.db, checkout.id))!;
    const [sale] = saved.extraSales;
    const [charged, left] = [chargedWithoutExtraRefunds(saved, checkout.componentId), refundableLeft(saved, checkout.componentId)];
    expect(recordExtraRefundPaid(saved, sale!.id, 45.01, "staff", app.services.now())).toBe("refund_amount_invalid");
    expect(recordExtraRefundPaid(saved, sale!.id, 45, "staff", app.services.now())).toBeNull();
    // It comes from another payment, so the flight's own is untouched.
    expect([chargedWithoutExtraRefunds(saved, checkout.componentId), refundableLeft(saved, checkout.componentId), refundedPayment(saved, saved.payments.at(-1)!).refundedAmount]).toEqual([charged, left, 0]);
  });
});
