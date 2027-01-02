import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { type CustomerMessage, deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderText } from "../src/email/layout.ts";
import { processEvents } from "../src/webhooks/inbox.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

for (const level of ["info", "warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});

const route = "/v3.0/flights/bookings/flight-booking-1";
const aud = (amount: number) => ({ display: { amount, currency: "AUD" } });

describe("a flight that the customer cancels", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const sent: CustomerMessage[] = [];
  let events = 0;
  const { booking: standard } = JSON.parse(recording("flight-booking")).data[0];
  const answer = (status: string, change: object = {}) => app.supplier.reply(`GET ${route}`, { data: [{ booking: { ...standard, status, ...change } }] });
  const final = (refund: number, fee: number, currency = "AUD") => ({ cancellation: { refund_amount: refund, cancellation_fee: fee, currency, refund_type: "partial" } });
  const offer = (refund: number, change: object = {}) => app.supplier.reply(`GET ${route}/cancellations`, {
    data: [{ confidence: "confirmed", isRefundable: true, isVoidable: false, refund: aud(refund), penalty: aud(Math.round(11_936 - refund * 100) / 100), destination: "original_payment", ...change }],
  });
  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  const deliver = async () => {
    await deliverCustomerMessages({ ...app.services, sendCustomerMessage: async (message) => { sent.push(message); return { sent: true, reference: "x" }; } });
    return sent.splice(0);
  };
  const written = async (message: CustomerMessage) => {
    const emails: Email[] = [];
    await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt", roles) values ($1, 'x', $2, true, now(), now(), '') on conflict do nothing`, [app.subject, `${app.subject}@example.com`]);
    await customerMessageSender(async (email) => { emails.push(email); return { sent: true, reference: "x" }; }, database.db, "https://app.example.test")(message);
    return [emails[0]!.subject, renderText(emails[0]!)].join("\n");
  };
  const event = async (response: object, id = `evt-${++events}`) => {
    await testClient(database.db, { ...app.services, webhooks: { ...testServices(database.db).webhooks, liteApiSecrets: ["secret"] } }).send("POST", "/webhooks/liteapi/sandbox",
      { event_id: id, event_name: "flight.book.cancelled", sandbox: true, request: "{}", response: JSON.stringify({ bookingId: "flight-booking-1", ...response }) }, { authorization: "secret" });
    await processEvents(app.services);
    await checkBookings(app.services);
  };
  const path = () => `/checkouts/${checkout.id}/components/${checkout.componentId}`;
  const quote = () => app.ok("GET", `${path()}/cancellation-quote`);
  const cancel = (acceptedRefundAmount: number | null = 90.8) => app.send("POST", `${path()}/cancellation`, { acceptedRefundAmount });
  const refund = async () => (await app.get(checkout)).components[0].refund;
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where resolved_at is null order by reason")).map(({ reason }) => reason);
  const due = async () => (await database.db.one<{ due_at: Date | null }>("select due_at from booking.reconciliation_work"))!.due_at;
  const templates = (messages: CustomerMessage[]) => messages.map(({ template }) => template);

  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.webhook_inbox cascade");
    sent.length = 0;
    app = startJourney(database.db);
    app.supplier.reply("POST /v3.0/flights/bookings/", { data: [{ booking: { ...standard, status: "CONFIRMED" } }] });
    app.supplier.reply(`POST ${route}/cancellations`, { data: [{}] });
    answer("CONFIRMED");
    offer(90.8);
    checkout = await app.acceptOffer(false);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    await check();
    app.advance(1);
    expect(templates(await deliver())).toEqual(["booking-confirmed-v1"]);
  });
  /** Asked, and final at the supplier at once. */
  const cancelled = async (change: object = {}) => {
    answer("CANCELLED_WITH_CHARGES", change);
    expect((await cancel()).status).toBe(200);
  };

  it("is only ever quoted as an estimate, with what Nuitée may charge", async () => {
    const some = await quote();
    expect(some).toEqual({ canCancel: true, isEstimate: true, refundAmount: 90.8, cancellationFee: 28.56, currency: "AUD", reasonCode: null, isAirlineChange: false, serviceFee: { amount: 25, currency: "EUR" } });
    offer(119.36, { isVoidable: true });
    expect(await quote()).toMatchObject({ isEstimate: true, refundAmount: 119.36, cancellationFee: 0, serviceFee: null });
    offer(0, { confidence: "unknown", refund: null, penalty: null });
    const unknown = await quote();
    expect(unknown).toMatchObject({ refundAmount: null, cancellationFee: null, serviceFee: { amount: 25 } });
    offer(90.8, { destination: "voucher" });
    const voucher = await quote();
    expect(voucher).toMatchObject({ canCancel: false, reasonCode: "refund_as_voucher", serviceFee: null });
    expect((await cancel()).body.code).toBe("refund_as_voucher");
    expect(app.supplier.count(`POST ${route}/cancellations`)).toBe(0);
    const { pointsReturned: _, ...properties } = schemas["CancellationQuoteResponse"]!.properties!;
    expectSchema({ ...schemas["CancellationQuoteResponse"]!, properties }, [some, unknown, voucher], "quote");
  });

  it("is told apart from a change of the airline's", async () => {
    const [segment] = standard.journey.segments;
    answer("CONFIRMED", { journey: { segments: [{ ...segment, departureTime: "2027-02-12T07:00:00", arrivalTime: "2027-02-12T08:30:00" }] } });
    await check();
    expect(await quote()).toMatchObject({ isAirlineChange: true, serviceFee: null });
  });

  it("is not cancelled for an old quote", async () => {
    offer(70);
    expect((await cancel(90.8)).body.code).toBe("cancellation_quote_changed");
    app.supplier.reply(`GET ${route}/cancellations`, { error: { code: 59_099, description: "Failed to retrieve cancellation quote" } }, 500);
    expect((await cancel(70)).status).toBe(502);
    expect(app.supplier.count(`POST ${route}/cancellations`)).toBe(0);
  });

  it("is refunded what the airline decides, not what was quoted", async () => {
    await cancelled(final(62.4, 56.96));
    expect(await refund()).toMatchObject({ amount: 90.8, isEstimate: true });
    await checkBookings(app.services);
    expect(await refund()).toMatchObject({ amount: 62.4, fee: 56.96, currency: "AUD", isEstimate: false });
    expect(await cases()).toEqual(["final_refund_below_quote"]);
    const messages = await deliver();
    expect(templates(messages)).toEqual(["booking-cancelled-v1"]);
    const text = await written(messages[0]!);
    expect(text).toContain("AUD 62.40");
    expect(text).not.toContain("90.80");
    await check();
    expect(await deliver()).toEqual([]);
    expect(await due()).toBeNull();
  });

  it("is asked about daily until the airline decides, and the customer hears of it once", async () => {
    await cancelled(final(0, 0));
    await checkBookings(app.services);
    expect(templates(await deliver())).toEqual(["booking-cancelled-v1"]);
    expect(await refund()).toMatchObject({ amount: 90.8, isEstimate: true });
    expect((await due())!.getTime() - app.services.now().getTime()).toBe(24 * 60 * 60_000);
    answer("CANCELLED_WITH_CHARGES", final(0, 119.36));
    for (const id of ["a", "a", "b"]) await event({ status: "CANCELLED_WITH_CHARGES", refund_amount: 5000, cancellation_fee: 0, currency: "AUD" }, id);
    expect(await database.db.one("select amount, fee, is_estimate from booking.refunds")).toMatchObject({ amount: 0, fee: 119.36, is_estimate: false });
    const messages = await deliver();
    expect(templates(messages)).toEqual(["refund-known-v1"]);
    expect(await written(messages[0]!)).toMatch(/^Your refund amount is known\n[\s\S]*does not refund anything/);
  });

  it("is asked about until the airline decides, also once staff have paid the estimate", async () => {
    await cancelled(final(0, 0));
    await checkBookings(app.services);
    expect(await payRefund(app.services, checkout.id, checkout.componentId, 90.8, "staff-1")).toBeNull();
    await check();
    expect((await due())!.getTime() - app.services.now().getTime()).toBe(24 * 60 * 60_000);
    answer("CANCELLED_WITH_CHARGES", final(62.4, 56.96));
    app.advance(24 * 60);
    await checkBookings(app.services);
    expect(await cases()).toEqual(["final_refund_differs_from_paid"]);
    expect(await refund()).toMatchObject({ paidAmount: 90.8 });
    expect(await due()).toBeNull();
  });

  it("is given up on after a month without a decision", async () => {
    await cancelled();
    app.advance(30 * 24 * 60);
    await check();
    expect(await due()).toBeNull();
  });

  it("has corrected amounts sent again, until the refund is paid", async () => {
    await cancelled(final(62.4, 56.96));
    await checkBookings(app.services);
    await deliver();
    answer("CANCELLED", final(119.36, 0));
    await event({ status: "CANCELLED" });
    const messages = await deliver();
    expect(templates(messages)).toEqual(["refund-known-v1"]);
    expect(await written(messages[0]!)).toContain("Refund: AUD 119.36");
    expect(await payRefund(app.services, checkout.id, checkout.componentId, 119.36, "staff-1")).toBeNull();
    await deliver();
    await event({ status: "CANCELLED" });
    expect(await cases()).toEqual(["final_refund_below_quote"]);
    answer("CANCELLED_WITH_CHARGES", final(100, 19.36));
    await event({ status: "CANCELLED_WITH_CHARGES" });
    expect(await refund()).toMatchObject({ amount: 119.36, paidAmount: 119.36 });
    expect(await cases()).toEqual(["final_refund_below_quote", "final_refund_differs_from_paid"]);
    expect(await deliver()).toEqual([]);
  });

  it("has staff look when the money goes somewhere else", async () => {
    app.supplier.reply(`POST ${route}/cancellations`, { data: [{ bookingId: "flight-booking-1", status: "CONFIRMED", destination: "voucher" }] });
    expect((await cancel()).status).toBe(202);
    expect(await cases()).toEqual(["refund_paid_elsewhere"]);
    answer("CANCELLED", final(119.36, 0));
    await event({ status: "CANCELLED", destination: "voucher" });
    expect(await cases()).toEqual(["refund_paid_elsewhere"]);
  });

  it("counts as asked for when only the answer was lost", async () => {
    app.supplier.fail(`POST ${route}/cancellations`);
    expect((await cancel()).status).toBe(502);
    const request = async () => (await database.db.one<{ at: string | null }>("select cancellation_request ->> 'acceptedAt' as at from booking.component_bookings"))!.at;
    // An earlier request's time says nothing of this one.
    answer("CONFIRMED", { cancelIntentAt: "2026-12-01T00:00:00Z" });
    await check();
    expect(await request()).toBeNull();
    answer("CONFIRMED", { cancelIntentAt: app.services.now().toISOString() });
    await check();
    await check();
    expect(await request()).toBe(app.services.now().toISOString());
    expect(templates(await deliver())).toEqual(["cancellation-requested-v1"]);
  });

  it("gets what the airline refunds when that cancels the flight itself", async () => {
    answer("CANCELLED", final(119.36, 0));
    await event({ status: "CANCELLED" });
    expect(await refund()).toMatchObject({ amount: 119.36, fee: 0, isEstimate: false });
    app.advance(12 * 60);
    expect(templates(await deliver()).toSorted()).toEqual(["booking-change-v1", "refund-known-v1"]);
  });

  it("belongs to its customer", async () => {
    const other = app.everyone.as(`other-${randomUUID()}`);
    expect((await other.send("GET", `${path()}/cancellation-quote`)).status).toBe(404);
  });
});
