import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { recordBounces } from "../src/email/bounces.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { getBooking } from "../src/booking/views.ts";
import { renderText } from "../src/email/layout.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { addEntry } from "../src/rewards/ledger.ts";
import { createAccount, mailbox } from "./accounts.ts";
import { testClient, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { duffelOffer, duffelOrder, recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const getOrder = "GET /air/orders/ord_example";
const getHotel = "GET /v3.0/bookings/hotel-booking-1";
const quoteRoute = "POST /air/order_cancellations";
const confirmRoute = "POST /air/order_cancellations/ore_1/actions/confirm";

describe("emails about a booking", () => {
  const database = useDatabase();
  let accounts = 0;
  beforeEach(() => database.db.run(
    "truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.operational_cases, booking.booking_versions, booking.notification_outbox, booking.idempotency_records cascade"));

  const order = (change: object = {}, departing?: string) => ({ data: {
    ...duffelOrder, ...change,
    slices: [{ segments: [{ ...duffelOffer.slices[0]!.segments[0]!, ...(departing ? { departing_at: departing } : {}) }] }],
  } });
  /** A customer with a real address, ready to pay. */
  const start = async (hotel = false) => {
    const email = `customer${++accounts}@b.co`;
    const app = startJourney(database.db, { duffel: !hotel, subject: await createAccount(database, email, "a long enough password") });
    const checkout = await app.acceptOffer(hotel);
    const page = await app.openPayment(checkout, { gender: "F" });
    // Duffel takes no payment yet. These tests are about customers who did pay.
    await database.db.run("update booking.payment_attempts set is_collected = true");
    const mail = mailbox();
    const deliver = () => {
      // Each save moves on by at least a millisecond, which this clock does not do by itself.
      app.advance(1 / 60);
      return deliverCustomerMessages({ ...app.services, sendCustomerMessage: customerMessageSender(mail.sendEmail, database.db, "https://app.example.test/esims/mine") });
    };
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`;
    return {
      app, checkout, mail, deliver, email, path,
      pay: () => app.ok("POST", `${page}/complete${hotel ? "" : "?confirmed=true"}`),
      check: async () => {
        await database.db.run("update booking.reconciliation_work set due_at = $1, status = 'Pending'", [app.services.now()]);
        await checkBookings(app.services);
      },
      subjects: () => mail.emails.map((item) => item.subject),
      text: (index = -1) => renderText(mail.emails.at(index)!),
      cases: () => database.db.query<{ reason: string }>("select reason from booking.operational_cases"),
    };
  };
  const booked = async (hotel = false) => {
    const booking = await start(hotel);
    await booking.pay();
    return booking;
  };
  /** Booked, checked and confirmed by email, with that email out of the way. */
  const confirmed = async () => {
    const booking = await booked();
    await booking.check();
    await booking.deliver();
    expect(booking.subjects()).toEqual(["Your booking is confirmed"]);
    booking.mail.emails.length = 0;
    return booking;
  };
  const quote = (booking: Awaited<ReturnType<typeof start>>, isFinished = true) => {
    const data = { id: "ore_1", refund_amount: "90.80", refund_currency: "AUD" };
    booking.app.supplier.reply(quoteRoute, { data });
    booking.app.supplier.reply(confirmRoute, { data: { ...data, confirmed_at: isFinished ? "2026-12-28T08:01:00Z" : null } });
  };

  describe("confirmed", () => {
    it("waits for the airline's reference, then goes out once", async () => {
      const booking = await booked();
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
      await booking.check();
      await booking.deliver();
      expect(booking.mail.emails).toMatchObject([{ to: booking.email, subject: "Your booking is confirmed" }]);
      const text = booking.text();
      for (const part of ["RZPNX8", "SYD to AVV", "11 Feb 2027 08:10", "Marlowe Pemberton", "AUD 119.36"]) expect(text).toContain(part);
      expect(text).not.toContain("ord_example");
      await booking.check();
      booking.app.advance(60);
      await booking.deliver();
      expect(booking.subjects()).toHaveLength(1);
    });

    it("does not go out late for bookings made before these emails existed", async () => {
      const booking = await booked();
      await database.db.run("delete from booking.notification_outbox");
      for (const _ of [1, 2]) await booking.check();
      booking.app.advance(60);
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
    });

    it("describes a hotel stay and its conditions", async () => {
      const booking = await booked(true);
      await booking.check();
      await booking.deliver();
      const text = booking.text();
      for (const part of ["Check-in: 11 Feb 2027", "Check-out: 13 Feb 2027", "Total paid: AUD 734.81", "Conditions: "]) expect(text).toContain(part);
    });

    it("goes out without the reference after 15 minutes", async () => {
      const booking = await booked();
      booking.app.advance(14);
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
      booking.app.advance(1);
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is confirmed"]);
      expect(booking.text()).not.toContain("reference");
    });

    it("is dropped when the booking is cancelled first", async () => {
      const booking = await booked();
      quote(booking);
      await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 90.8 });
      booking.app.advance(20);
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);
    });

    it("follows an airline that takes its time", async () => {
      const booking = await start();
      booking.app.supplier.reply("POST /air/orders", order({ payment_status: { awaiting_payment: true }, booking_reference: null }));
      booking.app.supplier.reply(getOrder, order({ payment_status: { awaiting_payment: true }, booking_reference: null }));
      await booking.pay();
      await booking.check();
      booking.app.advance(11);
      await booking.deliver();
      booking.app.supplier.reply(getOrder, order());
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["We are still confirming your booking", "Your booking is confirmed"]);
      expect(booking.text()).toContain("RZPNX8");
    });
  });

  describe("not settled", () => {
    const uncertain = async () => {
      const booking = await start();
      booking.app.supplier.fail("POST /air/orders");
      await booking.pay();
      return booking;
    };

    it("tells a customer who paid not to pay again, after ten minutes", async () => {
      const booking = await uncertain();
      booking.app.advance(9);
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
      booking.app.advance(1);
      for (const _ of [1, 2]) await booking.deliver();
      expect(booking.subjects()).toEqual(["We are still confirming your booking"]);
      expect(booking.text()).toContain("Please do not pay or book again");
      expect(booking.text()).toContain("We have your payment");
    });

    it("does not claim to have a payment it cannot confirm", async () => {
      const booking = await start(true);
      booking.app.supplier.paidAmount = 100;
      await booking.pay();
      booking.app.advance(10);
      await booking.deliver();
      expect(booking.text()).toContain("We are still checking your payment");
      expect(booking.text()).not.toContain("We have your payment");
    });

    it("says nothing once the booking is confirmed, or while nothing is paid", async () => {
      const paid = await start();
      paid.app.supplier.reply("POST /air/orders", order({ payment_status: { awaiting_payment: true } }));
      await paid.pay();
      await paid.check();
      paid.app.advance(20);
      await paid.deliver();
      expect(paid.subjects()).toEqual(["Your booking is confirmed"]);

      const unpaid = await start(true);
      unpaid.app.supplier.paymentStatus = "requires_payment_method";
      await unpaid.pay();
      unpaid.app.advance(20);
      await unpaid.deliver();
      expect(unpaid.subjects()).toEqual([]);
    });

    it("says nothing when the supplier found no payment", async () => {
      const booking = await start(true);
      booking.app.supplier.paymentStatus = "requires_capture";
      booking.app.supplier.reply("POST /v3.0/rates/book", { error: { code: 2014, description: "payment not completed" } }, 400);
      await booking.pay();
      booking.app.advance(20);
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
    });
  });

  describe("failed", () => {
    it("says what is owed when the supplier declines a paid booking", async () => {
      const booking = await start();
      booking.app.supplier.reply("POST /air/orders", { errors: [{ code: "offer_no_longer_available" }] }, 422);
      await booking.pay();
      for (const _ of [1, 2]) await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking was not made"]);
      expect(booking.text()).toContain("Refund owed: AUD 119.36");
    });

    it("covers a booking the airline drops before confirming it", async () => {
      const booking = await start();
      booking.app.supplier.reply("POST /air/orders", order({ payment_status: { awaiting_payment: true } }));
      await booking.pay();
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      await booking.check();
      booking.app.advance(20);
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking was not made"]);
      expect(booking.text()).toContain("Refund owed: AUD 119.36");
      expect(await booking.cases()).toEqual([]);
      expect(await database.db.query("select reason from booking.booking_recovery_cases")).toEqual([{ reason: "refund_required" }]);
    });
  });

  describe("a payment that is being checked", () => {
    const refused = async () => {
      const booking = await start(true);
      booking.app.supplier.paymentStatus = "requires_capture";
      booking.app.supplier.reply("POST /v3.0/rates/book", { error: { code: 2001, description: "sold out" } }, 400);
      await booking.pay();
      return booking;
    };
    const settled = async (booking: Awaited<ReturnType<typeof refused>>, payment: string) => {
      booking.app.supplier.paymentStatus = payment;
      for (const _ of [1, 2]) {
        booking.app.advance(16);
        await sweepCheckouts(booking.app.services);
        await booking.deliver();
      }
    };
    const both = ["Your booking was not made", "We have checked your payment"];

    it.each([["canceled", "You have not been charged.", "Refund owed"], ["succeeded", "Refund owed: AUD 734.81", "not been charged"]])("is told of once more when it turns out to be %s", async (payment, says, never) => {
      const booking = await refused();
      await booking.deliver();
      expect(booking.text()).toContain("We are checking your payment.");
      await settled(booking, payment);
      expect(booking.subjects()).toEqual(both);
      expect(booking.text()).toContain(says);
      expect(booking.text()).not.toContain(never);
    });

    it("is told of in the first email when that was not sent yet", async () => {
      const booking = await refused();
      await settled(booking, "canceled");
      expect(booking.subjects()).toEqual(["Your booking was not made"]);
      expect(booking.text()).toContain("You have not been charged.");
    });

    it.each([[0, "You have not been charged."], [734.81, "We have paid your refund."]])("is told of in the first email when staff have recorded %s before it was sent", async (amount, says) => {
      const booking = await refused();
      booking.app.advance(0.1);
      expect(await payRefund(booking.app.services, booking.checkout.id, booking.checkout.componentId, amount, "staff-1")).toBeNull();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking was not made", ...(amount ? ["Your refund has been paid"] : [])]);
      expect(booking.text(0)).toContain(says);
      expect(booking.text(0)).not.toContain("We are checking your payment");
    });

    it("is told of when staff record that nothing was taken", async () => {
      const booking = await refused();
      await booking.deliver();
      expect(await payRefund(booking.app.services, booking.checkout.id, booking.checkout.componentId, 0, "staff-1")).toBeNull();
      await booking.deliver();
      expect(booking.subjects()).toEqual(both);
      expect(booking.text()).toContain("You have not been charged.");
    });
  });

  describe("cancelled", () => {
    it("gives the refund the customer agreed to, and never blames the airline", async () => {
      const booking = await confirmed();
      quote(booking);
      await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 90.8 });
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      for (const _ of [1, 2]) await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);
      expect(booking.text()).toContain("Refund requested: AUD 90.80");
      expect(booking.text()).toContain("has not been paid yet");
      expect(await booking.cases()).toEqual([]);
    });

    it("gives the fee, and says plainly when there is no refund", async () => {
      const booking = await booked(true);
      await booking.check();
      booking.app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { bookingId: "hotel-booking-1", status: "CANCELLED_WITH_CHARGES" } });
      await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 0 });
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);
      expect(booking.text()).toContain("Cancellation fee: AUD 734.81");
      expect(booking.text()).toContain("You agreed to cancel without a refund.");
      expect(booking.text()).not.toContain("Refund requested");
    });

    it("says when the airline is still working on it, then when it is done", async () => {
      const booking = await confirmed();
      quote(booking, false);
      await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 90.8 });
      await booking.deliver();
      expect(booking.subjects()).toEqual(["We are cancelling your booking"]);
      booking.app.advance(3 * 24 * 60);
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-30T09:00:00Z" }));
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["We are cancelling your booking", "Your booking is cancelled"]);
      expect(booking.text()).toContain("Refund requested: AUD 90.80");
      expect((await booking.app.get(booking.checkout)).status).toBe("Cancelled");
      expect(await booking.cases()).toEqual([]);
    });

    it("sends one email when it is finished before the first could go", async () => {
      const booking = await confirmed();
      quote(booking, false);
      await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 90.8 });
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);
    });

    it("still counts as the customer's when the supplier cancelled but its answer was lost", async () => {
      const booking = await confirmed();
      quote(booking);
      booking.app.supplier.fail(confirmRoute);
      expect((await booking.app.send("POST", booking.path, { acceptedRefundAmount: 90.8 })).status).toBe(502);
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);
    });

    it.each([["refused", 0], ["lost long ago", 25 * 60]])("is the airline's when the customer's own request was %s", async (how, minutes) => {
      const booking = await confirmed();
      quote(booking);
      if (how === "refused") booking.app.supplier.reply(confirmRoute, { errors: [{ code: "x" }] }, 422);
      else booking.app.supplier.fail(confirmRoute);
      expect((await booking.app.send("POST", booking.path, { acceptedRefundAmount: 90.8 })).status).toBe(502);
      booking.app.advance(minutes);
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-29T19:00:00Z" }));
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["The airline has cancelled your booking"]);
    });
  });

  describe("reminders", () => {
    const minutesUntil = (booking: Awaited<ReturnType<typeof start>>, time: string) =>
      booking.app.advance((Date.parse(time) - booking.app.services.now().getTime()) / 60_000);

    it("goes out once, two days before a flight", async () => {
      const booking = await confirmed();
      minutesUntil(booking, "2027-02-09T08:09:00+11:00");
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
      minutesUntil(booking, "2027-02-09T08:10:00+11:00");
      for (const _ of [1, 2]) await booking.deliver();
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your flight is coming up"]);
      for (const part of ["Your flight leaves on 11 Feb 2027 at 08:10.", "RZPNX8", "SYD to AVV", "Marlowe Pemberton"]) expect(booking.text()).toContain(part);
    });

    it("goes out on the morning two days before check-in", async () => {
      const booking = await booked(true);
      await booking.check();
      await booking.deliver();
      minutesUntil(booking, "2027-02-09T08:59:00+11:00");
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is confirmed"]);
      minutesUntil(booking, "2027-02-09T09:00:00+11:00");
      await booking.deliver();
      expect(booking.subjects().slice(1)).toEqual(["Your stay is coming up"]);
      expect(booking.text()).toContain("starts on 11 Feb 2027.");
    });

    it("moves with the flight", async () => {
      const booking = await confirmed();
      booking.app.supplier.reply(getOrder, order({}, "2027-02-14T08:10:00"));
      await booking.check();
      await booking.deliver();
      booking.mail.emails.length = 0;
      minutesUntil(booking, "2027-02-11T12:00:00+11:00");
      await booking.deliver();
      expect(booking.subjects()).toEqual([]);
      minutesUntil(booking, "2027-02-12T08:10:00+11:00");
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your flight is coming up"]);
    });

    it("moves with the flight even after a failed attempt, and otherwise keeps trying", async () => {
      const booking = await confirmed();
      const fail = () => {
        booking.app.advance(1 / 60);
        return deliverCustomerMessages({ ...booking.app.services, sendCustomerMessage: async () => ({ sent: false, retryable: true, errorCode: "x" }) });
      };
      const waiting = () => database.db.one<{ attempts: number; not_before: Date }>(
        "select attempts, not_before from booking.notification_outbox where template = 'booking-reminder-v1'");
      minutesUntil(booking, "2027-02-09T08:10:00+11:00");
      await fail();
      const retry = await waiting();
      expect(retry!.attempts).toBe(1);
      await booking.check();
      expect(await waiting()).toEqual(retry);

      booking.app.supplier.reply(getOrder, order({}, "2027-03-14T08:10:00"));
      await booking.check();
      booking.app.advance(60);
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your flight has changed"]);
      minutesUntil(booking, "2027-03-12T08:10:00+11:00");
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your flight has changed", "Your flight is coming up"]);
    });

    it("says nothing about a cancelled booking, one made at the last minute, or one that has left", async () => {
      const cancelled = await confirmed();
      quote(cancelled);
      await cancelled.app.ok("POST", cancelled.path, { acceptedRefundAmount: 90.8 });
      minutesUntil(cancelled, "2027-02-10T12:00:00+11:00");
      await cancelled.deliver();
      expect(cancelled.subjects()).toEqual(["Your booking is cancelled"]);
      await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.booking_versions, booking.notification_outbox cascade");

      const late = await booked();
      late.app.supplier.reply(getOrder, order({}, "2026-12-30T08:10:00"));
      await late.check();
      late.app.advance(20);
      await late.deliver();
      expect(late.subjects()).toEqual(["Your booking is confirmed"]);
      await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.booking_versions, booking.notification_outbox cascade");

      const left = await confirmed();
      minutesUntil(left, "2027-02-11T08:11:00+11:00");
      await left.deliver();
      expect(left.subjects()).toEqual([]);
    });
  });

  describe("refunds", () => {
    const refundOf = async (booking: Awaited<ReturnType<typeof start>>) => (await booking.app.get(booking.checkout)).components[0].refund;
    const pay = (booking: Awaited<ReturnType<typeof start>>, amount: number) => {
      const { services } = booking.app;
      return payRefund(services, booking.checkout.id, booking.checkout.componentId, amount, "staff-1");
    };

    it("keeps what the customer agreed to, and tells them once when it is paid", async () => {
      const booking = await confirmed();
      expect(await refundOf(booking)).toBeNull();
      quote(booking);
      const cancelled = await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 90.8 });
      expect(cancelled.components[0].refund).toMatchObject({ amount: 90.8, fee: null, currency: "AUD", isEstimate: false, paidAmount: null, paidAt: null });
      expect(cancelled.payments[0]).toMatchObject({ status: "Captured", refundedAmount: 0 });
      await booking.deliver();

      expect(await pay(booking, 90.8)).toBeNull();
      expect(await pay(booking, 90.8)).toBe("refund_already_paid");
      for (const _ of [1, 2]) await booking.deliver();
      expect(booking.subjects()).toEqual(["Your booking is cancelled", "Your refund has been paid"]);
      expect(booking.text()).toContain("Refund paid: AUD 90.80");
      expect(await refundOf(booking)).toMatchObject({ amount: 90.8, paidAmount: 90.8, paidAt: expect.any(String) });
      expect((await booking.app.get(booking.checkout)).payments[0]).toMatchObject({ status: "PartlyRefunded", refundedAmount: 90.8 });
      expect(JSON.stringify(await booking.app.get(booking.checkout))).not.toContain("staff-1");
    });

    it("tells the customer once when nothing comes back after all", async () => {
      const booking = await booked(true);
      booking.app.supplier.reply(getHotel, recording("hotel-booking").replace("CONFIRMED", "CANCELLED_WITH_CHARGES"));
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["The hotel has cancelled your booking"]);
      expect(await pay(booking, 0)).toBeNull();
      expect(await pay(booking, 0)).toBe("refund_already_paid");
      for (const _ of [1, 2]) await booking.deliver();
      expect(booking.subjects()).toEqual(["The hotel has cancelled your booking", "You will not get a refund"]);
      expect(booking.text()).toContain("We have checked what you are owed for this booking. Nothing is refunded.");
      expect(booking.text()).not.toContain("points");
    });

    it("keeps one found later by a check, with its fee", async () => {
      const booking = await confirmed();
      quote(booking, false);
      await booking.app.ok("POST", booking.path, { acceptedRefundAmount: 90.8 });
      expect(await refundOf(booking)).toBeNull();
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      await booking.check();
      expect(await refundOf(booking)).toMatchObject({ amount: 90.8, paidAt: null });

      await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks cascade");
      const hotel = await booked(true);
      hotel.app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { bookingId: "hotel-booking-1", status: "CANCELLED_WITH_CHARGES" } });
      await hotel.app.ok("POST", hotel.path, { acceptedRefundAmount: 0 });
      expect(await refundOf(hotel)).toBeNull();
      expect((await getBooking(database.db, hotel.checkout.id))!.components[0]!.refund).toMatchObject({ amount: 0, fee: 734.81 });
      expect(await pay(hotel, 1)).toBe("refund_not_owed");
    });

    it("owes everything when a paid booking fails, and pays no more than that", async () => {
      const booking = await start();
      booking.app.supplier.reply("POST /air/orders", { errors: [{ code: "offer_no_longer_available" }] }, 422);
      await booking.pay();
      expect(await refundOf(booking)).toMatchObject({ amount: 119.36, isEstimate: false });
      for (const amount of [0, -1, 119.37, 1.001, Number.NaN]) expect(await pay(booking, amount), String(amount)).toBe("refund_amount_invalid");
      expect(await pay(booking, 119.36)).toBeNull();
      expect((await booking.app.get(booking.checkout)).payments[0]).toMatchObject({ status: "Refunded", refundedAmount: 119.36 });
    });

    it("does not guess the amount when the airline cancels, and owes nothing without a payment", async () => {
      const booking = await confirmed();
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      await booking.check();
      expect(await refundOf(booking)).toMatchObject({ amount: null, currency: "AUD" });
      expect(await pay(booking, 50)).toBeNull();

      const unpaid = await start(true);
      unpaid.app.supplier.paymentStatus = "requires_payment_method";
      await unpaid.pay();
      expect(await refundOf(unpaid)).toBeNull();
      expect(await pay(unpaid, 1)).toBe("refund_not_owed");

      const unknown = await booked(true);
      await database.db.run("update booking.payment_attempts set status = 'OutcomeUnknown' where checkout_session_id = $1", [unknown.checkout.id]);
      const stopped = JSON.parse(recording("hotel-booking"));
      stopped.data.status = "CANCELLED";
      unknown.app.supplier.reply(getHotel, stopped);
      await unknown.check();
      expect((await unknown.app.get(unknown.checkout)).components[0]).toMatchObject({ status: "Cancelled", refund: null });
    });
  });

  describe("changed by the supplier", () => {
    it("tells the customer what they paid when the airline cancels", async () => {
      const booking = await confirmed();
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      for (const _ of [1, 2]) await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["The airline has cancelled your booking"]);
      expect(booking.text()).toContain("Total paid: AUD 119.36");
      expect(booking.text()).toContain("You did not ask for this");
    });

    it("tells the customer and staff even when the first check finds it", async () => {
      const booking = await booked();
      booking.app.supplier.reply(getOrder, order({ cancelled_at: "2026-12-28T09:00:00Z" }));
      await booking.check();
      booking.app.advance(20);
      await booking.deliver();
      expect(booking.subjects()).toEqual(["The airline has cancelled your booking"]);
      expect(await booking.cases()).toEqual([{ reason: "customer_action_required" }]);
    });

    it("shows the old and the new times, local to the airport", async () => {
      const booking = await confirmed();
      booking.app.supplier.reply(getOrder, order({}, "2027-02-11T07:10:00"));
      await booking.check();
      await booking.deliver();
      expect(booking.subjects()).toEqual(["Your flight has changed"]);
      expect(booking.text()).toMatch(/Before: .*11 Feb 2027 08:10/);
      expect(booking.text()).toMatch(/Now: .*11 Feb 2027 07:10/);
    });

    it("shows another hotel beside the first", async () => {
      const booking = await booked(true);
      await booking.check();
      const moved = JSON.parse(recording("hotel-booking"));
      const before = moved.data.hotel.name;
      moved.data.hotel.name = moved.data.hotelName = "Another Hotel";
      booking.app.supplier.reply(getHotel, moved);
      await booking.check();
      await booking.deliver();
      const text = renderText(booking.mail.emails.find((item) => item.subject === "Your stay has changed")!);
      expect(text).toContain(`Before: Hotel: ${before}`);
      expect(text).toContain("Now: Hotel: Another Hotel");
    });
  });

  it("asks staff for help when an email cannot be delivered", async () => {
    const booking = await booked();
    await booking.check();
    await deliverCustomerMessages({ ...booking.app.services, sendCustomerMessage: async () => ({ sent: false, retryable: false, errorCode: "refused" }) });
    expect(await booking.cases()).toEqual([{ reason: "refused" }]);
  });

  it("asks staff for help once when an email bounces, however often and late that is reported", async () => {
    const booking = await booked();
    await booking.check();
    await deliverCustomerMessages({ ...booking.app.services, sendCustomerMessage: async () => ({ sent: true, reference: "ref-1" }) });
    expect(await booking.cases()).toEqual([]);
    const calls: string[] = [];
    const report = (type: string, messageId: string, attempts = 1) => ({
      attempts, ack: () => calls.push("ack"), retry: () => calls.push("retry"),
      body: { type: `cf.email.sending.message.${type}`, payload: { messageId, recipient: "sam@b.co", delivery: { smtpEnhancedStatusCode: "5.1.1", smtpResponse: "550 5.1.1 sam@b.co unknown" } } },
    });
    await recordBounces(booking.app.services, [report("delivered", "ref-1"), report("bounced", "ref-1"), report("bounced", "ref-1")]);
    await recordBounces(booking.app.services, [report("failed", "ref-1")]);
    expect(await booking.cases()).toEqual([{ reason: "email_bounced" }]);
    expect(await database.db.query("select distinct status, error_code from booking.notification_outbox where delivery_reference = 'ref-1'"))
      .toEqual([{ status: "Bounced", error_code: "email_bounced_5.1.1" }]);
    // One that matches nothing may only be early. Later it is let go.
    calls.length = 0;
    await recordBounces(booking.app.services, [report("bounced", "ref-2"), report("bounced", "ref-2", 3)]);
    const broken = { ...booking.app.services, db: { ...booking.app.services.db, transaction: async () => { throw new Error("down"); } } };
    await recordBounces(broken as never, [report("bounced", "ref-1", 9)]);
    expect(calls).toEqual(["retry", "ack", "retry"]);
  });

  it("confirms once that an account is closed", async () => {
    const subject = await createAccount(database, "leaver@b.co", "a long enough password");
    const me = testClient(database.db).as(subject);
    await me.send("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    const mail = mailbox();
    for (const _ of [1, 2]) {
      expect((await me.send("POST", "/me/close")).status).toBe(204);
      await deliverCustomerMessages({ db: database.db, now: () => new Date(Date.now() + 1000), sendCustomerMessage: customerMessageSender(mail.sendEmail, database.db, "https://app.example.test/esims/mine") });
    }
    expect(mail.emails).toMatchObject([{ to: "leaver@b.co", subject: "Your account is closed" }]);
    expect(renderText(mail.emails[0]!)).not.toContain("Points");
  });

  it("names the points that were lost with an account", async () => {
    for (const [email, preferredLocale, line] of [["points@b.co", "en-AU", /Points lost:?\s+1,807/], ["punti@b.co", "it", /Punti persi:?\s+1\.?807/]] as const) {
      const subject = await createAccount(database, email, "a long enough password");
      const me = testClient(database.db).as(subject);
      const { id } = (await me.send("PUT", "/me", { preferredLocale, adultConfirmed: true })).body;
      const at = new Date();
      await database.db.run("insert into rewards.members (customer_id, created_at) values ($1, $2)", [id, at]);
      await addEntry(database.db, { customerId: id, kind: "Available", available: 1807, dedupeKey: id, createdAt: at });
      expect((await me.send("POST", "/me/close", { pointsLost: 1807 })).status).toBe(204);
      const mail = mailbox();
      await deliverCustomerMessages({ db: database.db, now: () => new Date(Date.now() + 1000), sendCustomerMessage: customerMessageSender(mail.sendEmail, database.db, "https://app.example.test/esims/mine") });
      expect(mail.emails).toHaveLength(1);
      expect(renderText(mail.emails[0]!)).toMatch(line);
    }
  });
});
