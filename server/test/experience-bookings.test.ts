import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAsAccepted, placeExperience, startsBetween } from "../src/booking/experience-trip.ts";
import { seatPeople } from "../src/booking/experience-party.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { renderText } from "../src/email/layout.ts";
import type { ExperienceFacts } from "../src/search/facts.ts";
import { requireApprovedRead, requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { createAccount, mailbox } from "./accounts.ts";
import { getBooking } from "../src/booking/views.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { processEvents } from "../src/webhooks/inbox.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, paymentRequest, startJourney } from "./journey.ts";
import { described, expectSchema, schemas } from "./openapi.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const base = "/v3.0/experiences/";
/** The supplier never gives the same one twice, and one database serves all these tests. */
let id = "EXP0";
let holds = 0;
const routes = {
  details: `GET ${base}tours/903304`, dates: `GET ${base}tours/903304/availability`, options: `POST ${base}tours/903304/booking-options`, hold: `POST ${base}tours/903304/prebooks`, book: `POST ${base}bookings`,
  get read() { return `GET ${base}bookings/${id}`; }, get preview() { return `GET ${base}bookings/${id}/cancel-preview`; }, get cancel() { return `POST ${base}bookings/${id}/cancel`; },
};
const startsAt = "2027-02-11T09:30:00";
const policy = (description: string) => ({ cancellationPolicy: { cancellable: true, description } });
const tour = { id: 903304, title: "Morning tour", placeDetails: "Meet at the main entrance.", ...policy("Free cancellation up to 24 hours before the experience starts"), locations: [{ name: "Paris", country: "FR" }] };
const question = (fieldId: string, type: string, more = {}) => ({ fieldId, scope: "booking", type, label: fieldId, required: true, ...more });
const questions = [question("name", "text", { scope: "participant", maxLength: 20 }), question("born", "date", { required: false }), question("size", "select", { options: [{ label: "Small", value: "S" }] })];
const booking = (more = {}) => ({
  bookingId: id, prebookId: `pb_${holds}`, status: "CONFIRMED", dateTime: `${startsAt}Z`, price: 101.25, commission: 7.5, clientCommission: 7.5, currency: "AUD", providerBookingReference: "GYG-1", ...more,
});
const voucher = { bookingReference: "GYG-TICKET", ticketUrl: "https://tickets.example.com/secret-ticket", supplierEmergencyPhoneNumber: "+33100000000", supplierBookingCodes: [{ label: "Adult", type: "QR_CODE", code: "SECRET-CODE" }] };
const experienceSnapshot = { product: { title: "Morning tour", optionTitle: "In English" }, fulfilment: { meetingPoint: { instructions: "Gate 2" } }, customerInstructions: { itemsToBring: ["Shoes"], notAllowed: ["Bags"] } };

describe("booking a tour or activity", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  let email: string;
  const price = (net: number | null, at = startsAt, more = {}) => app.supplier.reply(routes.options, { data: { options: [{
    optionId: 1416025, title: "In English", duration: 2, durationUnit: "hours", bookingQuestionSchema: questions, ...more,
    slots: [{ dateTime: at, isAvailable: net !== null, ...(net === null ? {} : { pricing: { totals: { net, currency: "AUD" } } }) }],
  }] } });
  const held = (more = {}) => app.supplier.reply(routes.hold, { data: { prebookId: `pb_${++holds}`, price: 101.25, currency: "AUD", transactionId: `tr_${holds}`, secretKey: "pi_test1_secret_x", reservationExpiresAt: "2026-12-28T08:10:00Z", ...more } });
  const times = () => app.ok("POST", "/search/experiences/903304/times", { date: "2027-02-11", participants: [{ category: "adult", count: 1 }], requestedCurrency: "AUD", pointOfSale: "AU" });
  const answers = (travellerId: string) => [{ questionId: "name", travellerId, value: "Secret Answer" }, { questionId: "size", value: "S" }];
  const accepted = async (): Promise<JourneyCheckout & { offerId: string }> => {
    await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    const trip = await app.ok("POST", "/trips", { title: "Paris", startDate: "2027-02-10", endDate: "2027-02-13" });
    const traveller = await app.ok("POST", "/travellers", { givenName: "Marlowe", familyName: "Pemberton", isMinor: false, guardianAuthorityConfirmed: false });
    const { offerId } = (await times()).options[0].slots[0];
    const checkout = await app.ok("POST", "/checkouts", app.createBody({ tripId: trip.id, travellerId: traveller.id, offerId }));
    await app.accept(checkout);
    return { id: checkout.id, travellerId: traveller.id, componentId: checkout.components[0].id, offerId };
  };
  const pay = (checkout: JourneyCheckout, given: unknown = answers(checkout.travellerId)) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, { ...paymentRequest(checkout), passengers: [], answers: given });
  const booked = async (said: object = booking()) => {
    app.supplier.reply(routes.book, { data: said });
    app.supplier.reply(routes.read, { data: said });
    const checkout = await accepted();
    const { status, body } = await pay(checkout);
    expect(status, JSON.stringify(body)).toBe(200);
    const page = new URL(body.paymentSession.paymentUrl).pathname;
    await app.ok("POST", `${page}/complete`);
    return { ...checkout, page };
  };
  const check = async (said?: object) => {
    if (said) app.supplier.reply(routes.read, { data: said });
    await database.db.run("update booking.reconciliation_work set due_at = $1, status = 'Pending'", [app.services.now()]);
    await checkBookings(app.services);
  };
  const component = async (checkout: JourneyCheckout) => (await app.get(checkout)).components[0];
  const reasons = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases")).map(({ reason }) => reason);
  const mail = async () => {
    const box = mailbox();
    app.advance(1);
    await deliverCustomerMessages({ ...app.services, sendCustomerMessage: customerMessageSender(box.sendEmail, database.db, "https://app.example.test/esims/mine") });
    return box.emails;
  };
  const schemaOf = (method: string, path: string) => described(method, path).responses["200"]!.content!["application/json"]!.schema;

  beforeEach(async () => {
    await database.db.run("truncate booking.supplier_usage, booking.operational_cases, booking.reconciliation_work, booking.webhook_inbox, booking.notification_outbox cascade");
    await database.db.run(`insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
      values ($1, 'Sandbox', 'LiteAPI', 'AU', 'Experiences', true, 'x', '2027-01-01', 'x', 'x', now())`, [randomUUID()]);
    id = `EXP${holds + 1}`;
    logs.forEach((log) => log.mockClear());
    email = `tour-${randomUUID()}@b.co`;
    app = startJourney(database.db, { subject: await createAccount(database, email, "a long enough password") });
    app.supplier.reply(routes.details, { data: tour });
    app.supplier.reply(routes.dates, { data: { participantsRange: { min: 1, max: 6 }, availableDates: [{ date: "2027-02-11" }], categories: [{ ticketCategory: "adult", name: "Adult", ageRange: { min: 18, max: 99 } }] } });
    price(101.25);
    held();
    app.supplier.paidAmount = 10125;
  });

  it("holds, books and shows exactly what was accepted", async () => {
    const checkout = await booked();
    const found = await app.get(checkout);
    expect(found.components[0]).toMatchObject({ product: "Experience", status: "Confirmed" });
    expect(found.currentRevision.total).toBe(101.25);
    expect(found.currentRevision.components[0]).toMatchObject({ title: "Morning tour", productDetail: "Morning tour, In English, 11 Feb 2027 09:30. Free cancellation up to 24 hours before the experience starts.",
      experience: { option: "In English", startsAt, startsAtZoned: `${startsAt}+01:00`, duration: 120, participants: [{ name: "Adult", count: 1, minAge: 18, maxAge: 99 }] } });
const shown = found.currentRevision.components[0].experience;
    expectSchema(schemas.ExperienceDetails!, [shown, { ...shown, startsAtZoned: null, duration: null, meetingPoint: null, participants: [{ ...shown.participants[0], minAge: null, maxAge: null }] }], "experience");
    expect(app.supplier.last(routes.hold).body).toEqual({
      selection: { optionId: 1416025, dateTime: startsAt, price: { amount: 101.25, currency: "AUD" }, participants: [{ ticketCategory: "adult", numberOfParticipants: 1 }],
        questions: { answers: [{ fieldId: "size", value: "S" }], participantAnswers: [{ participantIndex: 0, answers: [{ fieldId: "name", value: "Secret Answer" }] }] } },
      language: "en", currency: "AUD", usePaymentSdk: true, booker: { email: "traveller@example.com", firstName: "Marlowe", lastName: "Pemberton" } });
    const person = { firstName: "Marlowe", lastName: "Pemberton", email: "traveller@example.com", phoneNumber: "+61491570156" };
    expect(app.supplier.last(routes.book).body).toEqual({ prebookId: `pb_${holds}`, billing: person, traveler: person, payment: { method: "TRANSACTION_ID", transactionId: `tr_${holds}` } });
  });

  it("keeps no answer anywhere, and asks for each that is needed", async () => {
    const checkout = await accepted();
    const ask = async (given: unknown) => { const { status, body } = await pay(checkout, given); return [status, body.code]; };
    const invalid = [400, "experience_answers_invalid"];
    const [name, size] = answers(checkout.travellerId);
    expect(await ask([])).toEqual(invalid);
    expect(await ask([name])).toEqual(invalid);
    expect(await ask([size, { ...name, travellerId: randomUUID() }])).toEqual(invalid);
    expect(await ask([name, { ...size, value: "XL" }])).toEqual(invalid);
    expect(await ask([{ ...name, value: "x".repeat(21) }, size])).toEqual(invalid);
    expect(await ask([name, size, { questionId: "born", value: "11/02/1990" }])).toEqual(invalid);
    expect(await ask([name, size, { questionId: "other", value: "1" }])).toEqual(invalid);
    expect(await ask([name, size, size])).toEqual(invalid);
    expect(app.supplier.count(routes.hold)).toBe(0);
    expect((await pay(checkout)).status).toBe(200);
    for (const { table } of await database.db.query<{ table: string }>("select format('%I.%I', table_schema, table_name) as table from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema') and table_type = 'BASE TABLE'")) {
      expect(await database.db.query(`select 1 from ${table} t where t::text like '%Secret Answer%'`), table).toEqual([]);
    }
    expect(JSON.stringify(logs.map(({ mock }) => mock.calls))).not.toContain("Secret Answer");
  });

  it("asks again when the price or the conditions have changed, and stops when the time is sold out", async () => {
    const checkout = await accepted();
    price(120);
    app.supplier.reply(routes.details, { data: { ...tour, ...policy("Non-refundable") } });
    const changed = await pay(checkout);
    expect(app.supplier.count(routes.hold)).toBe(0);
    const now = await app.get(checkout);
    expect([[changed.status, changed.body.code], now.currentRevision.total, now.currentRevision.components[0].productDetail]).toEqual([[409, "price_acceptance_required"], 120, "Morning tour, In English, 11 Feb 2027 09:30. Non-refundable."]);
    expect(now.status).toBe("AwaitingAcceptance");
    await app.accept(now);
    price(null);
    expect(await pay(checkout)).toMatchObject({ status: 409, body: { code: "checkout_offer_unavailable" } });
    expect(app.supplier.count(routes.hold)).toBe(0);
  });

  it("takes no payment for a hold that is refused, has no payment form or is about to end", async () => {
    for (const [reply, status] of [[{ error: { code: 72001, message: "Secret Answer" } }, 400], [{ error: { code: 72005 } }, 409]] as const) {
      const checkout = await accepted();
      app.supplier.reply(routes.hold, reply, status);
      expect((await pay(checkout)).status).toBe(409);
    }
    for (const more of [{ secretKey: undefined }, { transactionId: undefined }, { reservationExpiresAt: undefined }, { reservationExpiresAt: "2026-12-28T08:00:30Z" }]) {
      const checkout = await accepted();
      held(more);
      expect((await pay(checkout)).status, JSON.stringify(more)).toBeGreaterThanOrEqual(409);
      expect((await app.get(checkout)).payment ?? null).toBeNull();
    }
    expect(JSON.stringify(logs.map(({ mock }) => mock.calls))).not.toContain("Secret Answer");
  });

  it("closes the payment a minute before the supplier lets go", async () => {
    await pay(await accepted());
    expect((await database.db.query<{ expires_at: Date }>("select expires_at from booking.supplier_prebooks order by created_at desc limit 1"))[0]!.expires_at.toISOString()).toBe("2026-12-28T08:09:00.000Z");
  });

  it("is sent once, and fails only when nothing was certainly booked", async () => {
    const outcome = async (code: number, status: number) => {
      held();
      app.supplier.reply(routes.book, { error: { code } }, status);
      const checkout = await accepted();
      const page = new URL((await pay(checkout)).body.paymentSession.paymentUrl).pathname;
      const before = app.supplier.count(routes.book);
      for (const _ of [1, 2]) await app.send("POST", `${page}/complete`);
      await check();
      return [(await component(checkout)).status, app.supplier.count(routes.book) - before];
    };
    expect(await outcome(73002, 400)).toEqual(["RefundRequired", 1]);
    expect(await outcome(73006, 400)).toEqual(["RefundRequired", 1]);
    for (const [code, status] of [[73003, 409], [73009, 504], [73099, 500]] as const) {
      const [state, count] = await outcome(code, status);
      expect([state, count], String(code)).toEqual(["RequiresSupport", 1]);
    }
  });

  it("waits for the organiser, and then tells the customer once, without the tickets", async () => {
    const checkout = await booked(booking({ status: "PENDING_CONFIRMATION" }));
    expect((await component(checkout)).status).not.toBe("Confirmed");
    expect((await app.send("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/voucher`)).status).toBe(404);
    await check(booking());
    for (const _ of [1, 2]) await check();
    expect((await component(checkout)).status).toBe("Confirmed");
    app.advance(20);
    const [confirmation, ...others] = await mail();
    expect([confirmation!.to, confirmation!.subject, others.length]).toEqual([email, "Your booking is confirmed", 0]);
    for (const part of ["The organiser has confirmed your booking.", "GYG-1", "Morning tour", "In English", "11 Feb 2027 09:30", "Meet at the main entrance."]) expect(renderText(confirmation!)).toContain(part);
    await check(booking({ voucher, experienceSnapshot }));
    for (const _ of [1, 2]) await check();
    app.advance(24 * 60);
    const [ready, ...more] = await mail();
    expect([ready!.subject, more.length]).toEqual(["Your tickets are ready", 0]);
    expect(renderText(ready!)).not.toMatch(/SECRET|secret-ticket/);
  });

  it("shows the tickets to their owner alone, and keeps them nowhere", async () => {
    const checkout = await booked(booking({ voucher, experienceSnapshot }));
    await check();
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/voucher`;
    const { status, body, headers } = await app.send("GET", path) as any;
    expect([status, body]).toEqual([200, { reference: "GYG-TICKET", ticketUrl: "https://tickets.example.com/secret-ticket", codes: [{ label: "Adult", type: "QR_CODE", code: "SECRET-CODE" }], meetingPoint: ["Gate 2"], instructions: [], itemsToBring: ["Shoes"], notAllowed: ["Bags"], phone: "+33100000000", email: null }]);
    if (headers) expect(new Headers(headers).get("cache-control")).toBe("private, no-store");
    app.supplier.reply(routes.read, { data: booking({ voucher: { ...voucher, ticketUrl: "http://plain.example.com", supplierEmergencyEmail: "help@example.com", supplierEmergencyPhoneNumber: undefined, bookingReference: undefined, supplierBookingCodes: [{ code: "X" }] }, experienceSnapshot: { customerInstructions: { additionalInformation: ["Come early"] } } }) });
    const bare = (await app.ok("GET", path));
    expect(bare.ticketUrl).toBeNull();
    expectSchema(schemaOf("GET", "/checkouts/{checkoutId}/components/{componentId}/voucher"), [body, bare], "voucher");
    expect((await app.everyone.as(`customer-${randomUUID()}`).send("GET", path)).status).toBe(404);
    app.supplier.fail(routes.read);
    expect((await app.send("GET", path)).status).toBe(502);
    for (const table of ["booking.booking_versions", "booking.component_bookings", "booking.notification_outbox"]) expect(await database.db.query(`select 1 from ${table} t where t::text ~ 'SECRET-CODE|secret-ticket'`), table).toEqual([]);
  });

  it("asks again when what happens there has changed, also at the same price", async () => {
    const checkout = await accepted();
    const facts = async () => (await app.get(checkout)).currentRevision.components[0].experience;
    const ages = (minAge: number) => app.supplier.reply(routes.dates, { data: { participantsRange: { min: 1, max: 6 }, availableDates: [{ date: "2027-02-11" }], categories: [{ ticketCategory: "adult", name: "Adult", ageRange: { min: minAge, max: 99 } }] } });
    for (const [change, shown] of [
      [() => price(101.25, startsAt, { duration: 3 }), { duration: 180 }],
      [() => app.supplier.reply(routes.details, { data: { ...tour, placeDetails: "Meet at the back door." } }), { meetingPoint: "Meet at the back door." }],
      [() => ages(21), { participants: [{ minAge: 21 }] }],
    ] as const) {
      change();
      const { status, body } = await pay(checkout);
      expect([status, body.code], JSON.stringify(shown)).toEqual([409, "price_acceptance_required"]);
      expect(await facts()).toMatchObject(shown);
      await app.accept(await app.get(checkout));
    }
    expect(app.supplier.count(routes.hold)).toBe(0);
    expect((await pay(checkout)).status).toBe(200);
  });

  it("says so when the meeting point moves, and not when it is only written another way", async () => {
    const at = (instructions: string) => booking({ experienceSnapshot: { ...experienceSnapshot, fulfilment: { meetingPoint: { instructions } } } });
    const checkout = await booked();
    await check();
    app.advance(20);
    await mail();
    // The first time that the booking names it is no move.
    await check(at("Gate 2"));
    await check(at(" Gate   2 "));
    app.advance(24 * 60);
    expect([(await component(checkout)).itinerary, await mail()]).toEqual([null, []]);
    await check(at("Gate 5"));
    expect((await component(checkout)).itinerary.experience).toMatchObject({ meetingPoint: "Gate 5", startsAt });
    app.advance(24 * 60);
    const [change] = await mail();
    for (const part of ["The meeting point has changed.", "Gate 2", "Gate 5"]) expect(renderText(change!)).toContain(part);
  });

  it("moves by as much as the supplier's own time moves, and says so", async () => {
    // The supplier writes UTC here: 08:30 is 09:30 in Paris.
    const checkout = await booked(booking({ dateTime: "2027-02-11T08:30:00Z" }));
    await check();
    expect([(await component(checkout)).itinerary, await reasons()]).toEqual([null, []]);
    app.advance(20);
    await mail();
    await check(booking({ dateTime: "2027-02-11T10:30:00Z" }));
    expect((await component(checkout)).itinerary.experience).toMatchObject({ startsAt: "2027-02-11T11:30:00", startsAtZoned: "2027-02-11T11:30:00+01:00" });
    app.advance(24 * 60);
    const [change] = await mail();
    expect(change!.subject).toBe("Your booking has changed");
    for (const part of ["The start time has changed.", "11 Feb 2027 11:30"]) expect(renderText(change!)).toContain(part);
  });

  it("asks staff when the first time fits neither reading", async () => {
    await booked(booking({ dateTime: "2027-02-11T17:00:00Z" }));
    await check();
    expect(await reasons()).toContain("experience_time_differs");
  });

  it("is cancelled only when the customer agrees to the estimate, and refunds what the supplier says", async () => {
    const checkout = await booked();
    await check();
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`;
    app.supplier.reply(routes.preview, { data: { cancellable: true, policy: { cancellationFee: 1.25, refundAmount: 100, currency: "AUD", estimateConfidence: "high" } } });
    const quote = await app.ok("GET", `${path}-quote`);
    expect(quote).toMatchObject({ canCancel: true, isEstimate: true, refundAmount: 100, cancellationFee: 1.25 });
    app.supplier.reply(routes.cancel, { data: booking({ status: "CANCELLATION_REQUESTED", cancellationRequestedAt: "2026-12-28T08:00:00Z" }) });
    const asked = await app.send("POST", path, { acceptedRefundAmount: quote.refundAmount });
    expect(asked.status, JSON.stringify(asked.body)).toBeLessThan(300);
    expect(app.supplier.count(routes.cancel)).toBe(1);
    expect(app.supplier.last(routes.cancel).body ?? null).toBeNull();
    await check(booking({ status: "CANCELLATION_REQUESTED", cancellationRequestedAt: "2026-12-28T08:00:00Z" }));
    expect((await component(checkout)).status).not.toBe("Cancelled");
    await check(booking({ status: "CANCELLED" }));
    expect((await component(checkout)).status).toBe("Cancelled");
    app.advance(25 * 60);
    await check(booking({ status: "CANCELLED", refund: { refundAmount: 60, cancellationFee: 41.25, currency: "AUD", refundType: "partial" } }));
    expect(await database.db.query("select amount::float8 as amount, is_estimate from booking.refunds where component_booking_id = $1", [checkout.componentId])).toEqual([{ amount: 60, is_estimate: false }]);
  });

  it("cannot be cancelled when the supplier says so, and is not given up when the answer is unclear", async () => {
    const checkout = await booked();
    await check();
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation-quote`;
    app.supplier.reply(routes.preview, { data: { cancellable: false } });
    expect(await app.ok("GET", path)).toMatchObject({ canCancel: false });
    app.supplier.reply(routes.preview, { error: { code: 75003 } }, 400);
    expect(await app.ok("GET", path)).toMatchObject({ canCancel: false });
    app.supplier.reply(routes.preview, { error: { code: 75099 } }, 500);
    expect((await app.send("GET", path)).status).toBe(502);
  });

  it("cannot be booked while it is off, or without terms, or when it is sold out", async () => {
    const offerId = async () => (await times()).options[0]?.slots[0]?.offerId ?? null;
    expect(await offerId()).not.toBeNull();
    price(null);
    expect(await offerId()).toBeNull();
    price(50);
    app.supplier.reply(routes.details, { data: { ...tour, cancellationPolicy: undefined } });
    expect(await offerId()).toBeNull();
  });

  describe("a message from the organiser", () => {
    const message = (more: object = {}, supplierMessage: object = {}) => ({
      messageId: `msg-${id}`, bookingId: id, contactEmail: "guest-address@example.com", contactLastName: "GuestSurname",
      supplierMessage: { senderName: "Kayak Ops", senderEmail: "ops@example.com", subject: "New meeting point", messageText: "Meet at Pier 12.\nThe code is SECRET-GATE.", receivedAt: "2026-12-28T07:00:00Z", attachments: [], ...supplierMessage }, ...more,
    });
    let events = 0;
    const receive = async (response: unknown, name = "experience.supplier.message") => {
      const { status } = await testClient(database.db, { ...app.services, webhooks: { ...testServices(database.db).webhooks, liteApiSecrets: ["secret"] } }).send("POST", "/webhooks/liteapi/sandbox", { event_id: `evt-${id}-${++events}`, event_name: name, sandbox: true, request: "{}", response: typeof response === "string" ? response : JSON.stringify(response) }, { authorization: "secret" });
      await processEvents(app.services);
      return status;
    };
    const path = (checkout: JourneyCheckout) => `/checkouts/${checkout.id}/components/${checkout.componentId}/messages`;
    const ready = async () => {
      const checkout = await booked();
      await check();
      app.advance(20);
      await mail();
      return checkout;
    };

    it("is kept for as long as the trip now lasts", async () => {
      await ready();
      await receive(message());
      await check(booking({ dateTime: "2027-02-20T09:30:00Z" }));
      expect(await database.db.query("select trip_ends_on::text as day from booking.organiser_messages")).toEqual([{ day: "2027-02-20" }]);
    });

    it("reaches the customer once, and is kept only encrypted", async () => {
      const checkout = await ready();
      expect(await app.ok("GET", path(checkout))).toEqual({ messages: [] });
      for (const _ of [1, 2]) expect(await receive(message())).toBe(202);
      const { messages } = await app.ok("GET", path(checkout));
      expect(messages).toEqual([{ messageId: expect.any(String), sender: "Kayak Ops", subject: "New meeting point", text: ["Meet at Pier 12.", "The code is SECRET-GATE."], hasFiles: false, receivedAt: "2026-12-28T07:00:00.000Z" }]);
      expectSchema(schemaOf("GET", "/checkouts/{checkoutId}/components/{componentId}/messages"), [{ messages: [...messages, { ...messages[0], sender: null, subject: null, hasFiles: true }] }], "messages");
      expect((await app.everyone.as(`customer-${randomUUID()}`).send("GET", path(checkout))).status).toBe(404);
      const [told, ...others] = await mail();
      expect([told!.subject, others.length]).toEqual(["A message about your activity", 0]);
      expect(renderText(told!)).not.toMatch(/SECRET|Pier/);
      for (const table of ["booking.webhook_inbox", "booking.organiser_messages", "booking.notification_outbox", "booking.operational_cases"]) {
        expect(await database.db.query(`select 1 from ${table} t where t::text ~ 'SECRET-GATE|Pier 12|GuestSurname|guest-address|ops@example'`), table).toEqual([]);
      }
      expect(await reasons()).toEqual([]);
      expect((await getBooking(database.db, checkout.id))!.components[0]!.organiserMessages).toEqual([{ receivedAt: new Date("2026-12-28T07:00:00Z"), files: 0 }]);
    });

    it("has staff get its files, however large they are", async () => {
      const checkout = await ready();
      const files = { attachments: [{ filename: "map.png", mimeType: "image/png", size: 400_000, data: "SECRETFILE".repeat(40_000) }] };
      expect(await receive(message({}, files))).toBe(202);
      expect(await receive(message({}, files), "experience.book.confirmed")).toBe(413);
      expect([(await app.ok("GET", path(checkout))).messages[0].hasFiles, await reasons()]).toEqual([true, ["organiser_sent_files"]]);
      expect(await database.db.query("select 1 from booking.webhook_inbox where raw_body like '%SECRETFILE%'")).toEqual([]);
    });

    it("that cannot be read goes to staff without its text", async () => {
      await ready();
      await receive("SECRET-GATE {");
      await receive(message({ messageId: undefined }));
      expect((await reasons()).sort()).toEqual(["organiser_message_unreadable", "webhook_booking_reference_missing"]);
      expect(await database.db.query("select 1 from booking.webhook_inbox where raw_body like '%SECRET-GATE%'")).toEqual([]);
    });

    it("is deleted 30 days after the trip", async () => {
      const checkout = await ready();
      await receive(message());
      const left = async (at: string) => {
        await sweepRetention({ db: database.db, now: () => new Date(at), files: testServices(database.db).files });
        return (await app.ok("GET", path(checkout))).messages.length;
      };
      // Nothing of it stays anywhere else, where it would be kept for longer.
      const copies = () => database.db.query("select 1 from booking.webhook_inbox where event_name = 'experience.supplier.message' and raw_body <> ''");
      expect(await copies()).toEqual([]);
      const holdId = randomUUID();
      await database.db.run("insert into retention.legal_holds (id, matter_reference, reason, authorized_owner_subject, created_at_utc, review_by_utc) values ($1, 'M-1', 'x', 'x', now(), '2028-01-01')", [holdId]);
      await database.db.run("insert into retention.legal_hold_scopes (id, legal_hold_id, record_class, component_booking_id) values ($1, $2, 'WebhookPayloadBody', $3)", [randomUUID(), holdId, checkout.componentId]);
      expect([await left("2027-03-12T00:00:00Z"), await left("2027-03-15T00:00:00Z")]).toEqual([1, 1]);
      await database.db.run("update retention.legal_holds set released_at_utc = now() where id = $1", [holdId]);
      expect(await left("2027-03-15T00:00:00Z")).toBe(0);
    });
  });

  it("has a ticket for the age of each person", () => {
    const ticket = (category: string, count: number, minAge: number | null, maxAge: number | null) => ({ category, name: category, count, minAge, maxAge });
    const person = (travellerId: string, ageAtTravel: number | null, isMinor = ageAtTravel !== null && ageAtTravel < 18) => ({ travellerId, ageAtTravel, isMinor });
    const [adult, child, senior, any] = [ticket("adult", 1, 18, 99), ticket("child", 1, 4, 17), ticket("senior", 1, 65, 99), ticket("student", 1, null, null)];
    expect(seatPeople([adult, child], [person("c", 9), person("a", null)])).toEqual(["a", "c"]);
    // The one person who fits the narrower ticket gets it.
    expect(seatPeople([adult, senior], [person("old", 70), person("a", 30)])).toEqual(["a", "old"]);
    expect(seatPeople([adult, child], [person("a", 30), person("b", 30)])).toBeNull();
    expect(seatPeople([adult], [person("a", 30), person("b", 30)])).toBeNull();
    expect([seatPeople([child], [person("c", null, true)]), seatPeople([any], [person("c", null, true)]), seatPeople([child], [person("a", null)])]).toEqual([null, ["c"], null]);
  });

  it("reads the supplier's time there or in UTC, and nothing else", () => {
    const facts = { product: "Experience", title: "T", option: "", startsAt, startsAtZoned: `${startsAt}+01:00`, country: "FR", duration: null, meetingPoint: null } as unknown as ExperienceFacts;
    const said = (time: string | null) => ({ title: null, option: null, said: time, meetingPoint: null, hasVoucher: false });
    expect([startsAt, "2027-02-11T08:30:00", null, "2027-02-11T10:30:00"].map((time) => isAsAccepted(facts, said(time)))).toEqual([true, true, true, false]);
    expect(isAsAccepted({ ...facts, startsAtZoned: null }, said("2027-02-11T01:00:00"))).toBe(true);
    const first = placeExperience(facts, null, said("2027-02-11T08:30:00"));
    // Past the end of winter time there, the clock moves by what the supplier says and the offset follows.
    expect(placeExperience(facts, first, said("2027-04-01T08:30:00"))).toMatchObject({ startsAt: "2027-04-01T09:30:00", startsAtZoned: "2027-04-01T09:30:00+02:00" });
    expect(placeExperience(facts, first, said(null))).toEqual(first);
    const { earliest, latest } = startsBetween({ startsAt, country: "FR" });
    expect([earliest, latest].map((time) => time.toISOString())).toEqual(["2027-02-11T08:30:00.000Z", "2027-02-11T08:30:00.000Z"]);
  });

  it("is paid by the customer in every request that could cost something", () => {
    const post = (path: string, body: unknown) => () => requireCustomerFunded("LiteAPI", "x", "POST", path, body);
    const person = { firstName: "A", lastName: "B", email: "a@b.co", phoneNumber: "+1" };
    const good = { prebookId: "p", billing: person, traveler: person, payment: { method: "TRANSACTION_ID", transactionId: "t" } };
    expect(post("experiences/bookings", good)).not.toThrow();
    for (const bad of [{ ...good, payment: { method: "CREDIT" } }, { ...good, payment: undefined }, { ...good, billing: { ...person, card: "4242" } }, { ...good, billing: undefined }]) expect(post("experiences/bookings", bad)).toThrow();
    expect(post("experiences/tours/1/prebooks", { usePaymentSdk: true })).not.toThrow();
    for (const bad of [{}, { usePaymentSdk: false }, { usePaymentSdk: true, payment: { method: "CREDIT" } }]) expect(post("experiences/tours/1/prebooks", bad)).toThrow();
    expect(post("experiences/bookings/EXP1/cancel", undefined)).not.toThrow();
    expect(post("experiences/bookings/EXP1/cancel", { fee: 1 })).toThrow();
    for (const path of ["experiences/bookings/EXP1", "experiences/bookings/EXP1/cancel-preview"]) expect(() => requireApprovedRead("LiteAPI", "x", path)).not.toThrow();
  });
});
