import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findLostOrders } from "../src/booking/lost-orders.ts";
import { completePayment } from "../src/booking/service.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import type { Db } from "../src/lib/db.ts";
import { useDatabase } from "./harness.ts";
import { acceptanceOf, paymentRequest, startJourney } from "./journey.ts";
import { duffelOffer, duffelOrder, recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const bookHotel = "POST /v3.0/rates/book";
const bookFlight = "POST /v3.0/flights/bookings/";

/** The recorded replies reuse supplier references, which the database rightly allows only once. */
const forgetBookings = (db: Db) =>
  db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade");

describe("paying and booking", () => {
  const database = useDatabase();
  beforeEach(() => forgetBookings(database.db));
  const start = (options?: Parameters<typeof startJourney>[1]) => startJourney(database.db, options);
  const prebookOf = (checkoutId: string) => database.db.one<{ protected_details: string | null }>(
    "select protected_details from booking.supplier_prebooks where checkout_id = $1", [checkoutId]);

  it("pays for a hotel, books it once and cancels at the quoted refund", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    const html = await app.page(page);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(html.body).toContain("AUD 734.81");
    expect(html.body).not.toMatch(/Pemberton|traveller@example\.com/);

    const completed = await app.ok("POST", `${page}/complete`);
    expect(completed).toEqual({ status: "confirmed", location: `https://app.example.test/return?checkoutId=${checkout.id}&status=confirmed` });
    expect(await app.get(checkout)).toMatchObject({ status: "Completed", payments: [{ status: "Captured", amount: 734.81 }] });
    expect(app.supplier.last(bookHotel).body).toMatchObject({
      payment: { transactionId: "transaction-1" }, holder: { phone: "+61491570156" },
      guests: [{ occupancyNumber: 1, firstName: "Marlowe", lastName: "Pemberton" }],
    });

    // Coming back to the page must not book twice, and the stored personal details are gone.
    await app.ok("POST", `${page}/complete`);
    expect(app.supplier.count(bookHotel)).toBe(1);
    expect((await prebookOf(checkout.id))!.protected_details).toBeNull();
    expect((await app.page(page)).body).toContain("Your trip is booked");

    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    expect(await app.ok("GET", `${path}/hotel`)).toEqual({
      name: "Novotel Melbourne South Wharf", address: "7 Convention Centre Place, South Wharf 3006, Australia", phone: "+61 3 9000 0000", email: "stay@example.com",
      checkInFrom: "14:00", checkInUntil: "23:30", checkOutBy: "10:00", overview: ["Central Location", "By the river.", "Rooms with views."],
      notes: ["A credit card security deposit of AUD 1 is required upon check-in.", "Parking is AUD 45per night & limited.", "Please bring photo ID."], facilities: ["Free WiFi", "Parking"],
    });
    // The booking still says how to reach the hotel when its own page cannot be read.
    app.supplier.fail("GET /v3.0/data/hotel");
    expect(await app.ok("GET", `${path}/hotel`)).toMatchObject({ phone: "+61 3 9000 0000", email: null, checkInUntil: null, checkOutBy: "10:00", overview: [], facilities: [] });
    expect(await app.ok("GET", `${path}/cancellation-quote`)).toMatchObject({ canCancel: true, refundAmount: 0, cancellationFee: 734.81 });
    const wrong = await app.send("POST", `${path}/cancellation`, { acceptedRefundAmount: 734.81 });
    expect([wrong.status, wrong.body.code]).toEqual([409, "cancellation_quote_changed"]);
    expect(app.supplier.count("PUT /v3.0/bookings/hotel-booking-1")).toBe(0);

    app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", {
      data: { bookingId: "hotel-booking-1", status: "CANCELLED_WITH_CHARGES", cancellation_fee: 734.81, refund_amount: 0, currency: "AUD" },
    });
    const cancelled = await app.ok("POST", `${path}/cancellation`, { acceptedRefundAmount: 0 });
    expect(cancelled).toMatchObject({ status: "Cancelled", components: [{ status: "Cancelled" }] });
    expect(await app.ok("GET", `${path}/cancellation-quote`)).toMatchObject({ canCancel: false, reasonCode: "booking_not_cancellable" });
  });

  it("lists a trip's own bookings, newest first, and hands out the payment page again while it is open", async () => {
    const app = start();
    const input = await app.prepare(true);
    const first = await app.ok("POST", "/checkouts", app.createBody(input));
    app.advance(1);
    const second = await app.ok("POST", "/checkouts", app.createBody({ ...input, offerId: (await app.search(true)).offers[0].offerId }));
    const pay = async (checkout: any) => {
      await app.accept(checkout);
      return app.openPayment({ id: checkout.id, travellerId: input.travellerId, componentId: "" });
    };
    // Looking at a price is not a booking, however often it is done.
    expect(await app.ok("GET", `/checkouts?tripId=${input.tripId}`)).toEqual([]);
    await pay(first);
    const page = await pay(second);
    const listed = await app.ok("GET", `/checkouts?tripId=${input.tripId}`);
    expect(listed.map((item: any) => item.id)).toEqual([second.id, first.id]);
    expect(listed[0]).toEqual(await app.ok("GET", `/checkouts/${second.id}`));
    expect(await app.ok("GET", `/checkouts?tripId=${second.id}`)).toEqual([]);
    expect((await app.send("GET", "/checkouts")).status).toBe(400);

    const stranger = app.everyone.as("stranger");
    await stranger.send("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    expect((await stranger.send("GET", `/checkouts?tripId=${input.tripId}`)).body).toEqual([]);

    const again = await app.ok("POST", `/checkouts/${second.id}/payment-session`, {});
    expect(new URL(again.paymentSession.paymentUrl).pathname).toBe(page);
  });

  it("speaks the customer's language, and still accepts the same conditions", async () => {
    const app = start();
    const input = await app.prepare(true);
    await app.ok("PUT", "/me", { preferredLocale: "ar", adultConfirmed: true });
    const checkout = await app.ok("POST", "/checkouts", app.createBody(input));
    expect(checkout.currentRevision.components[0].productDetail).toContain("11 فبراير 2027");
    await app.accept(checkout);
    const page = await app.openPayment({ id: checkout.id, travellerId: input.travellerId, componentId: "" });
    const html = (await app.page(page)).body;
    expect(html).toContain('<html lang="ar" dir="rtl">');
    expect(html).toContain("تفاصيل الدفع");
    expect(html).not.toMatch(/Payment details|Total to pay|Non-refundable/);
    expect((await app.page(`${page}/return`)).body).toContain("جارٍ تأكيد حجزك");
  });

  it("lists what was chosen line by line, on the checkout and the payment page", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const [chosen] = (await app.get(checkout)).currentRevision.components;
    expect(chosen.title).toBe("Novotel Melbourne South Wharf");
    expect(chosen.lines).toEqual(([
      { kind: "room", label: "Room", values: ["Superior Room with 1 King Bed"] }, { kind: "time", label: "Check-in", values: ["11 Feb 2027"] }, { kind: "time", label: "Check-out", values: ["13 Feb 2027"] },
      { kind: "terms", label: "Meals", values: ["Room Only"] }, { kind: "terms", label: "Cancellation", values: ["Non-refundable"] },
      { kind: "terms", label: "Included taxes and fees", values: ["19, VAT National taxes on accommodation: AUD 65.49"] },
    ]).map((line) => ({ ...line, isLong: false })));
    const html = (await app.page(await app.openPayment(checkout))).body;
    expect(html).toContain("<dt>Check-in</dt><dd><bdi>11 Feb 2027</bdi></dd>");

    await app.ok("PUT", "/me", { preferredLocale: "de", adultConfirmed: true });
    const input = await app.prepare(false);
    await app.ok("PUT", "/me", { preferredLocale: "de", adultConfirmed: true });
    const [flight] = (await app.ok("POST", "/checkouts", app.createBody(input))).currentRevision.components;
    expect(flight.title).toMatch(/SYD – AVV$/);
    expect(flight.lines.map(({ label }: any) => label)).toEqual(["Flug", "Tarif", "Gepäck", "Bedingungen"]);
    expect(flight.lines[0].values[0]).toBe("SYD – AVV");
  });

  it("gives every flight, its times and its fare as separate fields, and lays them out on the payment page", async () => {
    const app = start();
    const reply = JSON.parse(recording("flight-rates"));
    const [first] = reply.data[0].journeys[0].segments;
    reply.data[0].journeys[0].segments = [
      { ...first, originName: "Sydney Airport", destinationCode: "SIN", destinationName: "Changi Airport", departureTime: "2027-02-11T21:45:00", arrivalTime: "2027-02-12T03:15:00" },
      { ...first, originCode: "SIN", originName: "Changi Airport", destinationName: "Avalon Airport", departureTime: "2027-02-12T05:50:00", arrivalTime: "2027-02-12T16:20:00" },
    ];
    app.supplier.reply("POST /v3.0/flights/rates", reply);
    app.supplier.reply("GET /v3.0/data/flights/airports/iatas/SIN", { data: [{ iata: "SIN", name: "Changi", tz: "Asia/Singapore" }] });
    const checkout = await app.acceptOffer(false);
    const [chosen] = (await app.get(checkout)).currentRevision.components;
    expect(chosen.flight).toMatchObject({
      carrierName: "Jetstar Airways", carrierCode: "JQ",
      ways: [[{ origin: "SYD", originName: "Sydney Airport", destination: "SIN", destinationName: "Changi Airport", flightNumber: "613" }, { origin: "SIN", destination: "AVV" }]],
      fare: { name: "Starter", bags: [{ kind: "cabin", pieces: 1, weightKg: null }], refund: { allowed: false }, change: { allowed: true, fee: { amount: 102.14, currency: "AUD" } } },
    });
    const html = (await app.page(await app.openPayment(checkout, { gender: "F" }))).body;
    for (const part of ["<h2>Flight</h2>", "Total travel time 18h 35m", "8h 30m", "Changi Airport (SIN)", "2h 35m layover", "7h 30m", "1 x cabin bag", "Non-refundable", "Changes allowed, fee up to AUD 102.14"]) {
      expect(html, part).toContain(part);
    }
    expect(html.match(/<small>12 Feb 2027<\/small>/g)).toHaveLength(1);
    // Hotels, and flights from before their details were kept, have none.
    expect((await app.get(await app.acceptOffer(true))).currentRevision.components[0].flight).toBeNull();
    await database.db.run("update booking.checkout_revision_components set facts = null");
    expect((await app.get(checkout)).currentRevision.components[0].flight).toBeNull();
  });

  it("still describes a booking made before its details were kept", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const { title, lines } = (await app.get(checkout)).currentRevision.components[0];
    await database.db.run("update booking.checkout_revision_components set facts = null");
    const [chosen] = (await app.get(checkout)).currentRevision.components;
    // The charges were not part of the sentence.
    expect(chosen).toMatchObject({ title, lines: lines.filter(({ label }: any) => label !== "Included taxes and fees") });
    expect(lines.length).toBeGreaterThan(4);
    expect(chosen.productDetail).toContain("Novotel");
  });

  it("lets a customer back out of paying, unless they have already paid", async () => {
    const app = start({ payments: { cancelTargets: { app: "rtgt://trips/{tripId}" } } });
    app.supplier.paymentStatus = "requires_payment_method";
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout, { returnTo: "app" });
    expect((await app.page(page)).body).toContain("Cancel and go back");
    const { tripId } = await app.get(checkout);
    expect(await app.ok("POST", `${page}/cancel`)).toEqual({ status: "unpaid", location: `rtgt://trips/${tripId}` });
    expect((await app.get(checkout)).status).toBe("Expired");
    expect((await app.page(page)).status).toBe(410);
    expect((await app.ok("POST", `${page}/cancel`)).location).toBe(`rtgt://trips/${tripId}`);
    // Paying in another window that was already open still gets what was paid for.
    app.supplier.paymentStatus = "succeeded";
    app.advance(4);
    await sweepCheckouts(app.services);
    expect(await app.get(checkout)).toMatchObject({ status: "Completed", payments: [{ status: "Captured" }] });

    forgetBookings(database.db);
    const paid = await app.acceptOffer(true);
    const paidPage = await app.openPayment(paid, { returnTo: "app" });
    expect(await app.ok("POST", `${paidPage}/cancel`)).toEqual({ status: "confirmed", location: `rtgt://trips/${paid.id}?status=confirmed` });
  });

  it("clears an unpaid booking once its price has expired", async () => {
    const app = start();
    app.supplier.paymentStatus = "requires_payment_method";
    const checkout = await app.acceptOffer(true);
    await app.openPayment(checkout);
    app.advance(40);
    await sweepCheckouts(app.services);
    expect((await app.get(checkout)).status).toBe("PaymentPending");
    app.supplier.fail("GET /v1/payment_intents/pi_test1");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    app.advance(10);
    await sweepCheckouts(app.services);
    errors.mockRestore();
    // Not knowing is not the same as unpaid.
    expect((await app.get(checkout)).status).toBe("PaymentPending");
    app.supplier.reply("GET /v1/payment_intents/pi_test1", { status: "requires_payment_method", currency: "aud", amount: 73481 });
    await sweepCheckouts(app.services);
    expect((await app.get(checkout)).status).toBe("Expired");
  });

  it("words the deadline the same way at search and at the final check, so the offer has not changed", async () => {
    const app = start();
    const policies = { refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: "2027-02-09 13:00:00", amount: 734.81 }] };
    const [rates, prebook] = [JSON.parse(recording("hotel-rates")), JSON.parse(recording("hotel-prebook"))];
    Object.assign(rates.hotels[0], { latitude: -37.8245, longitude: 144.9529 });
    rates.data[0].roomTypes[0].rates[0].cancellationPolicies = policies;
    prebook.data.roomTypes[0].rates[0].cancellationPolicies = policies;
    app.supplier.reply("POST /v3.0/hotels/rates", rates);
    app.supplier.reply("POST /v3.0/rates/prebook", prebook);
    const checkout = await app.acceptOffer(true);
    expect((await app.get(checkout)).currentRevision.components[0].productDetail).toContain("10 Feb 2027 00:00 local time at the hotel");
    expect(await app.openPayment(checkout)).toMatch(/^\//);
  });

  it("refunds what the hotel's policy allows today", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    const booking = JSON.parse(recording("hotel-booking"));
    booking.data.cancellationPolicies = { refundableTag: "RFN", cancelPolicyInfos: [
      { cancelTime: "2027-02-01 00:00:00", amount: 734.81 }, { cancelTime: "2026-12-01 00:00:00", amount: 100 },
    ] };
    app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", booking);
    expect(await app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation-quote`))
      .toMatchObject({ canCancel: true, isEstimate: false, refundAmount: 634.81, cancellationFee: 100, currency: "AUD" });
  });

  it("pays for a flight and waits for the airline", async () => {
    const app = start();
    const checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout, { returnTo: "app" });
    expect(app.supplier.last("POST /v3.0/flights/prebooks").body.passengers).toEqual([{
      passengerType: 0, firstName: "Marlowe", lastName: "Pemberton", birthday: "1990-04-12", gender: "X", nationality: "AU",
    }]);
    expect(await app.ok("POST", `${page}/complete`)).toEqual({ status: "pending", location: `rtgt://trips/${checkout.id}?status=pending` });
    expect((await app.get(checkout)).status).toBe("BookingPending");
    expect(app.supplier.count(bookFlight)).toBe(1);
    expect((await app.page(page)).body).toContain("Your booking is being confirmed");

    const flight = JSON.parse(recording("flight-booking"));
    flight.data[0].booking.status = "CONFIRMED";
    app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1", flight);
    expect((await app.ok("POST", `/checkouts/${checkout.id}/recover`, {})).status).toBe("Completed");
  });

  // The supplier's sandbox booked a flight that was never paid for, so the payment is checked here.
  it.each([
    ["requires_payment_method", null, "unpaid"], ["requires_action", null, "unpaid"],
    ["processing", null, "pending"], ["succeeded", 100, "support"],
  ])("books nothing while the payment is %s (paid %s)", async (status, paid, expected) => {
    const app = start();
    app.supplier.paymentStatus = status;
    app.supplier.paidAmount = paid;
    const checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout);
    expect((await app.ok("POST", `${page}/complete`)).status).toBe(expected);
    expect(app.supplier.count(bookFlight)).toBe(0);
  });

  it("lets a customer pay after a failed first attempt", async () => {
    const app = start();
    app.supplier.paymentStatus = "requires_payment_method";
    const page = await app.openPayment(await app.acceptOffer(true));
    expect(await app.ok("POST", `${page}/complete`)).toEqual({ status: "unpaid", location: `${page}?unpaid=1` });
    expect((await app.page(`${page}?unpaid=1`)).body).toContain("not completed");
    app.supplier.paymentStatus = "succeeded";
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
  });

  it("reopens payment when the supplier finds none", async () => {
    const app = start();
    app.supplier.paymentStatus = "requires_capture";
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    app.supplier.reply(bookHotel, { error: { code: 2014, description: "payment not completed" } }, 400);
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("unpaid");
    app.supplier.reply(bookHotel, recording("hotel-booking"));
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
    expect(await app.get(checkout)).toMatchObject({ payments: [{ status: "Captured" }] });
  });

  it("asks for a refund when the supplier declines a paid booking", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    app.supplier.reply(bookHotel, { error: { code: 2001, description: "sold out" } }, 400);
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
    expect(await app.get(checkout)).toMatchObject({
      status: "RequiresSupport", payments: [{ status: "RefundRequired" }],
      components: [{ status: "RefundRequired", failureCode: "supplier_declined_booking" }],
    });
    const cases = (await app.everyone.as("staff", ["support-agent"]).send("GET", "/staff/problem-cases")).body;
    expect(cases).toContainEqual(expect.objectContaining({ checkoutId: checkout.id, reason: "refund_required" }));
    expect((await prebookOf(checkout.id))!.protected_details).toBeNull();
  });

  it("books for a customer who paid and closed the page", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    await app.openPayment(checkout);
    await sweepCheckouts(app.services);
    expect(app.supplier.count(bookHotel)).toBe(0);
    app.advance(4);
    await sweepCheckouts(app.services);
    expect((await app.get(checkout)).status).toBe("Completed");
  });

  it("finishes a booking the supplier made but the checkout never recorded", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    await database.db.run(`create function booking.stop() returns trigger language plpgsql as $$ begin raise exception 'stopped'; end $$`);
    await database.db.run("create trigger stop before insert on booking.reconciliation_work for each row execute function booking.stop()");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await app.everyone.send("POST", `${page}/complete`)).status).toBe(500);
    } finally {
      errors.mockRestore();
      await database.db.run("drop function booking.stop() cascade");
    }
    expect((await app.get(checkout)).status).toBe("BookingPending");
    app.advance(90);
    await sweepCheckouts(app.services);
    expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed" }], payments: [{ status: "Captured" }] });
    expect(app.supplier.count(bookHotel)).toBe(1);
  });

  it("reaches a paid checkout behind many unpaid ones", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    await app.openPayment(checkout);
    await database.db.run(`insert into booking.supplier_prebooks
      select (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(), 'checkout_id', gen_random_uuid(), 'operation_key', 'old-' || n,
        'payment_reference', 'old-' || n, 'browser_token_hash', 'old-' || n, 'expires_at', p.expires_at - interval '1 minute'))).*
      from booking.supplier_prebooks p, generate_series(1, 50) n`);
    app.advance(4);
    await sweepCheckouts(app.services);
    await sweepCheckouts(app.services);
    expect((await app.get(checkout)).status).toBe("Completed");
  });

  it("erases abandoned details and offers after a day", async () => {
    const app = start();
    app.supplier.paymentStatus = "requires_payment_method";
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    const stored = (await prebookOf(checkout.id))!.protected_details;
    expect(stored).toBeTruthy();
    expect(Buffer.from(stored!, "base64").toString("latin1")).not.toContain("Pemberton");
    app.advance(26 * 60);
    await sweepCheckouts(app.services);
    expect((await prebookOf(checkout.id))!.protected_details).toBeNull();
    expect(await database.db.query("select 1 from booking.supplier_offers")).toEqual([]);
    expect((await app.page(page)).status).toBe(410);
  });

  it("asks again when the supplier's final price differs", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    app.supplier.reply("POST /v3.0/rates/prebook", recording("hotel-prebook").replace("734.81", "750.00"));
    const changed = await app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));
    expect([changed.status, changed.body.code]).toEqual([409, "price_acceptance_required"]);
    const current = await app.get(checkout);
    expect(current).toMatchObject({ status: "AwaitingAcceptance", acceptance: null, currentRevision: { number: 2, total: 750 } });
    await app.accept(current);
    expect(await app.openPayment(checkout)).toMatch(/^\/pay\/[0-9a-f]{64}$/);
  });

  describe("the breakdown of the accepted price", () => {
    const [prebookHotel, prebookFlight] = ["POST /v3.0/rates/prebook", "POST /v3.0/flights/prebooks"];
    const saved = async (checkout: { id: string }) => (await database.db.query<{ breakdown: unknown }>(
      `select c.breakdown from booking.checkout_revision_components c join booking.checkout_revisions r on r.id = c.checkout_revision_id
        where r.checkout_session_id = $1 order by r.number`, [checkout.id])).map(({ breakdown }) => breakdown);
    const fromSearch = { base: 669.32, taxes: 65.49, fees: 0 };
    /** The final price check, with these charges for its only room. */
    const checked = (taxesAndFees: unknown, price = 734.81) => {
      const reply = JSON.parse(recording("hotel-prebook"));
      reply.data.price = price;
      reply.data.roomTypes[0].rates[0].retailRate.taxesAndFees = taxesAndFees;
      return reply;
    };
    const charge = (description: string, amount: number) => ({ included: true, description, amount, currency: "AUD" });
    const pay = (app: ReturnType<typeof start>, checkout: Awaited<ReturnType<typeof app.acceptOffer>>) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));

    it("is saved with the booking, and stays private", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      expect(await saved(checkout)).toEqual([fromSearch]);
      expect(JSON.stringify(await app.get(checkout))).not.toContain("breakdown");
    });

    it("comes from the final price check when that has one, without asking the customer again", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      app.supplier.reply(prebookHotel, checked([charge("VAT", 60), charge("Resort fee", 4.81)]));
      await app.openPayment(checkout);
      expect(await saved(checkout)).toEqual([{ base: 670, taxes: 60, fees: 4.81 }]);
    });

    it.each([["no list", null], ["more than the price", [charge("VAT", 800)]]])("stays when the final price check has %s and the same price", async (_, list) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      app.supplier.reply(prebookHotel, checked(list));
      await app.openPayment(checkout);
      expect(await saved(checkout)).toEqual([fromSearch]);
    });

    it.each([["a new one", [charge("VAT", 70)], { base: 680, taxes: 70, fees: 0 }], ["none", null, null]] as const)("is %s when the price changes and the final price check says so", async (_, list, expected) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      app.supplier.reply(prebookHotel, checked(list, 750));
      expect((await pay(app, checkout)).status).toBe(409);
      await app.accept(await app.get(checkout));
      await app.openPayment(checkout);
      expect(await saved(checkout)).toEqual([fromSearch, expected]);
    });

    it("does not count what is paid at the hotel", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      app.supplier.reply(prebookHotel, checked([charge("VAT", 65.49), { ...charge("Resort fee", 30), included: false }]));
      expect((await pay(app, checkout)).body.code).toBe("price_acceptance_required");
      expect((await app.get(checkout)).currentRevision.total).toBe(734.81);
      expect(await saved(checkout)).toEqual([fromSearch, fromSearch]);
    });

    it.each([
      ["price", { total: 750, breakdown: null }, { total: 750, breakdown: null }],
      ["currency", { currency: "NZD" }, { currency: "NZD", breakdown: fromSearch }],
      ["wording", { productDetail: "Changed" }, { total: 734.81, productDetail: "Changed", breakdown: { base: 674.81, taxes: 60, fees: 0 } }],
    ])("leaves another %s that a checkout gave the offer meanwhile, and keeps its own breakdown", async (_, change, expected) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const offer = async () => JSON.parse((await database.db.one<{ payload: string }>("select payload from booking.supplier_offers where payload like '%\"Hotel\"%'"))!.payload);
      app.supplier.answer(prebookHotel, async () => {
        const before = await offer();
        await database.db.run("update booking.supplier_offers set payload = $2 where offer_id = $1", [before.offerId, JSON.stringify({ ...before, ...change })]);
        return Response.json(checked([charge("VAT", 60)]));
      });
      await app.openPayment(checkout);
      expect(await offer()).toMatchObject(expected);
      expect(await saved(checkout)).toEqual([{ base: 674.81, taxes: 60, fees: 0 }]);
      expect(JSON.stringify(await app.get(checkout))).not.toContain("breakdown");
    });

    /** The final price check of a flight, with the breakdown where the supplier documents it. */
    const checkedFlight = (display: Record<string, unknown>, price = 119.36) => {
      const reply = JSON.parse(recording("flight-prebook"));
      Object.assign(reply.data[0], { price, booking: { journey: { pricing: { display: { currency: "AUD", total: price, ...display } } } } });
      return reply;
    };

    it("is what a flight's final price check says, or else its search", async () => {
      const app = start();
      const checkout = await app.acceptOffer(false);
      expect(await saved(checkout)).toEqual([{ base: 119.36, taxes: 0, fees: 0 }]);
      app.supplier.reply(prebookFlight, checkedFlight({ base: 90, taxes: 25.36, fees: 4 }));
      await app.openPayment(checkout);
      expect(await saved(checkout)).toEqual([{ base: 90, taxes: 25.36, fees: 4 }]);
    });

    it.each([["AUD", { base: 92, taxes: 30, fees: 8 }], ["USD", null]])("of a flight with a new price comes from the final price check in %s as %j", async (currency, expected) => {
      const app = start();
      const checkout = await app.acceptOffer(false);
      app.supplier.reply(prebookFlight, checkedFlight({ currency, base: 92, taxes: 30, fees: 8 }, 130));
      expect((await pay(app, checkout)).status).toBe(409);
      expect((await saved(checkout)).at(-1)).toEqual(expected);
    });

    it.each([[119.36, { base: 119.36, taxes: 0, fees: 0 }], [130, null]] as const)("of a flight whose final price check has only the price, %s, is %j", async (price, expected) => {
      const app = start();
      const checkout = await app.acceptOffer(false);
      app.supplier.reply(prebookFlight, recording("flight-prebook").replace("119.36", String(price)));
      const reply = await pay(app, checkout);
      expect(reply.status).toBe(price === 119.36 ? 200 : 409);
      expect((await saved(checkout)).at(-1)).toEqual(expected);
    });

    it("is none for an offer from before it was kept, and is never more or less than the price", async () => {
      const app = start();
      const input = await app.prepare(true);
      await database.db.run("update booking.supplier_offers set payload = (payload::jsonb - 'breakdown')::text");
      const checkout = await app.ok("POST", "/checkouts", app.createBody(input));
      expect(await saved(checkout)).toEqual([null]);
      for (const breakdown of [{ base: 734.8, taxes: 0, fees: 0 }, { base: 740, taxes: -5.19, fees: 0 }, { base: 734.81, taxes: 0 }, [], 1]) {
        await expect(database.db.run("update booking.checkout_revision_components set breakdown = $1", [JSON.stringify(breakdown)]), JSON.stringify(breakdown))
          .rejects.toMatchObject({ constraint: "checkout_revision_components_breakdown_check" });
      }
    });
  });

  it("retries a supplier outage with the same key", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const path = `/checkouts/${checkout.id}/payment-session`;
    app.supplier.fail("POST /v3.0/rates/prebook");
    const failed = await app.send("POST", path, paymentRequest(checkout), "same-key");
    expect([failed.status, failed.body.code]).toEqual([502, "supplier_unavailable"]);
    app.supplier.reply("POST /v3.0/rates/prebook", recording("hotel-prebook"));
    const opened = await app.send("POST", path, paymentRequest(checkout), "same-key");
    expect(opened.status).toBe(200);
    // The same page comes back, whichever key asks for it, without a second hold.
    for (const key of ["same-key", "another-key"]) {
      expect((await app.send("POST", path, paymentRequest(checkout), key)).body.paymentSession).toEqual(opened.body.paymentSession);
    }
    expect(app.supplier.count("POST /v3.0/rates/prebook")).toBe(2);
    const kept = await database.db.query<{ response_body: string }>("select response_body from booking.idempotency_records");
    expect(JSON.stringify(kept)).not.toMatch(/traveller@example\.com|491570156|1990-04-12/);
  });

  it("looks up a hotel booking whose reply was lost instead of booking again", async () => {
    const app = start();
    const page = await app.openPayment(await app.acceptOffer(true));
    app.supplier.fail(bookHotel);
    app.supplier.reply("GET /v3.0/bookings", { data: [{ bookingId: "hotel-booking-1" }] });
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
    expect(app.supplier.count(bookHotel)).toBe(1);
  });

  it("opens one problem case when a booking's outcome is unknown", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    app.supplier.fail(bookHotel);
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
    await Promise.all([1, 2, 3].map(() => app.ok("POST", `/checkouts/${checkout.id}/recover`, {})));
    expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", recoveryCaseCount: 1, components: [{ status: "RequiresSupport" }] });
  });

  it.each([["2020-04-12", "traveller_party_mismatch"], ["2030-04-12", "passenger_details_invalid"]])(
    "reports a wrong birth date (%s) before calling the supplier", async (dateOfBirth, code) => {
      const app = start();
      const checkout = await app.acceptOffer(false);
      const reply = await app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout, { dateOfBirth }));
      expect([reply.status, reply.body.code]).toEqual([400, code]);
      expect(app.supplier.count("POST /v3.0/flights/prebooks")).toBe(0);
    });

  it("checks the contact, the passengers and where to return", async () => {
    const app = start();
    const checkout = await app.acceptOffer(false);
    const request = paymentRequest(checkout);
    for (const [body, code] of [
      [{}, "booking_contact_required"],
      [{ ...request, contact: { ...request.contact, email: "not an address" } }, "booking_contact_invalid"],
      [{ ...request, contact: { ...request.contact, phoneNumber: "0491 570 156" } }, "booking_contact_invalid"],
      [{ ...request, passengers: [] }, "passenger_details_required"],
      [{ ...request, passengers: [{ ...request.passengers[0], nationality: "AUS" }] }, "passenger_details_invalid"],
      [{ ...request, returnTo: "https://elsewhere.example" }, "return_target_invalid"],
    ] as const) {
      const reply = await app.send("POST", `/checkouts/${checkout.id}/payment-session`, body);
      expect([reply.status, reply.body.code]).toEqual([400, code]);
    }
  });

  it("keeps an open payment working while the data key is being changed", async () => {
    const before = start();
    const page = await before.openPayment(await before.acceptOffer(true));
    expect((await start({ payments: { dataKeys: ["new", "test-only-details-key"] } }).page(page)).body).toContain("Payment details");
    expect((await start({ payments: { dataKeys: ["new"] } }).page(page)).body).not.toContain("Payment details");
  });

  it("leads from the name at the top back to the trips, on every payment page", async () => {
    const app = start({ payments: { homeUrl: "https://app.example.com/trips" } });
    const page = await app.openPayment(await app.acceptOffer(true));
    for (const path of [page, `${page}/return`, "/pay/0000"]) {
      expect((await app.page(path)).body, path).toContain('<header><a href="https://app.example.com/trips">');
    }
  });

  it("shows nothing for unknown payment links", async () => {
    const app = start();
    expect((await app.page("/pay/0000")).status).toBe(404);
    expect((await app.everyone.send("POST", "/pay/0000/complete")).status).toBe(404);
  });

  it("keeps the payment page looking finished", async () => {
    for (const duffel of [false, true]) {
      const app = start({ duffel });
      const page = await app.openPayment(await app.acceptOffer(!duffel), { gender: "M" });
      for (const path of [page, `${page}/return`]) expect((await app.page(path)).body).not.toMatch(/\btest\b|no money|card is needed/i);
    }
  });

  it("falls back to its own confirmation when there is nowhere to return to", async () => {
    const app = start({ payments: { returnTargets: {} } });
    const page = await app.openPayment(await app.acceptOffer(true));
    expect(await app.ok("POST", `${page}/complete`)).toEqual({ status: "confirmed", location: page });
  });

  it.each([["M", null, "mr"], ["F", null, "ms"], ["F", "dr", "dr"]])(
    "books a Duffel flight once the customer confirms (%s, %s)", async (gender, title, sentTitle) => {
      const app = start({ duffel: true });
      const page = await app.openPayment(await app.acceptOffer(false), { gender, title });
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("unpaid");
      expect(app.supplier.count("POST /air/orders")).toBe(0);
      expect((await app.ok("POST", `${page}/complete?confirmed=true`)).status).toBe("confirmed");
      expect(app.supplier.last("POST /air/orders").body.data).toMatchObject({
        type: "instant", selected_offers: ["off_example"], payments: [{ type: "balance", currency: "AUD", amount: "119.36" }],
        passengers: [{ id: "pas_example", gender: gender.toLowerCase(), title: sentTitle, born_on: "1990-04-12" }],
      });
    });

  it("owes nothing when a flight we took no payment for is declined", async () => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout, { gender: "M" });
    app.supplier.reply("POST /air/orders", { errors: [{ code: "price_changed", message: "Please retrieve the offer again" }] }, 422);
    expect((await app.ok("POST", `${page}/complete?confirmed=true`)).status).toBe("failed");
    expect(await app.get(checkout)).toMatchObject({
      status: "Failed", payments: [{ status: "Failed" }], recoveryCaseCount: 0,
      components: [{ status: "Failed", failureCode: "supplier_declined_booking", refund: null }],
    });
    expect((await app.page(page)).body).toContain("Your booking was not made");
    const staff = app.everyone.as("staff", ["support-agent"]);
    expect((await staff.send("GET", "/staff/problem-cases")).body).toEqual([]);
    expect((await staff.send("GET", `/staff/bookings/${checkout.id}`)).body).toMatchObject({ status: "Failed", components: [{ refund: null }] });
    expect(await database.db.query("select template from booking.notification_outbox")).toContainEqual({ template: "booking-failed-v1" });
  });

  it("corrects bookings that were given a refund for money we never took", async () => {
    const app = start({ duffel: true });
    const wrong = async (isPaidBack: boolean) => {
      const checkout = await app.acceptOffer(false);
      await app.openPayment(checkout, { gender: "M" });
      await database.db.run("update booking.checkout_sessions set status = 'RequiresSupport' where id = $1", [checkout.id]);
      await database.db.run("update booking.component_bookings set status = 'RefundRequired' where checkout_session_id = $1", [checkout.id]);
      await database.db.run("update booking.payment_attempts set status = 'RefundRequired' where checkout_session_id = $1", [checkout.id]);
      await database.db.run(
        "insert into booking.booking_recovery_cases (id, checkout_session_id, component_booking_id, dedupe_key, reason, created_at) values ($1, $2, $3, 'one', 'refund_required', now())",
        [randomUUID(), checkout.id, checkout.componentId]);
      await database.db.run(
        `insert into booking.refunds (id, checkout_session_id, component_booking_id, amount, currency, is_estimate, created_at, paid_amount, paid_at)
         values ($1, $2, $3, 119.36, 'AUD', false, now(), $4, $5)`,
        [randomUUID(), checkout.id, checkout.componentId, isPaidBack ? 119.36 : null, isPaidBack ? new Date() : null]);
      return checkout;
    };
    const [unpaid, paid] = [await wrong(false), await wrong(true)];
    const migration = readFileSync(join(import.meta.dirname, "../db/migrations/0014_money_collected.sql"), "utf8");
    await database.db.run("alter table booking.payment_attempts drop column is_collected");
    await database.pool.query(migration);
    expect(await app.get(unpaid)).toMatchObject({ status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", refund: null }], recoveryCaseCount: 0 });
    // Staff recorded real money here, so it is theirs to look at.
    expect(await app.get(paid)).toMatchObject({ status: "RequiresSupport", components: [{ refund: { paidAmount: 119.36 } }], recoveryCaseCount: 1 });
  });

  describe("with Duffel, when an order's answer is in doubt", () => {
    const refusal = (code: string) => ({ errors: [{ code, message: "Refused" }] });
    const twoOffers = (app: ReturnType<typeof start>) => {
      const second = { ...duffelOffer, id: "off_second", total_amount: "150.00" };
      app.supplier.reply("POST /air/offer_requests", { data: { id: "orq_example", offers: [duffelOffer, second] } });
      app.supplier.reply("GET /air/offers/off_second", { data: second });
    };
    /** Accepts each of the given results of one search, in its own checkout. */
    const acceptFromOneSearch = async (app: ReturnType<typeof start>, picks: number[]) => {
      const input = await app.prepare(false);
      const { offers } = await app.search(false);
      const accepted = [];
      for (const pick of picks) {
        const checkout = await app.ok("POST", "/checkouts", app.createBody({ ...input, offerId: offers[pick].offerId }));
        await app.accept(checkout);
        accepted.push({ id: checkout.id, travellerId: input.travellerId, componentId: checkout.components[0].id });
      }
      return accepted;
    };
    const ourOrder = (checkout: { componentId: string }) => ({ ...duffelOrder, metadata: { reference: `rtgt-${checkout.componentId.replaceAll("-", "")}` } });
    const confirm = async (app: ReturnType<typeof start>, page: string) => (await app.ok("POST", `${page}/complete?confirmed=true`)).status;

    it("finds an order that was made although its answer was lost", async () => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout, { gender: "M" });
      app.supplier.fail("POST /air/orders");
      app.supplier.reply("GET /air/orders", { data: [{ ...duffelOrder, metadata: { reference: `rtgt-${checkout.componentId.replaceAll("-", "")}` } }] });
      expect(await confirm(app, page)).toBe("confirmed");
      expect(new URL(app.supplier.last("GET /air/orders").url).searchParams.get("offer_id")).toBe("off_example");
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0, components: [{ status: "Confirmed" }] });
    });

    it("never takes another booking's order for its own", async () => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout, { gender: "M" });
      app.supplier.fail("POST /air/orders");
      app.supplier.reply("GET /air/orders", { data: [{ ...duffelOrder, metadata: { reference: "rtgt-another" } }, duffelOrder] });
      await confirm(app, page);
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ failureCode: "booking_outcome_unknown" }] });
    });

    it.each([[{ data: [] }, 200], [refusal("internal_server_error"), 500]])("leaves the outcome open when the order is not found (%j)", async (reply, status) => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout, { gender: "M" });
      app.supplier.reply("POST /air/orders", refusal("airline_internal"), 502);
      app.supplier.reply("GET /air/orders", reply, status);
      await confirm(app, page);
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ failureCode: "booking_outcome_unknown" }] });
    });

    it.each([429, 503])("treats an order refused with HTTP %i as not made", async (status) => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout, { gender: "M" });
      app.supplier.reply("POST /air/orders", refusal("rate_limit_exceeded"), status);
      expect(await confirm(app, page)).toBe("failed");
      expect(await app.get(checkout)).toMatchObject({ status: "Failed", recoveryCaseCount: 0, components: [{ failureCode: "supplier_busy" }] });
    });

    it("refuses a second flight from the same results before payment", async () => {
      const app = start({ duffel: true });
      twoOffers(app);
      const [first, second, again] = await acceptFromOneSearch(app, [0, 1, 0]);
      expect(await confirm(app, await app.openPayment(first!, { gender: "M" }))).toBe("confirmed");
      for (const checkout of [second!, again!]) {
        const reply = await app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout, { gender: "M" }));
        expect([reply.status, reply.body.code]).toEqual([409, "flight_search_already_used"]);
      }
      expect(app.supplier.count("POST /air/orders")).toBe(1);
    });

    it("orders only one of two flights from the same results that are confirmed at once", async () => {
      const app = start({ duffel: true });
      twoOffers(app);
      const checkouts = await acceptFromOneSearch(app, [0, 1]);
      const pages = [];
      for (const checkout of checkouts) pages.push(await app.openPayment(checkout, { gender: "M" }));
      expect((await Promise.all(pages.map((page) => confirm(app, page)))).sort()).toEqual(["confirmed", "failed"]);
      expect(app.supplier.count("POST /air/orders")).toBe(1);
      const states = await Promise.all(checkouts.map((checkout) => app.get(checkout)));
      expect(states.map((state) => state.status).sort()).toEqual(["Completed", "Failed"]);
      expect(states.flatMap((state) => state.components).map((item: any) => item.failureCode)).toContain("flight_search_already_used");
    });

    describe("on an attempt that resumes after a crash", () => {
      /** The first attempt claimed the search, sent the order and stopped before it heard back. */
      const crashed = async (app: ReturnType<typeof start>) => {
        const checkout = await app.acceptOffer(false);
        const page = await app.openPayment(checkout, { gender: "M" });
        await database.db.run("update booking.supplier_prebooks set ordered_at = $2 where checkout_id = $1", [checkout.id, app.services.now()]);
        return { checkout, page };
      };

      it("finds the order instead of sending another", async () => {
        const app = start({ duffel: true });
        const { checkout, page } = await crashed(app);
        app.supplier.reply("GET /air/orders", { data: [ourOrder(checkout)] });
        expect(await confirm(app, page)).toBe("confirmed");
        expect(app.supplier.count("POST /air/orders")).toBe(0);
      });

      it.each([[{ data: [] }, 200], [refusal("rate_limit_exceeded"), 429]])("never calls it failed when the order is not found (%j)", async (reply, status) => {
        const app = start({ duffel: true });
        const { checkout, page } = await crashed(app);
        app.supplier.reply("GET /air/orders", reply, status);
        app.supplier.reply("GET /air/offers/off_example", { data: { ...duffelOffer, total_amount: "130.00" } });
        await confirm(app, page);
        expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ failureCode: "booking_outcome_unknown" }] });
        expect(app.supplier.count("POST /air/orders")).toBe(0);
      });
    });

    it("never calls a sent order failed when its details have been erased", async () => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      await app.openPayment(checkout, { gender: "M" });
      const { payment_reference: reference } = (await database.db.one<{ payment_reference: string }>(
        "update booking.supplier_prebooks set ordered_at = $2, protected_details = null where checkout_id = $1 returning payment_reference",
        [checkout.id, app.services.now()]))!;
      // The first attempt had recorded the payment and begun booking.
      await database.db.run("update booking.checkout_sessions set status = 'BookingPending' where id = $1", [checkout.id]);
      await database.db.run("update booking.component_bookings set status = 'BookingPending' where checkout_session_id = $1", [checkout.id]);
      await database.db.run("update booking.payment_attempts set status = 'Captured' where checkout_session_id = $1", [checkout.id]);
      await completePayment(app.services, checkout.id, reference, "recovery-sweep");
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ failureCode: "booking_outcome_unknown" }] });
    });

    it("finds an order that shows up later, closes its case and tells the customer", async () => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout, { gender: "M" });
      app.supplier.fail("POST /air/orders");
      app.supplier.reply("GET /air/orders", { data: [] });
      await confirm(app, page);
      app.advance(5);
      await findLostOrders(app.services);
      expect((await app.get(checkout)).status).toBe("RequiresSupport");
      app.supplier.reply("GET /air/orders", { data: [ourOrder(checkout)] });
      const before = app.supplier.count("GET /air/orders");
      await findLostOrders(app.services);
      expect(app.supplier.count("GET /air/orders")).toBe(before);
      app.advance(30);
      await findLostOrders(app.services);
      expect(await app.get(checkout)).toMatchObject({
        status: "Completed", components: [{ status: "Confirmed", failureCode: null }], payments: [{ status: "Captured" }] });
      expect(await database.db.query("select id from booking.booking_recovery_cases where checkout_session_id = $1 and resolved_at is null", [checkout.id])).toEqual([]);
      expect(await database.db.query("select template from booking.notification_outbox where checkout_id = $1", [checkout.id])).toContainEqual({ template: "booking-confirmed-v1" });
      await findLostOrders(app.services);
      expect(app.supplier.count("GET /air/orders")).toBe(before + 1);
    });

    it("stops looking for a lost order after twelve hours", async () => {
      const app = start({ duffel: true });
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout, { gender: "M" });
      app.supplier.fail("POST /air/orders");
      await confirm(app, page);
      const before = app.supplier.count("GET /air/orders");
      app.advance(13 * 60);
      await findLostOrders(app.services);
      expect(app.supplier.count("GET /air/orders")).toBe(before);
    });

    it.each([
      ["the offer check fails", "GET /air/offers/off_example", refusal("rate_limit_exceeded"), 429, "supplier_busy"],
      ["the price changed", "GET /air/offers/off_example", { data: { ...duffelOffer, total_amount: "130.00" } }, 200, "supplier_price_changed"],
      ["the order is turned away", "POST /air/orders", refusal("rate_limit_exceeded"), 429, "supplier_busy"],
    ])("lets the same results be used again when %s", async (_, route, reply, status, code) => {
      const app = start({ duffel: true });
      twoOffers(app);
      const [first, second] = await acceptFromOneSearch(app, [0, 1]);
      const page = await app.openPayment(first!, { gender: "M" });
      app.supplier.reply(route, reply, status);
      expect(await confirm(app, page)).toBe("failed");
      expect(await app.get(first!)).toMatchObject({ status: "Failed", components: [{ failureCode: code }] });
      app.supplier.reply("POST /air/orders", { data: duffelOrder });
      expect(await confirm(app, await app.openPayment(second!, { gender: "M" }))).toBe("confirmed");
    });

    it("books flights from two searches", async () => {
      const app = start({ duffel: true });
      for (const id of ["orq_one", "orq_two"]) {
        app.supplier.reply("POST /air/offer_requests", { data: { id, offers: [duffelOffer] } });
        app.supplier.reply("POST /air/orders", { data: { ...duffelOrder, id: `ord_${id}` } });
        expect(await confirm(app, await app.openPayment(await app.acceptOffer(false), { gender: "M" }))).toBe("confirmed");
      }
    });
  });

  it("reports Duffel's gender limit before payment", async () => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    const reply = await app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));
    expect([reply.status, reply.body.code]).toEqual([400, "passenger_gender_unsupported"]);
    expect(app.supplier.count("GET /air/offers/off_example")).toBe(0);
  });

  it("confirms a Duffel cancellation, and offers no refund of money we never took", async () => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    await app.ok("POST", `${await app.openPayment(checkout, { gender: "M" })}/complete?confirmed=true`);
    app.supplier.reply("POST /air/order_cancellations", { data: { id: "ore_1", refund_amount: "90.80", refund_currency: "AUD" } });
    app.supplier.reply("POST /air/order_cancellations/ore_1/actions/confirm",
      { data: { id: "ore_1", confirmed_at: "2026-12-28T08:01:00Z", refund_amount: "90.80", refund_currency: "AUD" } });
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    expect(await app.ok("GET", `${path}/cancellation-quote`)).toMatchObject({ canCancel: true, isEstimate: false, refundAmount: 0, cancellationFee: null });
    expect(await app.ok("POST", `${path}/cancellation`, { acceptedRefundAmount: 0 })).toMatchObject({ status: "Cancelled", components: [{ refund: null }] });
  });

  it("leaves a cancellation that the airline refunds with flight credit to staff", async () => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    await app.ok("POST", `${await app.openPayment(checkout, { gender: "M" })}/complete?confirmed=true`);
    app.supplier.reply("POST /air/order_cancellations", { data: { id: "ore_1", refund_to: "airline_credits", refund_amount: "90.80", refund_currency: "AUD" } });
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    expect(await app.ok("GET", `${path}/cancellation-quote`)).toMatchObject({ canCancel: false, refundAmount: null, reasonCode: "refund_is_flight_credit" });
    expect((await app.send("POST", `${path}/cancellation`, { acceptedRefundAmount: 90.8 })).status).toBe(409);
    expect(app.supplier.count("POST /air/order_cancellations/ore_1/actions/confirm")).toBe(0);
  });

  it("lets staff find a booking and its problems, but not customers", async () => {
    const app = start();
    app.supplier.paidAmount = 100;
    const checkout = await app.acceptOffer(true);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    for (const path of ["/staff/bookings", `/staff/bookings/${checkout.id}`, "/staff/problem-cases"]) {
      expect((await app.customer.send("GET", path)).status).toBe(403);
      expect((await app.everyone.send("GET", path)).status).toBe(401);
    }
    const staff = async (path: string) => (await app.everyone.as("staff", ["support-agent"]).send("GET", `/staff/${path}`)).body;
    expect(await staff(`bookings?query=${checkout.componentId}`)).toMatchObject([
      { checkoutId: checkout.id, summary: expect.stringMatching(/^Novotel/), total: 734.81, problemCaseCount: 1 }]);
    expect(await staff("bookings?query=Pemberton")).toEqual([]);
    expect((await staff("bookings")).length).toBeGreaterThan(0);
    expect(await staff(`bookings/${checkout.id}`)).toMatchObject({
      travellers: [{ name: "Marlowe Pemberton", isMinor: false }],
      components: [{ detail: expect.stringMatching(/^Novotel/), supplier: "LiteAPI", changes: [] }],
      payments: [{ status: "OutcomeUnknown" }], problemCases: [{ category: "Checkout", reason: "payment_outcome_unknown" }],
    });
    expect((await staff("problem-cases")).map((item: any) => item.checkoutId)).toContain(checkout.id);
    expect((await staff("problem-cases?view=resolved")).map((item: any) => item.checkoutId)).not.toContain(checkout.id);

    // Asking again brings no news about the payment, so a case that staff settled stays settled.
    const cases = () => database.db.query("select id from booking.booking_recovery_cases where checkout_session_id = $1", [checkout.id]);
    await database.db.run("update booking.booking_recovery_cases set resolved_at = now() where checkout_session_id = $1", [checkout.id]);
    await app.send("POST", `/checkouts/${checkout.id}/recover`, {});
    expect(await cases()).toHaveLength(1);
    expect((await staff(`bookings?query=${"x".repeat(201)}`)).code).toBe("booking_query_invalid");
    expect((await staff("bookings/00000000-0000-0000-0000-000000000000")).code).toBe("booking_not_found");
  });
});

describe("checkout API", () => {
  const database = useDatabase();
  beforeEach(() => forgetBookings(database.db));

  it("belongs to one signed-in customer", async () => {
    const app = startJourney(database.db);
    const other = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    await other.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    for (const path of ["", "/history"]) {
      expect((await app.everyone.send("GET", `/checkouts/${checkout.id}${path}`)).status).toBe(401);
      const hidden = await other.send("GET", `/checkouts/${checkout.id}${path}`);
      expect([hidden.status, hidden.body.code]).toEqual([404, "checkout_not_found"]);
    }
    expect((await other.send("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/hotel`)).body.code).toBe("booking_not_found");
    expect((await other.send("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation-quote`)).body.code).toBe("booking_not_found");
    expect(await app.ok("GET", `/checkouts/${checkout.id}/history`)).toMatchObject({
      checkoutId: checkout.id, components: [{ componentId: checkout.componentId, product: "Hotel", currentVersionNumber: 0, versions: [] }],
    });
  });

  it("creates once per key", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(true);
    const missing = await app.customer.send("POST", "/checkouts", app.createBody(input));
    expect([missing.status, missing.body.code]).toEqual([400, "idempotency_key_required"]);
    const first = await app.send("POST", "/checkouts", app.createBody(input), "create-1");
    expect([first.status, first.headers.get("location")]).toEqual([201, `/api/v1/checkouts/${first.body.id}`]);
    expect(first.body).toMatchObject({
      status: "AwaitingAcceptance", acceptance: null, payments: [], paymentSession: null, recoveryCaseCount: 0,
      travellers: [{ givenName: "Marlowe", isMinor: false, ageAtTravel: null }], components: [{ status: "OfferSelected" }],
      currentRevision: { number: 1, total: 734.81, currency: "AUD", termsHash: expect.stringMatching(/^[0-9A-F]{64}$/) },
    });
    expect(JSON.stringify(first.body)).not.toMatch(/supplier-hotel-offer|LiteAPI/);
    const again = await app.send("POST", "/checkouts", app.createBody(input), "create-1");
    expect([again.status, again.body]).toEqual([200, first.body]);
    const changed = await app.send("POST", "/checkouts",
      { ...app.createBody(input), travellerAssignments: [{ travellerId: input.travellerId, ageAtTravel: 40 }] }, "create-1");
    expect([changed.status, changed.body.code]).toEqual([409, "idempotency_conflict"]);
  });

  it("checks what a checkout is made of", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(true);
    const body = app.createBody(input);
    const [assignment] = body.travellerAssignments;
    const nobody = "11111111-1111-4111-8111-111111111111";
    for (const [change, status, code] of [
      [{ tripId: "00000000-0000-0000-0000-000000000000" }, 400, "trip_id_required"],
      [{ offerIds: [] }, 400, "invalid_checkout_composition"],
      [{ offerIds: [input.offerId, input.offerId] }, 400, "invalid_checkout_composition"],
      [{ offerIds: [input.offerId, "off_other"], travellerAssignments: [{ ...assignment, offerId: input.offerId }, { ...assignment, offerId: "off_other" }] },
        400, "combined_checkout_unavailable"],
      [{ travellerAssignments: [] }, 400, "invalid_checkout_travellers"],
      [{ travellerAssignments: [assignment, assignment] }, 400, "invalid_checkout_travellers"],
      [{ travellerAssignments: [{ ...assignment, ageAtTravel: 121 }] }, 400, "invalid_checkout_travellers"],
      [{ travellerAssignments: [{ ...assignment, offerId: "off_other" }] }, 400, "invalid_checkout_travellers"],
      [{ travellerAssignments: [{ travellerId: nobody }] }, 404, "traveller_not_found"],
      [{ tripId: nobody }, 404, "trip_not_found"],
      [{ offerIds: ["off_unknown"] }, 400, "checkout_offer_not_found"],
      [{ total: 1 }, 400, "request_failed"],
    ] as const) {
      const reply = await app.send("POST", "/checkouts", { ...body, ...change });
      expect([reply.status, reply.body.code]).toEqual([status, code]);
    }
    app.advance(31);
    expect((await app.send("POST", "/checkouts", body)).body.code).toBe("checkout_offer_expired");
  });

  it("refuses to sell when no supplier is connected", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(true);
    const closed = app.everyone.as(app.subject);
    const { capabilities } = app.services.suppliers;
    app.services.suppliers.capabilities = [];
    const reply = await closed.send("POST", "/checkouts", app.createBody(input), { "idempotency-key": "closed" });
    app.services.suppliers.capabilities = capabilities;
    expect([reply.status, reply.body.code]).toEqual([503, "booking_capability_unavailable"]);
  });

  it("accepts exactly the price and terms shown", async () => {
    const app = startJourney(database.db);
    const checkout = await app.ok("POST", "/checkouts", app.createBody(await app.prepare(true)));
    const path = `/checkouts/${checkout.id}/acceptance`;
    const acceptance = acceptanceOf(checkout);
    for (const change of [{ acceptedTotal: 1 }, { currency: "USD" }, { termsHash: "x" }, { policyVersion: "checkout-v0" }, { revisionNumber: 2 }]) {
      const reply = await app.send("POST", path, { ...acceptance, ...change });
      expect([reply.status, reply.body.code]).toEqual([409, "checkout_acceptance_mismatch"]);
      expect(reply.body.checkout.status).toBe("AwaitingAcceptance");
    }
    expect((await app.send("POST", path, { ...acceptance, currency: " " })).body.code).toBe("checkout_acceptance_invalid");
    expect((await app.send("POST", `/checkouts/${checkout.id}/payment-session`, {})).body.code).toBe("checkout_not_ready_for_payment");
    expect((await app.send("POST", path, acceptance, "accept")).body).toMatchObject({ status: "ReadyForPayment", acceptance: { acceptedTotal: 734.81 } });
    expect((await app.send("POST", path, acceptance, "accept")).status).toBe(200);
    expect((await app.send("POST", path, acceptance, "accept-again")).status).toBe(200);
    expect((await app.send("POST", path, { ...acceptance, acceptedTotal: 1 }, "accept")).body.code).toBe("idempotency_conflict");
  });

  it("keeps the checkout after its traveller and trip are gone", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    await app.ok("DELETE", `/travellers/${checkout.travellerId}`);
    expect((await app.get(checkout)).travellers).toMatchObject([{ givenName: "Marlowe" }]);
  });

  it("settles a payment once however many returns arrive together", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    await app.openPayment(checkout);
    const path = `/checkouts/${checkout.id}`;
    expect((await app.send("POST", `${path}/payment-return`, { completionReference: " " })).body.code).toBe("payment_completion_reference_invalid");
    expect((await app.send("POST", `${path}/payment-return`, { completionReference: "x", status: "Captured" })).status).toBe(400);
    expect((await app.send("POST", `${path}/book`, {})).body.code).toBe("checkout_not_ready_for_booking");
    const returns = await Promise.all([1, 2, 3, 4].map(() => app.send("POST", `${path}/payment-return`, { completionReference: "done" })));
    expect(returns.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
    expect((await app.get(checkout)).payments).toMatchObject([{ status: "Captured" }]);

    const books = await Promise.all([1, 2, 3, 4].map(() => app.send("POST", `${path}/book`, {})));
    expect(books.every((reply) => reply.status < 300)).toBe(true);
    expect(app.supplier.count(bookHotel)).toBe(1);
    expect((await app.get(checkout)).status).toBe("Completed");
    const work = await database.db.query("select product, status, source from booking.reconciliation_work where component_booking_id = $1", [checkout.componentId]);
    expect(work).toEqual([{ product: "Hotel", status: "Pending", source: "Booking" }]);
  });

  it("reports a payment check that could not be made and lets the same key try again", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const { paymentSession: session } = await app.ok("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout));
    app.supplier.fail("POST /config");
    const path = `/checkouts/${checkout.id}/payment-return`;
    const failed = await app.send("POST", path, { completionReference: "done" }, "return");
    expect([failed.status, failed.body.code]).toEqual([502, "payment_check_unavailable"]);
    // The page keeps trying; it must not tell a customer who paid that they did not.
    const page = `/pay/${session.browserToken}/complete`;
    expect((await app.send("POST", page)).status).toBe(502);
    app.supplier.reply("POST /config", { provider: { origin: "stripe" }, publicKey: "pk_test_example" });
    expect((await app.send("POST", path, { completionReference: "done" }, "return")).status).toBe(200);
  });
});
