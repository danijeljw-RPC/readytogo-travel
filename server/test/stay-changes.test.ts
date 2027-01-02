import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { useDatabase } from "./harness.ts";
import { acceptanceOf, type JourneyCheckout, paymentRequest, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";
import { described, expectSchema } from "./openapi.ts";

(["info", "warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));

describe("other dates or guests for a booked stay", () => {
  const database = useDatabase();
  let [app, old] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'StayChanges', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await turn(true);
    app = startJourney(database.db);
    old = await app.acceptOffer(true);
    await app.ok("POST", `${await app.openPayment(old)}/complete`);
    await check();
  });

  const path = (checkout = old) => `/checkouts/${checkout.id}/components/${checkout.componentId}/stay-change`;
  const rooms = (query = "checkIn=2027-02-12&checkOut=2027-02-15&adults=1&rooms=1") => app.send("GET", `${path()}/rooms?${query}`);
  const book = async (offerId: string, replacesComponentId = old.componentId) => {
    const tripId = (await app.ok("GET", `/checkouts/${old.id}`)).tripId;
    return app.send("POST", "/checkouts", { tripId, offerIds: [offerId], travellerAssignments: [{ travellerId: old.travellerId }], replacesComponentId });
  };
  /** From here on the supplier makes another booking than before. */
  const nextBooking = (change: (text: string) => string = (text) => text) => {
    const another = (name: string) => JSON.parse(change(recording(name)).replaceAll("hotel-booking-1", "hotel-booking-2"));
    app.supplier.reply("POST /v3.0/rates/book", another("hotel-booking"));
    app.supplier.reply("GET /v3.0/bookings/hotel-booking-2", another("hotel-booking"));
  };
  let holds = 1;
  /** Every hold of a room has a number and a payment of its own. */
  const answerHold = async () => {
    holds++;
    return new Response(recording("hotel-prebook").replace("prebook-1", `prebook-${holds}`).replaceAll("transaction-1", `transaction-${holds}`), { headers: { "content-type": "application/json" } });
  };
  const start = async (): Promise<JourneyCheckout> => {
    app.supplier.answer("POST /v3.0/rates/prebook", answerHold);
    const { body } = await book((await rooms()).body.offers[0].offerId);
    await app.accept(body);
    return { id: body.id, travellerId: old.travellerId, componentId: body.components[0].id };
  };
  const pay = async (checkout: JourneyCheckout) => app.send("POST", `${await app.openPayment(checkout)}/complete`, {});
  const statusOf = async (checkout: JourneyCheckout) => (await app.get(checkout)).components[0].status;
  const cancelled = () => app.supplier.calls.filter(({ route }) => route.startsWith("PUT ") || route.endsWith("/rebook") || route.includes("alternative"));

  it("show what the same hotel has, beside what there is now and what cancelling it costs", async () => {
    const hotelId = JSON.parse(recording("hotel-booking")).data.hotel.hotelId;
    const { status, body } = await rooms("checkIn=2027-02-12&checkOut=2027-02-15&adults=2&childAges=4,9&rooms=1");
    expect(status, JSON.stringify(body)).toBe(200);
    expect(app.supplier.last("POST /v3.0/hotels/rates").body).toMatchObject({
      hotelIds: [hotelId], checkin: "2027-02-12", checkout: "2027-02-15", currency: "AUD", guestNationality: "AU", occupancies: [{ adults: 2, children: [4, 9] }] });
    const quote = await app.ok("GET", `/checkouts/${old.id}/components/${old.componentId}/cancellation-quote`);
    const now = await app.get(old);
    expect(body.now).toEqual({ checkIn: "2027-02-11", checkOut: "2027-02-13", total: now.currentRevision.total, currency: "AUD", cancellation: quote });
    expect(body.offers.length).toBeGreaterThan(0);
    expect(body.occupancies).toEqual([{ adults: 2, childAges: [4, 9] }]);
    // Asking changes nothing.
    expect([await statusOf(old), cancelled()]).toEqual(["Confirmed", []]);
    const at = "/checkouts/{checkoutId}/components/{componentId}/stay-change";
    const ok = (method: "GET", address: string) => described(method, address).responses["200"]!.content!["application/json"]!.schema;
    expect(Object.keys(body).sort()).toEqual(["now", "occupancies", "offers"]);
    expect(ok("GET", `${at}/rooms`)).toBeDefined();
    const link = { checkoutId: old.id, isBooked: true };
    expectSchema(ok("GET", at), [await app.ok("GET", path()), { canChange: false, replacedBy: link, replaces: link }], "stay change");
  });

  it("book the new stay first, and leave the old one to the customer", async () => {
    const fresh = await start();
    expect(await app.ok("GET", path())).toEqual({ canChange: true, replacedBy: null, replaces: null });
    nextBooking();
    expect((await pay(fresh)).status).toBe(200);
    expect([await statusOf(fresh), await statusOf(old), cancelled()]).toEqual(["Confirmed", "Confirmed", []]);
    expect(await app.ok("GET", path())).toEqual({ canChange: false, replacedBy: { checkoutId: fresh.id, isBooked: true }, replaces: null });
    expect(await app.ok("GET", path(fresh))).toMatchObject({ replaces: { checkoutId: old.id, isBooked: true }, replacedBy: null });
    expect((await rooms()).body.code).toBe("stay_already_changed");
    const references = await database.db.query<{ r: string }>("select provider_booking_reference as r from booking.component_bookings order by 1");
    expect(references.map(({ r }) => r)).toEqual(["hotel-booking-1", "hotel-booking-2"]);
    const mails: any[] = [];
    // Confirmations may wait a little for the hotel's own number.
    app.advance(16);
    await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) select subject, 'x', subject || '@example.com', true, '' from consumer.customers on conflict do nothing`);
    await deliverCustomerMessages({ ...app.services, sendCustomerMessage: customerMessageSender(async (mail) => { mails.push(mail); return { sent: true, reference: "x" }; }, database.db, "https://app.example.test") });
    const facts = mails.filter(({ subject }) => subject === "Your booking is confirmed").map((mail) => JSON.stringify(mail.facts).includes("Still booked"));
    expect(facts.sort()).toEqual([false, true]);
  });

  it("leave the old stay alone when the new one fails, and can then be tried again", async () => {
    const fresh = await start();
    nextBooking();
    app.supplier.reply("POST /v3.0/rates/book", { error: { code: 2001, message: "no availability" } }, 400);
    expect((await pay(fresh)).status).toBe(200);
    expect([await statusOf(old), cancelled()]).toEqual(["Confirmed", []]);
    expect(await statusOf(fresh)).not.toBe("Confirmed");
    expect((await database.db.one<{ s: string }>("select status as s from booking.checkout_sessions where id = $1", [fresh.id]))).toEqual({ s: "RequiresSupport" });
    expect((await rooms()).status).toBe(200);
  });

  it("are paid for once, even when two were started before either was paid", async () => {
    const [first, second] = [await start(), await start()];
    const session = (checkout: JourneyCheckout) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));
    const page = await app.openPayment(first);
    const asked = app.supplier.count("POST /v3.0/rates/prebook");
    const waiting = await session(second);
    expect([waiting.status, waiting.body.code]).toEqual([409, "stay_change_in_progress"]);
    expect(app.supplier.count("POST /v3.0/rates/prebook")).toBe(asked);
    // Once the first is given up, the other is free to be paid.
    app.supplier.paymentStatus = "requires_payment_method";
    expect((await app.ok("POST", `${page}/cancel`)).status).toBe("unpaid");
    app.supplier.paymentStatus = "succeeded";
    const free = await session(second);
    expect(free.status, JSON.stringify(free.body)).toBe(200);
    nextBooking();
    expect((await pay(second)).status).toBe(200);
    expect([(await app.get(first)).status, (await app.page(page)).status]).toEqual(["Expired", 410]);
  });

  it("are opened for payment by one of two windows at the same moment", async () => {
    const both = [await start(), await start()];
    const answers = await Promise.all(both.map((checkout) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout))));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.body.code).toBe("stay_change_in_progress");
  });

  it("are not paid for once another has been booked", async () => {
    const [first, second] = [await start(), await start()];
    nextBooking();
    await pay(first);
    const refused = await app.send("POST", `/checkouts/${second.id}/payment-session`, paymentRequest(second));
    expect([refused.status, refused.body.code]).toEqual([409, "stay_already_changed"]);
  });

  it("wait while nobody knows whether the new one was booked", async () => {
    const offerId = (await rooms()).body.offers[0].offerId;
    const fresh = await start();
    app.supplier.fail("POST /v3.0/rates/book");
    app.supplier.reply("GET /v3.0/bookings", { data: [] });
    expect((await pay(fresh)).status).toBe(200);
    expect([await statusOf(old), cancelled()]).toEqual(["Confirmed", []]);
    expect([(await rooms()).body.code, (await book(offerId)).body.code]).toEqual(["stay_change_in_progress", "stay_change_in_progress"]);
    expect(await app.ok("GET", path())).toEqual({ canChange: false, replacedBy: { checkoutId: fresh.id, isBooked: false }, replaces: null });
  });

  it("ask again for the price that changed meanwhile", async () => {
    const { body } = await book((await rooms()).body.offers[0].offerId);
    const dearer = JSON.parse(recording("hotel-prebook"));
    expect(body.status).toBe("AwaitingAcceptance");
    dearer.data.price = dearer.data.price + 40;
    for (const room of dearer.data.roomTypes) for (const rate of room.rates) rate.retailRate.total[0].amount += 40;
    app.supplier.reply("POST /v3.0/rates/prebook", dearer);
    await app.ok("POST", `/checkouts/${body.id}/acceptance`, acceptanceOf(body));
    const changed = await app.send("POST", `/checkouts/${body.id}/payment-session`, paymentRequest({ id: body.id, travellerId: old.travellerId, componentId: body.components[0].id }));
    expect([changed.status, changed.body.code, changed.body.checkout?.currentRevision.number]).toEqual([409, "price_acceptance_required", 2]);
    expect([await statusOf(old), cancelled()]).toEqual(["Confirmed", []]);
  });

  it("are refused when they make no sense, are someone else's, or the switch is off", async () => {
    for (const query of ["", "checkIn=x&checkOut=2027-02-15&adults=1&rooms=1", "checkIn=2027-02-12&checkOut=2027-02-15&adults=1&rooms=1&childAges=a", "checkIn=2027-02-15&checkOut=2027-02-12&adults=1&rooms=1", "checkIn=2027-02-12&checkOut=2027-02-15&adults=0&rooms=1"]) expect((await rooms(query)).status, query).toBe(400);
    const other = app.everyone.as("somebody-else");
    expect((await other.send("GET", path())).status).toBe(404);
    const offerId = (await rooms()).body.offers[0].offerId;
    expect((await book(offerId, randomUUID())).body.code).toBe("stay_change_not_possible");
    app.supplier.fail("GET /v3.0/bookings/hotel-booking-1");
    expect((await rooms()).status).toBe(502);
    await turn(false);
    expect([(await app.ok("GET", path())).canChange, (await rooms()).body.code, (await book(offerId)).body.code]).toEqual([false, "stay_change_not_possible", "stay_change_not_possible"]);
  });
});
