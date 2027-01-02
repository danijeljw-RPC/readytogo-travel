import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { type CustomerMessage, deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderText } from "../src/email/layout.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { getBooking } from "../src/booking/views.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { processEvents } from "../src/webhooks/inbox.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")];
for (const log of logs) log.mockImplementation(() => {});

const code = "Door code 4711";
const instructions = {
  idRequired: true, propertyContact: { email: "desk@example.com", phone: "+61 3 5550 0100", additionalPhones: ["+61 3 5550 0101"] }, hasCommunication: false,
  instructions: `<ul><li>${code}</li><li>Use the side entrance &amp; lift.</li></ul>`, arrivalTimeRequested: true, checkinSourceEventId: "1", updatedAt: "2026-12-28T09:00:00Z",
};

describe("a stay after it is booked", () => {
  const database = useDatabase();
  type App = ReturnType<typeof startJourney>;
  let [app, checkout] = [] as unknown as [App, JourneyCheckout];
  const turn = (feature: string, isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', $2, $3, case when $3 then 'x' end, case when $3 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), feature, isOn]);
  const sent: CustomerMessage[] = [];
  const emails: Email[] = [];
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.webhook_inbox cascade");
    await turn("Receipts", false);
    for (const log of logs) log.mockClear();
    [sent.length, emails.length] = [0, 0];
    app = startJourney(database.db);
  });

  const book = async () => {
    checkout = await app.acceptOffer(true);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
  };
  const standard = () => {
    const { data } = JSON.parse(recording("hotel-booking"));
    return { ...data, hotelConfirmationCode: "hotel-booking-1" };
  };
  const answer = (change: object = {}, reference = "hotel-booking-1") => app.supplier.reply(`GET /v3.0/bookings/${reference}`, { data: { ...standard(), ...change } });
  /** Booked, checked once and told so. */
  const booked = async () => {
    await book();
    answer();
    await check();
    app.advance(20);
    await deliver();
    expect(sent.splice(0).map(({ template }) => template)).toEqual(["booking-confirmed-v1"]);
  };
  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  const deliver = () => deliverCustomerMessages({ ...app.services, sendCustomerMessage: async (message) => { sent.push(message); return { sent: true, reference: "x" }; } });
  const later = async () => { app.advance(12 * 60); await deliver(); return sent.splice(0); };
  const written = async (message: CustomerMessage) => {
    await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt", roles) values ($1, 'x', $2, true, now(), now(), '') on conflict do nothing`, [app.subject, `${app.subject}@example.com`]);
    await customerMessageSender(async (email) => { emails.push(email); return { sent: true, reference: "x" }; }, database.db, "https://app.example.test")(message);
    return renderText(emails.at(-1)!);
  };
  let events = 0;
  const event = async (name: string, response: unknown, request: unknown = {}, id = `evt-${++events}`) => {
    const webhooks = { ...testServices(database.db).webhooks, liteApiSecrets: ["secret"] };
    return testClient(database.db, { ...app.services, webhooks }).send("POST", "/webhooks/liteapi/sandbox",
      { event_id: id, event_name: name, sandbox: true, request: JSON.stringify(request), response: JSON.stringify(response) }, { authorization: "secret" });
  };
  const handle = () => processEvents(app.services);
  const arrival = () => app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/arrival`);
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where resolved_at is null order by created_at, reason")).map(({ reason }) => reason);
  const staffPage = async () => (await createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff-1", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn)
    .request(`/staff/bookings/${checkout.id}`)).text();
  const staffSees = async () => (await getBooking(database.db, checkout.id))!.components[0]!.stay!;

  it("gets the hotel's number later, and the customer hears of it once", async () => {
    await booked();
    expect(await arrival()).toEqual({ confirmationNumber: null, notes: null, hasReceipt: false });
    answer({ hotelConfirmationCode: "48213077" });
    for (const id of ["a", "a", "b"]) await event("booking.book.hotelConfirmationNumber", { bookingId: "hotel-booking-1", hotelConfirmationCode: "48213077" }, {}, id);
    await handle();
    await checkBookings(app.services);
    await check();
    const messages = await later();
    expect(messages.map(({ template, payload }) => [template, payload])).toEqual([["stay-news-v1", { hasNumber: true, hasNotes: false }]]);
    const text = await written(messages[0]!);
    for (const part of ["Details for your stay", "The hotel has sent its confirmation number.", "48213077"]) expect([emails.at(-1)!.subject, text].join()).toContain(part);
    expect((await arrival()).confirmationNumber).toBe("48213077");
    expect((await staffSees()).hotelConfirmation).toBe("48213077");
  });

  it("knows the hotel's number of a booking that was checked before it was kept apart", async () => {
    await booked();
    answer({ hotelConfirmationCode: "48213077" });
    await check();
    // Written once and never changed, as older ones are.
    await database.db.transaction(async (tx) => {
      await tx.run("set local session_replication_role = replica");
      await tx.run("update booking.booking_versions set metadata_json = (metadata_json::jsonb #- '{trip,hotelConfirmation}')::text");
    });
    await check();
    expect([(await arrival()).confirmationNumber, (await staffSees()).hotelConfirmation]).toEqual(["48213077", "48213077"]);
  });

  it("says it all in the confirmation, when that has not been sent yet", async () => {
    await book();
    answer();
    await check();
    answer({ hotelConfirmationCode: "48213077", checkinInstructions: instructions });
    await check();
    const messages = await later();
    expect(messages.map(({ template }) => template)).toEqual(["booking-confirmed-v1"]);
    const text = await written(messages[0]!);
    expect(text).toContain("48213077");
    expect(text).toContain("The hotel has sent arrival instructions. Sign in to read them.");
    expect(text).not.toContain("4711");
  });

  it("keeps arrival instructions out of everything but the customer's own page", async () => {
    await booked();
    answer({ checkinInstructions: instructions });
    expect((await event("booking.checkinInstruction", instructions, "hotel-booking-1")).status).toBe(202);
    await handle();
    expect(await cases()).toEqual([]);
    await checkBookings(app.services);
    const messages = await later();
    expect(messages.map(({ template, payload }) => [template, payload])).toEqual([["stay-news-v1", { hasNumber: false, hasNotes: true }]]);
    expect(await written(messages[0]!)).not.toContain("4711");
    const shown = await arrival();
    expect(shown.notes).toEqual({
      instructions: [code, "Use the side entrance & lift."], needsId: true, contactFirst: false, tellArrivalTime: true, phones: ["+61 3 5550 0100", "+61 3 5550 0101"], email: "desk@example.com", changedAt: expect.any(String),
    });
    const everywhere = await database.db.query(
      `select to_jsonb(w)::text as row from booking.webhook_inbox w union all select to_jsonb(v)::text from booking.booking_versions v union all select to_jsonb(o)::text from booking.notification_outbox o
       union all select to_jsonb(n)::text from booking.arrival_notes n union all select to_jsonb(i)::text from booking.idempotency_records i`);
    expect(JSON.stringify([everywhere, await app.get(checkout), await getBooking(database.db, checkout.id), logs.map((log) => log.mock.calls)])).not.toMatch(/4711|side entrance/);
    expect((await staffSees()).arrivalNotesAt).toBeInstanceOf(Date);
    const stranger = await app.everyone.as("somebody-else").send("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/arrival`);
    expect(stranger.status).toBe(404);
  });

  it("keeps the newest instructions, and tells of them only when they say something else", async () => {
    await booked();
    answer({ checkinInstructions: instructions });
    await check();
    await later();
    answer({ checkinInstructions: { ...instructions, updatedAt: "2026-12-28T10:00:00Z", checkinSourceEventId: "2" } });
    await check();
    answer({ checkinInstructions: { ...instructions, instructions: "An old one", updatedAt: "2026-12-28T09:30:00Z" } });
    await check();
    answer({ checkinInstructions: { ...instructions, instructions: "", idRequired: false, arrivalTimeRequested: false } });
    await check();
    answer();
    await check();
    expect(await later()).toEqual([]);
    expect((await arrival()).notes.instructions).toEqual([code, "Use the side entrance & lift."]);
    answer({ checkinInstructions: { ...instructions, instructions: "<p>Door code 9</p>", updatedAt: "2026-12-29T10:00:00+10:00" } });
    await check();
    expect(await later()).toHaveLength(1);
    expect((await arrival()).notes.instructions).toEqual(["Door code 9"]);
  });

  it("forgets the instructions when the stay is cancelled, and a week after it ends", async () => {
    await booked();
    answer({ checkinInstructions: instructions });
    await check();
    const kept = () => database.db.query("select 1 from booking.arrival_notes");
    const sweep = (at: string) => sweepRetention({ db: database.db, now: () => new Date(at), files: testServices(database.db).files });
    await sweep("2027-02-19T00:00:00Z");
    expect(await kept()).toHaveLength(1);
    await sweep("2027-02-20T00:00:01Z");
    expect(await kept()).toHaveLength(0);
    await check();
    expect(await kept()).toHaveLength(1);
    answer({ status: "CANCELLED", checkinInstructions: instructions });
    await check();
    expect(await kept()).toHaveLength(0);
    expect(await arrival()).toEqual({ confirmationNumber: null, notes: null, hasReceipt: false });
  });

  it("keeps the instructions for as long as the stay now lasts, also when the supplier does not repeat them", async () => {
    await booked();
    answer({ checkinInstructions: instructions });
    await check();
    const endsOn = async () => (await database.db.one<{ day: string }>("select stay_ends_on::text as day from booking.arrival_notes"))?.day;
    for (const checkout of ["2027-02-20", "2027-02-12"]) {
      answer({ checkout });
      await check();
      expect(await endsOn()).toBe(checkout);
    }
    expect((await arrival()).notes.instructions).toContain(code);
  });

  it("forgets the instructions as soon as the customer cancels", async () => {
    await booked();
    const cancellationPolicies = { cancelPolicyInfos: [], refundableTag: "RFN" };
    answer({ checkinInstructions: instructions, cancellationPolicies });
    await check();
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    const { refundAmount } = await app.ok("GET", `${path}/cancellation-quote`);
    app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { bookingId: "hotel-booking-1", status: "CANCELLED" } });
    await app.ok("POST", `${path}/cancellation`, { acceptedRefundAmount: refundAmount });
    expect((await app.get(checkout)).components[0].status).toBe("Cancelled");
    expect(await database.db.query("select 1 from booking.arrival_notes")).toEqual([]);
  });

  it("keeps nothing that comes after the stay", async () => {
    await booked();
    app.advance(60 * 24 * 60);
    answer({ hotelConfirmationCode: "48213077", checkinInstructions: instructions });
    await check();
    expect(await database.db.query("select 1 from booking.arrival_notes")).toEqual([]);
    await deliver();
    expect(sent.filter(({ template }) => template === "stay-news-v1")).toEqual([]);
  });

  it("tells the customer and staff at once when the guest is moved, even if the booking no longer says why", async () => {
    await booked();
    answer({ hotel: { ...standard().hotel, hotelId: "lp2", name: "Harbour Inn" } });
    await event("booking.amendment.relocation", { bookingId: "hotel-booking-1", newHotel: "Harbour Inn" });
    await handle();
    await checkBookings(app.services);
    expect((await cases()).toSorted()).toEqual(["customer_action_required", "hotel_relocation_reported"]);
    await deliver();
    const [message] = sent;
    const text = await written(message!);
    for (const part of ["The hotel has changed.", "Hotel: Harbour Inn", "Reply to this email if you need help now"]) expect(text).toContain(part);
    expect(text).not.toMatch(/compensat|same standard|upgrade/i);
    expect((await app.get(checkout)).components[0].itinerary.title).toBe("Harbour Inn");
    expect((await event("booking.amendment.relocation", { bookingId: "hotel-booking-1" })).status).toBe(202);
    await handle();
    expect(await cases()).toHaveLength(2);
  });

  it.each([["says nothing", null], ["has older ones", { ...instructions, instructions: "Door code 9", updatedAt: "2026-12-27T09:00:00Z" }]])("forgets the old hotel's instructions when the guest is moved and the new one %s", async (_, checkinInstructions) => {
    await booked();
    answer({ checkinInstructions: instructions });
    await check();
    expect((await arrival()).notes.instructions).toContain(code);
    answer({ hotel: { ...standard().hotel, hotelId: "lp2", name: "Harbour Inn" }, ...(checkinInstructions ? { checkinInstructions } : {}) });
    await check();
    expect((await arrival()).notes?.instructions ?? null).toEqual(checkinInstructions ? ["Door code 9"] : null);
  });

  it("keeps what only the first answer says about a move while booking", async () => {
    const moved = { hotel: { ...standard().hotel, hotelId: "lp2", name: "Harbour Inn" } };
    app.supplier.reply("POST /v3.0/rates/book", { data: { ...standard(), ...moved, bookout: { fromHotelId: "lp3995e", hotelId: "lp2", hotelName: "Harbour Inn", distanceM: 412.4 } } });
    await book();
    answer(moved);
    await check();
    expect(await cases()).toEqual(["hotel_moved_when_booked"]);
    expect((await staffSees()).moves).toMatchObject([{ kind: "BookOut", hotelName: "Harbour Inn", distanceMetres: 412, toReference: "hotel-booking-1" }]);
    expect((await app.get(checkout)).components[0].itinerary.title).toBe("Harbour Inn");
    await deliver();
    const change = sent.find(({ template }) => template === "booking-change-v1")!;
    const text = await written(change);
    expect(text).toContain("The hotel has changed.");
    expect(text).toContain("Novotel Melbourne South Wharf");
  });

  describe("when the supplier replaces the booking", () => {
    const replaced = async (change: object = {}) => {
      const ours = app.supplier.last("POST /v3.0/rates/book")!.body.clientReference;
      answer({ bookingId: "new-1", hotelConfirmationCode: "", rebookFrom: "hotel-booking-1", clientReference: ours, ...change }, "new-1");
      await event("booking.rebook.rfn", { bookingId: "new-1" }, { bookingId: "hotel-booking-1" });
      await handle();
    };
    const reference = async () => (await database.db.one<{ reference: string }>("select provider_booking_reference as reference from booking.component_bookings"))!.reference;

    it("follows the new one, without booking or refunding anything", async () => {
      await booked();
      const before = app.supplier.calls.filter(({ route }) => !route.startsWith("GET")).length;
      await replaced();
      await checkBookings(app.services);
      expect(await reference()).toBe("new-1");
      expect(await cases()).toEqual(["booking_replaced_by_supplier"]);
      expect((await staffSees()).moves).toMatchObject([{ kind: "Replaced", fromReference: "hotel-booking-1", toReference: "new-1" }]);
      expect(app.supplier.calls.filter(({ route }) => !route.startsWith("GET"))).toHaveLength(before);
      const messages = await later();
      expect(messages.map(({ template }) => template)).toEqual(["stay-news-v1"]);
      expect(await written(messages[0]!)).toMatch(/Your booking reference has changed\.[\s\S]*new-1/);
      // The same event again, and one from before, change nothing more.
      await replaced();
      expect([await reference(), (await cases()).length]).toEqual(["new-1", 2]);
      // The customer can still cancel it.
      expect((await app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation-quote`)).canCancel).toBe(true);
    });

    it("shows and tells of the new hotel when the old booking was never checked", async () => {
      await book();
      // The confirmation waits no longer for a check that does not work.
      app.supplier.fail("GET /v3.0/bookings/hotel-booking-1");
      app.advance(20);
      await deliver();
      expect(sent.splice(0).map(({ template }) => template)).toEqual(["booking-confirmed-v1"]);
      await replaced({ hotel: { ...standard().hotel, hotelId: "lp2", name: "Harbour Inn" } });
      await check();
      expect((await app.get(checkout)).components[0].itinerary.title).toBe("Harbour Inn");
      const messages = await later();
      expect(messages.map(({ template }) => template)).toEqual(["booking-change-v1"]);
      const text = await written(messages[0]!);
      for (const part of ["The hotel has changed.", "Harbour Inn", "Novotel Melbourne South Wharf"]) expect(text).toContain(part);
      await check();
      expect(await later()).toEqual([]);
    });

    it("tells nobody of another hotel when the old booking was never checked and the new one is at the same", async () => {
      await book();
      await replaced({ hotel: { ...standard().hotel, name: "NOVOTEL Melbourne, South Wharf" } });
      await check();
      expect((await later()).map(({ template }) => template)).not.toContain("booking-change-v1");
    });

    it("keeps the accepted name of a hotel whose booking was replaced after a check, and never takes the old reference for the hotel's number", async () => {
      await booked();
      await replaced({ hotel: { ...standard().hotel, name: standard().hotel.name } });
      expect((await arrival()).confirmationNumber).toBeNull();
      await check();
      // Nothing to show in place of what was accepted.
      expect((await app.get(checkout)).components[0].itinerary).toBeNull();
    });

    it("forgets the instructions of the old hotel, and takes older ones of the new", async () => {
      await booked();
      answer({ checkinInstructions: instructions });
      await check();
      expect((await arrival()).notes.instructions).toContain(code);
      await replaced({ checkinInstructions: { ...instructions, instructions: "Door code 9", updatedAt: "2026-12-27T09:00:00Z" } });
      expect((await arrival()).notes).toBeNull();
      await checkBookings(app.services);
      expect((await arrival()).notes.instructions).toEqual(["Door code 9"]);
    });

    it("takes no answer about the old one for the new one", async () => {
      await booked();
      app.supplier.answer("GET /v3.0/bookings/hotel-booking-1", async () => {
        await replaced();
        return Response.json({ data: { ...standard(), status: "CANCELLED" } });
      });
      await check();
      expect(app.supplier.count("GET /v3.0/bookings/new-1")).toBeGreaterThan(1);
      expect((await app.get(checkout)).components[0].status).toBe("Confirmed");
      expect(await cases()).toEqual(["booking_replaced_by_supplier"]);
    });

    it("leaves a booking alone that the customer is cancelling", async () => {
      await booked();
      const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
      const { refundAmount } = await app.ok("GET", `${path}/cancellation-quote`);
      app.supplier.answer("PUT /v3.0/bookings/hotel-booking-1", async () => {
        await replaced();
        return Response.json({ data: { bookingId: "hotel-booking-1", status: "CANCELLED" } });
      });
      expect(await app.send("POST", `${path}/cancellation`, { acceptedRefundAmount: refundAmount })).toMatchObject({ status: 200 });
      expect(await reference()).toBe("hotel-booking-1");
      expect((await app.get(checkout)).components[0].status).toBe("Cancelled");
      expect(await cases()).toContain("replaced_booking_not_followed");
    });

    it("sends no cancellation for a booking that was replaced while the customer decided", async () => {
      await booked();
      const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
      const { refundAmount } = await app.ok("GET", `${path}/cancellation-quote`);
      let isReplaced = false;
      app.supplier.answer("GET /v3.0/bookings/hotel-booking-1", async () => {
        if (!isReplaced) { isReplaced = true; await replaced(); }
        return Response.json({ data: standard() });
      });
      expect(await app.send("POST", `${path}/cancellation`, { acceptedRefundAmount: refundAmount })).toMatchObject({ status: 409 });
      expect([await reference(), app.supplier.count("PUT /v3.0/bookings/hotel-booking-1")]).toEqual(["new-1", 0]);
      expect((await app.get(checkout)).components[0].status).toBe("Confirmed");
    });

    it.each([["is somebody else's", { clientReference: "another" }], ["replaces nothing of ours", { rebookFrom: "" }], ["never stood", { status: "FAILED" }], ["is not confirmed yet", { status: "PENDING" }], ["was cancelled with a charge", { status: "CANCELLED_WITH_CHARGES" }]])("asks staff when the new one %s", async (_, change) => {
      await booked();
      await replaced(change);
      expect(await reference()).toBe("hotel-booking-1");
      expect(await cases()).toEqual(["hotel_rebooking_reported"]);
    });

    it("asks again when the supplier does not answer, and leaves a cancelled booking alone", async () => {
      await booked();
      app.supplier.fail("GET /v3.0/bookings/new-1");
      await event("booking.rebook.nrfn", { bookingId: "new-1" });
      await handle();
      expect(await database.db.query("select status, error_code from booking.webhook_inbox")).toEqual([{ status: "Retrying", error_code: "webhook_supplier_unanswered" }]);
      answer({ status: "CANCELLED" });
      await check();
      answer({ bookingId: "new-1", rebookFrom: "hotel-booking-1" }, "new-1");
      app.advance(60);
      await handle();
      expect(await reference()).toBe("hotel-booking-1");
      expect(await cases()).toContain("replaced_booking_not_followed");
    });
  });

  it("reports refunds and compensation to staff, and promises the customer nothing", async () => {
    await booked();
    answer({ amountRefunded: 50, refundType: "partial" });
    await event("booking.refund", { bookingId: "hotel-booking-1" });
    await handle();
    await checkBookings(app.services);
    expect(await cases()).toEqual(["supplier_refund_reported"]);
    expect(await staffSees()).toMatchObject({ refunded: 50, currency: "AUD", refundType: "partial", compensationReason: null });
    await check();
    expect(await cases()).toHaveLength(1);
    answer({ amountRefunded: 50, refundType: "partial", compensationReason: "Self Relocation" });
    await event("booking.compensation", { bookingId: "hotel-booking-1", amount: 50 });
    await handle();
    await checkBookings(app.services);
    expect((await cases()).toSorted()).toEqual(["hotel_compensation_reported", "supplier_refund_reported"]);
    expect(await later()).toEqual([]);
    expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed", refund: null }] });
  });

  it("does not ask staff about the refund of a cancelled stay", async () => {
    await booked();
    answer({ status: "CANCELLED", amountRefunded: 734.81, refundType: "full" });
    await check();
    await database.db.run("truncate booking.operational_cases cascade");
    await event("booking.refund", { bookingId: "hotel-booking-1" });
    await handle();
    await checkBookings(app.services);
    expect(await cases()).toEqual([]);
    expect((await staffSees()).refunded).toBe(734.81);
  });

  it("asks daily after a cancellation until Nuitée says that it has refunded, and shows staff when and how much", async () => {
    await booked();
    answer({ status: "CANCELLED", paymentStatus: "succeeded", amountRefunded: 0 });
    await check();
    const isDue = async () => (await database.db.one<{ due: Date | null }>(`select due_at as due from booking.reconciliation_work where status = 'Pending'`))?.due ?? null;
    expect((await isDue())!.getTime() - app.services.now().getTime()).toBe(24 * 60 * 60_000);
    expect(await staffSees()).toMatchObject({ refunded: null, refundedAt: null, paymentStatus: null });
    expect(await staffPage()).not.toContain("Already refunded");
    answer({ status: "CANCELLED", paymentStatus: "refunded", amountRefunded: 734.81, refundedAt: "2026-12-28T10:00:00" });
    app.advance(24 * 60);
    await checkBookings(app.services);
    expect(await isDue()).toBeNull();
    expect(await staffSees()).toMatchObject({ refunded: 734.81, currency: "AUD", refundedAt: new Date("2026-12-28T10:00:00Z"), paymentStatus: "refunded" });
    const page = await staffPage();
    expect(page).toMatch(/Refund owed[\s\S]{0,200}Already refunded, says the supplier[\s\S]{0,40}734\.81 \(refunded\), 28 Dec 2026/);
  });

  it.each([["thirty days", false], ["staff have recorded the refund", true]] as const)("stops asking after %s", async (_, isRecorded) => {
    await booked();
    answer({ status: "CANCELLED" });
    await check();
    const pending = async () => (await database.db.query("select 1 from booking.reconciliation_work where status = 'Pending'")).length;
    expect(await pending()).toBe(1);
    if (isRecorded) expect(await payRefund(app.services, checkout.id, checkout.componentId, 734.81, "staff-1")).toBeNull();
    else app.advance(30 * 24 * 60);
    await check();
    expect(await pending()).toBe(0);
  });

  it("has a refund without an amount reported too", async () => {
    await booked();
    answer({ paymentStatus: "refunded", amountRefunded: null });
    await check();
    expect(await cases()).toEqual(["supplier_refund_reported"]);
    expect(await staffPage()).toContain("Amount not stated (refunded)");
  });

  describe("the receipt", () => {
    const path = () => `/checkouts/${checkout.id}/components/${checkout.componentId}/receipt`;
    const turnOn = () => turn("Receipts", true);
    const invoice = "GET /v1/invoices/hotel-booking-1";

    it("is the customer's own, once it is switched on", async () => {
      await booked();
      app.supplier.reply(invoice, "%PDF-1.7 receipt");
      expect((await app.customer.send("GET", path())).status).toBe(404);
      expect(app.supplier.last(invoice)).toBeUndefined();
      await turnOn();
      expect((await arrival()).hasReceipt).toBe(true);
      const reply = await app.customer.send("GET", path());
      expect([reply.status, reply.headers.get("content-type"), reply.headers.get("content-disposition"), reply.headers.get("cache-control"), reply.body])
        .toEqual([200, "application/pdf", 'attachment; filename="receipt.pdf"', "private, no-store", "%PDF-1.7 receipt"]);
      expect((await app.everyone.as("somebody-else").send("GET", path())).status).toBe(404);
      expect((await app.everyone.send("GET", path())).status).toBe(401);
    });

    it("never shows our key when it cannot be fetched", async () => {
      await booked();
      await turnOn();
      const replies = [];
      app.supplier.reply(invoice, "<html>Not found</html>");
      replies.push(await app.customer.send("GET", path()));
      app.supplier.reply(invoice, "no", 404);
      replies.push(await app.customer.send("GET", path()));
      app.supplier.answer(invoice, async () => { throw new TypeError(`cannot reach ${app.supplier.last(invoice)!.url}`); });
      replies.push(await app.customer.send("GET", path()));
      expect(replies.map(({ status }) => status)).toEqual([502, 502, 502]);
      expect(app.supplier.last(invoice)!.url).toContain("key=sand");
      expect(JSON.stringify([replies, logs.map((log) => log.mock.calls)])).not.toMatch(/key=|sand_/);
    });
  });

  it("is described", async () => {
    await booked();
    const schema = described("GET", "/checkouts/{checkoutId}/components/{componentId}/arrival").responses["200"]!.content!["application/json"]!.schema;
    const samples = [await arrival()];
    answer({ hotelConfirmationCode: "48213077", checkinInstructions: instructions });
    await check();
    samples.push(await arrival());
    answer({ hotelConfirmationCode: "48213077", checkinInstructions: { ...instructions, updatedAt: "2026-12-30T00:00:00Z", propertyContact: {} } });
    await check();
    samples.push(await arrival());
    expectSchema(schema, samples, "arrival");
  });
});
