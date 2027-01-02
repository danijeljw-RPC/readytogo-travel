import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { type CustomerMessage, deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { airlineReferencesOf } from "../src/booking/tickets.ts";
import { getBooking } from "../src/booking/views.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderText } from "../src/email/layout.ts";
import { processEvents } from "../src/webhooks/inbox.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error", "log"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

describe("the references in a booking", () => {
  it("are read once each, and only when whole", () => {
    expect(airlineReferencesOf({ airlineLocators: [
      { airlineCode: "sq", airlinePnr: " zz99yy " }, { airlineCode: "JQ", airlinePnr: "AB12CD" }, { airlineCode: "JQ", airlinePnr: "AB12CD" }, { airlineCode: "QF" }, { airlinePnr: "LOST" }, null,
    ] })).toEqual([{ airline: "JQ", reference: "AB12CD" }, { airline: "SQ", reference: "ZZ99YY" }]);
    expect(airlineReferencesOf({})).toEqual([]);
  });
});

describe("a flight after it is booked", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const sent: CustomerMessage[] = [];
  const emails: Email[] = [];
  let events = 0;
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.webhook_inbox cascade");
    for (const log of logs) log.mockClear();
    [sent.length, emails.length] = [0, 0];
    app = startJourney(database.db);
  });

  const { booking: standard } = JSON.parse(recording("flight-booking")).data[0];
  const [out] = standard.journey.segments;
  const home = { ...out, originCode: "AVV", destinationCode: "SYD", departureTime: "2027-02-13T09:00:00", arrivalTime: "2027-02-13T10:30:00", carrier: { marketingCode: "SQ", marketingName: "Singapore Airlines", operatingCode: "SQ" }, flight: { marketingNumber: "22" } };
  const locators = [{ airlineCode: "JQ", airlinePnr: "AB12CD" }];
  const answer = (change: object = {}) => app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1", { data: [{ booking: { ...standard, status: "CONFIRMED", ...change } }] });
  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  const deliver = async () => {
    await deliverCustomerMessages({ ...app.services, sendCustomerMessage: async (message) => { sent.push(message); return { sent: true, reference: "x" }; } });
    return sent.splice(0);
  };
  const later = () => { app.advance(12 * 60); return deliver(); };
  const written = async (message: CustomerMessage) => {
    await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt", roles) values ($1, 'x', $2, true, now(), now(), '') on conflict do nothing`, [app.subject, `${app.subject}@example.com`]);
    await customerMessageSender(async (email) => { emails.push(email); return { sent: true, reference: "x" }; }, database.db, "https://app.example.test")(message);
    return [emails.at(-1)!.subject, renderText(emails.at(-1)!)].join("\n");
  };
  const book = async () => {
    checkout = await app.acceptOffer(false);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
  };
  /** Booked, confirmed and told so. */
  const booked = async (change: object = {}) => {
    await book();
    answer(change);
    await check();
    app.advance(20);
    const messages = await deliver();
    expect(messages.map(({ template }) => template)).toEqual(["booking-confirmed-v1"]);
    return written(messages[0]!);
  };
  const event = async (name: string, response: object = {}, id = `evt-${++events}`) => {
    await testClient(database.db, { ...app.services, webhooks: { ...testServices(database.db).webhooks, liteApiSecrets: ["secret"] } }).send("POST", "/webhooks/liteapi/sandbox",
      { event_id: id, event_name: name, sandbox: true, request: "{}", response: JSON.stringify({ bookingId: "flight-booking-1", ...response }) }, { authorization: "secret" });
    await processEvents(app.services);
    await checkBookings(app.services);
  };
  const path = () => `/checkouts/${checkout.id}/components/${checkout.componentId}/ticket`;
  const ticket = () => app.ok("GET", path());
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where resolved_at is null order by reason")).map(({ reason }) => reason);
  const minutesUntilNext = async () => ((await database.db.one<{ due_at: Date }>("select due_at from booking.reconciliation_work"))!.due_at.getTime() - app.services.now().getTime()) / 60_000;

  it("has no reference while it waits for the airline, and says so", async () => {
    await book();
    answer({ status: "PENDING_CONFIRMATION", airlineLocators: undefined });
    await check();
    expect(await ticket()).toEqual({ bookingReference: null, airlineReferences: [], checkIns: [], ticketedAt: null, changes: [] });
    expect((await app.send("POST", `${path()}/email`, {})).body.code).toBe("itinerary_not_available");
    answer({ ticketData: { ticketedAt: "2026-12-28T09:30:00Z" } });
    await check();
    const samples = [await ticket()];
    expect(samples[0]).toEqual({ bookingReference: "TESTREF", airlineReferences: [{ airline: "JQ", reference: "AB12CD", flights: ["JQ613"], airlineName: null, manageUrl: null }], checkIns: [expect.objectContaining({ flight: "JQ613" })], ticketedAt: "2026-12-28T09:30:00.000Z", changes: [] });
    const [confirmation] = await deliver();
    expect(await written(confirmation!)).toMatch(/Your booking is confirmed[\s\S]*Airline reference, JQ: AB12CD[\s\S]*Booking reference: TESTREF/);
    expect((await getBooking(database.db, checkout.id))!.components[0]!.ticket).toEqual({ airlineReferences: [{ airline: "JQ", reference: "AB12CD" }], ticketedAt: "2026-12-28T09:30:00.000Z" });
  });

  it("has one for each airline", async () => {
    const text = await booked({ journey: { segments: [out, home] }, airlineLocators: [...locators, { airlineCode: "SQ", airlinePnr: "ZZ99YY" }] });
    for (const part of ["Airline reference, JQ: AB12CD", "Airline reference, SQ: ZZ99YY"]) expect(text).toContain(part);
    expect((await ticket()).airlineReferences).toMatchObject([{ airline: "JQ", reference: "AB12CD", flights: ["JQ613"] }, { airline: "SQ", reference: "ZZ99YY", flights: ["SQ22"] }]);
  });

  it("is confirmed without one after a while, and the customer hears of it once when it comes", async () => {
    await book();
    answer({ airlineLocators: undefined });
    await check();
    expect(await deliver()).toEqual([]);
    expect(await minutesUntilNext()).toBe(5);
    app.advance(20);
    const [confirmation] = await deliver();
    expect(await written(confirmation!)).not.toContain("Airline reference");
    answer();
    await check();
    await check();
    expect(await minutesUntilNext()).toBe(24 * 60);
    const messages = await later();
    expect(messages.map(({ template, payload }) => [template, payload])).toEqual([["ticket-news-v1", { isNew: true }]]);
    expect(await written(messages[0]!)).toMatch(/^Your airline reference\n[\s\S]*AB12CD/);
  });

  it("is asked about less often when no reference comes for a day", async () => {
    await book();
    answer({ airlineLocators: [] });
    await database.db.run("update booking.reconciliation_work set created_at = created_at - interval '1 day'");
    await check();
    expect(await minutesUntilNext()).toBe(24 * 60);
  });

  it("keeps the reference of an airline that an answer leaves out, until it flies no part of the trip", async () => {
    const both = { journey: { segments: [out, home] } };
    await booked({ ...both, airlineLocators: [...locators, { airlineCode: "SQ", airlinePnr: "ZZ99YY" }] });
    const now = async (change: object) => {
      answer(change);
      await check();
      return (await ticket()).airlineReferences.map(({ airline, reference }: any) => `${airline} ${reference}`);
    };
    expect(await now({ ...both, airlineLocators: [{ airlineCode: "JQ", airlinePnr: "NEW777" }] })).toEqual(["JQ NEW777", "SQ ZZ99YY"]);
    expect(await now({ ...both, airlineLocators: [{ airlineCode: "SQ", airlinePnr: "ZZ99YY" }] })).toEqual(["JQ NEW777", "SQ ZZ99YY"]);
    expect(await now({ airlineLocators: [{ airlineCode: "JQ", airlinePnr: "NEW777" }] })).toEqual(["JQ NEW777"]);
  });

  it("tells the customer of another reference, and keeps one that is left out of an answer", async () => {
    await booked();
    answer({ airlineLocators: undefined });
    await check();
    expect((await ticket()).airlineReferences).toHaveLength(1);
    answer({ airlineLocators: [{ airlineCode: "JQ", airlinePnr: "NEW777" }] });
    await check();
    const messages = await later();
    expect(messages.map(({ template, payload }) => [template, payload])).toEqual([["ticket-news-v1", { isNew: false }]]);
    expect(await written(messages[0]!)).toMatch(/has changed[\s\S]*NEW777/);
  });

  it("shows what the airline changed, tells of it once, and moves the reminder", async () => {
    await booked({ journey: { segments: [out, home] } });
    const due = () => database.db.one<{ not_before: Date }>("select not_before from booking.notification_outbox where template = 'booking-reminder-v1' and status = 'Pending'");
    const before = (await due())!.not_before;
    const moved = { ...out, departureTime: "2027-02-12T07:00:00", arrivalTime: "2027-02-12T08:30:00" };
    answer({ journey: { segments: [moved, home] } });
    for (const id of ["a", "a", "b"]) await event("flight.book.schedule_changed", {}, id);
    const messages = await deliver();
    expect(messages.map(({ template }) => template)).toEqual(["booking-change-v1"]);
    expect(await written(messages[0]!)).toContain("AB12CD");
    const { changes } = await ticket();
    expect(changes).toEqual([{
      observedAt: app.services.now().toISOString(),
      before: [{ flight: "JQ613", origin: "SYD", destination: "AVV", departure: "2027-02-11T21:45:00+11:00", arrival: "2027-02-11T23:15:00+11:00" }],
      after: [{ flight: "JQ613", origin: "SYD", destination: "AVV", departure: "2027-02-12T07:00:00+11:00", arrival: "2027-02-12T08:30:00+11:00" }],
    }]);
    expect((await due())!.not_before.getTime()).toBeGreaterThan(before.getTime());
    // An event that is late says nothing by itself: the booking is asked again.
    await event("flight.book.pending.confirmation");
    expect(await deliver()).toEqual([]);
    expect((await app.get(checkout)).components[0].status).toBe("Confirmed");
    expectSchema(schemas["Ticket"]!,
      [await ticket(), {
        bookingReference: null, airlineReferences: [{ airline: "JQ", reference: "AB12CD", flights: [], airlineName: "x", manageUrl: "https://x.example/a" }], ticketedAt: "2026-12-28T09:30:00.000Z", changes: [],
        checkIns: [{ flight: "JQ1", origin: "SYD", destination: "AVV", departure: "2027-02-11T21:45:00+11:00", airline: null, airlineName: "x", url: "https://x.example/b" }],
      }], "ticket");
  });

  it("has staff look when Nuitée reports a cancelled flight that the booking does not show", async () => {
    await booked();
    await event("flight.book.provider_notification", { providerNotification: { notificationType: "booking_modified" } });
    expect(await cases()).toEqual([]);
    for (const _ of [1, 2]) await event("flight.book.provider_notification", { providerNotification: { notificationType: "flight_cancellation", matchedReference: { type: "pnr", value: "AB12CD" } } });
    await event("flight.book.compensation", { compensationId: randomUUID(), amount: 110 });
    expect(await cases()).toEqual(["flight_cancellation_reported", "flight_compensation_reported"]);
  });

  it("sends the itinerary to the account's own address, and never calls it a ticket", async () => {
    await booked({ ticketData: { ticketedAt: "2026-12-28T09:30:00Z" } });
    for (const _ of [1, 2]) expect((await app.send("POST", `${path()}/email`, {})).status).toBe(204);
    const messages = await deliver();
    expect(messages.map(({ template }) => template)).toEqual(["itinerary-v1"]);
    const text = await written(messages[0]!);
    for (const part of ["Your itinerary", "It is not an airline ticket.", "AB12CD", "JQ613, SYD to AVV", "Ticket issued: 28 Dec 2026", "Marlowe Pemberton"]) expect(text).toContain(part);
    expect(emails.at(-1)!.to).toBe(`${app.subject}@example.com`);
    app.advance(11);
    await app.send("POST", `${path()}/email`, {});
    expect(await deliver()).toHaveLength(1);
  });

  it("belongs to its customer, and keeps references out of the logs", async () => {
    await booked();
    await ticket();
    const other = app.everyone.as(`other-${randomUUID()}`);
    for (const [method, address] of [["GET", path()], ["POST", `${path()}/email`]] as const) {
      expect((await other.send(method, address, method === "POST" ? {} : undefined, { "idempotency-key": randomUUID() })).status).toBe(404);
    }
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toMatch(/AB12CD|TESTREF/);
  });

  it("gives nothing to check in with once it is cancelled", async () => {
    await booked();
    answer({ status: "CANCELLED" });
    await check();
    expect(await ticket()).toMatchObject({ bookingReference: null, airlineReferences: [], ticketedAt: null });
    expect((await app.send("POST", `${path()}/email`, {})).status).toBe(409);
    expect((await later()).map(({ template }) => template)).toEqual(["booking-change-v1"]);
  });
});
