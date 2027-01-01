import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import type { Party } from "../src/booking/party.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { StaleCheckout } from "../src/booking/stale.ts";
import { loadCheckout } from "../src/booking/store.ts";
import { supplierCheckout } from "../src/booking/suppliers.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { releaseUse, reserveUse } from "../src/coupons/apply.ts";
import { type CouponInput, issueCoupon } from "../src/coupons/coupons.ts";
import type { Benefit } from "../src/coupons/discount.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { renderText } from "../src/email/layout.ts";
import type { Db } from "../src/lib/db.ts";
import { findOffer } from "../src/search/offers.ts";
import { createAccount, mailbox } from "./accounts.ts";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, paymentRequest, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const prebook = "POST /v3.0/rates/prebook";
const bookHotel = "POST /v3.0/rates/book";
const twenty: Benefit = { kind: "fixed_amount", value: 20 };

describe("a coupon at checkout", () => {
  const database = useDatabase();
  // The recorded replies reuse supplier references, which the database rightly allows only once.
  beforeEach(() => database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers,
    booking.idempotency_records, booking.coupons, booking.notification_outbox, booking.booking_versions cascade`));
  const start = (options?: Parameters<typeof startJourney>[1]) => startJourney(database.db, options);
  type App = ReturnType<typeof start>;

  const customerOf = async (app: App) =>
    (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [app.subject]))!.id;
  /** Issued through Nuitée's stub, for any customer unless told otherwise. */
  const issue = async (app: App, change: Partial<CouponInput> = {}) => {
    app.supplier.reply("POST /vouchers", { voucher: { id: 115904 } });
    const issued = await issueCoupon(app.services, "staff-1", {
      customerId: null, benefit: twenty, minimumSpend: 0, startsOn: "2026-12-01", endsOn: "2027-06-30", usageLimit: 1, budget: null,
      reason: "Late check-in", terms: "One per stay.", checkoutId: null, supportTicketId: null, ...change,
    }, randomUUID());
    if (!issued.ok) throw new Error(issued.code);
    return issued.coupon;
  };
  const alter = (id: string, set: string) => database.db.run(`update booking.coupons set ${set} where id = $1`, [id]);
  const put = (app: App, checkout: JourneyCheckout, code: string | null, key?: string) => app.send("PUT", `/checkouts/${checkout.id}/coupon`, { code }, key);
  const codeOf = ({ status, body }: { status: number; body: any }) => [status, body.code];

  describe("applied and removed", () => {
    it("takes the discount off after a new acceptance, and gives the price back", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const { code } = await issue(app);
      expect((await app.get(checkout)).currentRevision).toMatchObject({ number: 1, price: 734.81, discount: 0, total: 734.81 });

      const applied = await put(app, checkout, ` ${code.toLowerCase()} `);
      expect(applied.status).toBe(200);
      expect(applied.body).toMatchObject({
        status: "AwaitingAcceptance", acceptance: null, currentRevision: { number: 2, price: 734.81, discount: 20, total: 714.81, components: [{ minimumTotal: 734.81 }] },
      });
      expect(await app.get(checkout)).toEqual(applied.body);
      // The same again changes nothing, not even an acceptance.
      await app.accept(applied.body);
      expect((await put(app, checkout, code)).body).toMatchObject({ status: "ReadyForPayment", acceptance: { acceptedTotal: 714.81 }, currentRevision: { number: 2 } });

      const removed = await put(app, checkout, null);
      expect(removed.body).toMatchObject({ status: "AwaitingAcceptance", acceptance: null, currentRevision: { number: 3, price: 734.81, discount: 0, total: 734.81 } });
      expect((await put(app, checkout, null)).body).toEqual(removed.body);
    });

    it("says which code is applied, to its customer alone", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      expect((await app.get(checkout)).currentRevision.couponCode).toBeNull();
      const { code } = await issue(app);
      const applied = await put(app, checkout, code.toLowerCase());
      expect(applied.body.currentRevision.couponCode).toBe(code);
      expect((await app.get(checkout)).currentRevision.couponCode).toBe(code);
      expect((await app.accept(applied.body)).currentRevision.couponCode).toBe(code);
      const staff = app.everyone.as("staff", ["support-agent"]);
      for (const path of [`/staff/bookings/${checkout.id}`, `/staff/bookings?query=${checkout.id}`]) {
        const seen = await staff.send("GET", path);
        expect(seen.status).toBe(200);
        expect(JSON.stringify(seen.body)).not.toContain(code);
      }
      expect((await put(app, checkout, null)).body.currentRevision.couponCode).toBeNull();
    });

    it("replaces one coupon with another", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      await put(app, checkout, (await issue(app)).code);
      const { code } = await issue(app, { benefit: { kind: "percentage", value: 10, maximum: 50 } });
      expect((await put(app, checkout, code)).body.currentRevision).toMatchObject({ number: 3, discount: 50, total: 684.81 });
    });

    it("asks again even when another coupon takes off the same", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      await put(app, checkout, (await issue(app)).code);
      expect((await put(app, checkout, (await issue(app)).code)).body.currentRevision).toMatchObject({ number: 3, total: 714.81 });
    });

    it("answers the same for every code this customer may not know about", async () => {
      const app = start();
      const other = start();
      await other.prepare(true);
      const checkout = await app.acceptOffer(true);
      const [theirs, inactive, early, unissued, good] = [
        await issue(app, { customerId: await customerOf(other) }), await issue(app), await issue(app), await issue(app), await issue(app)];
      await alter(inactive.id, "status = 'Inactive'");
      await alter(unissued.id, "status = 'Unconfirmed'");
      // Expired as well, which must not show.
      await alter(theirs.id, "ends_on = '2026-12-02'");
      await alter(early.id, "starts_on = '2026-12-29'");
      const replies = [];
      for (const code of ["RTGT-2222222222", "", "\u0000", theirs.code, inactive.code, early.code, unissued.code]) replies.push(await put(app, checkout, code));
      app.services.couponsEnabled = false;
      replies.push(await put(app, checkout, good.code));
      expect(codeOf(replies[0]!)).toEqual([404, "coupon_not_found"]);
      const [first, ...rest] = replies.map(({ status, body: { correlationId: _, ...body } }) => ({ status, body }));
      for (const reply of rest) expect(reply).toEqual(first);
      expect((await app.get(checkout)).status).toBe("ReadyForPayment");
    });

    it("counts both end dates, in Sydney", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      // 19:00 on 28 December in Sydney.
      const { id, code } = await issue(app, { startsOn: "2026-12-28", endsOn: "2026-12-28" });
      expect((await put(app, checkout, code)).status).toBe(200);
      await put(app, checkout, null);
      await alter(id, "starts_on = '2026-12-01', ends_on = '2026-12-27'");
      expect(codeOf(await put(app, checkout, code))).toEqual([409, "coupon_expired"]);
    });

    it.each([
      ["coupon_minimum_not_met", { minimumSpend: 734.82 }],
      ["coupon_exceeds_price", { benefit: { kind: "fixed_amount", value: 733.82 } }],
      ["coupon_used_up", { budget: 19.99 }],
      // Too little to take off anything.
      ["coupon_minimum_not_met", { benefit: { kind: "percentage", value: 0.01, maximum: 0.01 }, price: 1 }],
    ] as [string, Partial<CouponInput> & { price?: number }][])("refuses with %s: %j", async (refusal, { price, ...change }) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      if (price) await database.db.run("update booking.checkout_revision_components set minimum_total = $1, breakdown = null", [price]);
      expect(codeOf(await put(app, checkout, (await issue(app, change)).code))).toEqual([409, refusal]);
      expect((await app.get(checkout)).currentRevision.number).toBe(1);
    });

    it.each([
      { minimumSpend: 734.81 }, { benefit: { kind: "fixed_amount", value: 733.81 } }, { budget: 20 },
    ] satisfies Partial<CouponInput>[])("accepts exactly the limit: %j", async (change) => {
      const app = start();
      expect((await put(app, await app.acceptOffer(true), (await issue(app, change)).code)).status).toBe(200);
    });

    it("is only for hotels from Nuitée", async () => {
      const app = start();
      const { code } = await issue(app);
      const refusal = [409, "coupon_not_for_this_booking"];
      expect(codeOf(await put(app, await app.acceptOffer(false), code))).toEqual(refusal);
      const duffel = start({ duffel: true });
      expect(codeOf(await put(duffel, await duffel.acceptOffer(false), code))).toEqual(refusal);
      const checkout = await app.acceptOffer(true);
      await database.db.run("update booking.checkout_revisions set transaction_currency = 'NZD'");
      expect(codeOf(await put(app, checkout, code))).toEqual(refusal);
    });

    it("cannot change once payment is open", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const { code } = await issue(app);
      await app.openPayment(checkout);
      for (const wanted of [code, null, "RTGT-2222222222"]) expect(codeOf(await put(app, checkout, wanted))).toEqual([409, "coupon_change_not_allowed"]);
    });

    it("needs a key, a code or null, and the customer's own checkout", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const { code } = await issue(app);
      const path = `/checkouts/${checkout.id}/coupon`;
      expect(codeOf(await app.customer.send("PUT", path, { code }))).toEqual([400, "idempotency_key_required"]);
      expect((await app.send("PUT", path, {})).status).toBe(400);
      const other = start();
      await other.prepare(true);
      expect(codeOf(await put(other, checkout, code))).toEqual([404, "checkout_not_found"]);
      expect((await app.everyone.send("PUT", path, { code }, { "idempotency-key": "k" })).status).toBe(401);
    });

    it("applies once however many requests arrive together", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const { code } = await issue(app);
      const replies = await Promise.all([1, 2, 3].map(() => put(app, checkout, code)));
      expect(replies.map(({ status }) => status)).toEqual([200, 200, 200]);
      expect((await app.get(checkout)).currentRevision).toMatchObject({ number: 2, total: 714.81 });
    });
  });

  /** What Nuitée answers when it takes the voucher. */
  const held = (change: object = {}) => {
    const { data } = JSON.parse(recording("hotel-prebook"));
    return { data: { ...data, sellingPriceToUser: 714.81, voucherTotalAmount: 20, ...change } };
  };
  /** Ready to pay with a coupon on it. */
  const discounted = async (app: App, code: string) => {
    const checkout = await app.acceptOffer(true);
    const applied = await put(app, checkout, code);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    await app.accept(applied.body);
    app.supplier.reply(prebook, held());
    app.supplier.paidAmount = 71481;
    return checkout;
  };
  const pay = (app: App, checkout: JourneyCheckout, key?: string) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, paymentRequest(checkout), key);
  const useOf = async (checkout: JourneyCheckout) =>
    (await database.db.one<{ status: string }>("select status from booking.coupon_uses where checkout_session_id = $1", [checkout.id]))?.status;
  const fullPrice = {
    status: "AwaitingAcceptance", acceptance: null, payments: [], currentRevision: { number: 3, price: 734.81, discount: 0, total: 734.81 },
  };
  /** Nothing opened, and the customer is asked to accept the full price. */
  const expectFullPrice = async (app: App, checkout: JourneyCheckout, reply: Awaited<ReturnType<typeof pay>>) => {
    expect(codeOf(reply)).toEqual([409, "price_acceptance_required"]);
    expect(reply.body.checkout).toMatchObject(fullPrice);
    expect(await app.get(checkout)).toMatchObject(fullPrice);
    expect(await database.db.query("select 1 from booking.supplier_prebooks where checkout_id = $1", [checkout.id])).toEqual([]);
    expect(await useOf(checkout)).not.toBe("Reserved");
  };

  describe("opening payment", () => {
    it("holds with the voucher and charges the accepted total", async () => {
      const app = start();
      const { code } = await issue(app);
      const checkout = await discounted(app, code);
      const page = await app.openPayment(checkout);
      expect(app.supplier.last(prebook).body).toStrictEqual({ offerId: expect.any(String), usePaymentSdk: true, voucherCode: code });
      expect(await app.get(checkout)).toMatchObject({ status: "PaymentPending", payments: [{ amount: 714.81 }] });
      expect(await useOf(checkout)).toBe("Reserved");
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", payments: [{ status: "Captured", amount: 714.81 }] });
      expect(await useOf(checkout)).toBe("Used");
      const others = app.supplier.calls.filter(({ route }) => route !== prebook && route !== "POST /vouchers");
      expect(JSON.stringify(others)).not.toContain(code);
    });

    it("never takes another amount for the accepted one", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      const page = await app.openPayment(checkout);
      app.supplier.paidAmount = 73481;
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
      expect(app.supplier.count(bookHotel)).toBe(0);
      // Nobody knows how that ends, so the use is still taken.
      expect(await useOf(checkout)).toBe("Reserved");
    });

    it("sends exactly what it always did without a coupon", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      await app.openPayment(checkout);
      expect(app.supplier.last(prebook).body).toStrictEqual({ offerId: expect.any(String), usePaymentSdk: true });
      expect(await useOf(checkout)).toBeUndefined();
    });

    it.each(["status = 'Inactive'", "ends_on = '2026-12-27'", "off"])("asks for the full price when the coupon has stopped working: %s", async (change) => {
      const app = start();
      const { id, code } = await issue(app);
      const checkout = await discounted(app, code);
      if (change === "off") app.services.couponsEnabled = false;
      else await alter(id, change);
      await expectFullPrice(app, checkout, await pay(app, checkout));
      expect(app.supplier.count(prebook)).toBe(0);
      // Nothing is charged until that price is accepted.
      expect(codeOf(await pay(app, checkout))).toEqual([409, "checkout_not_ready_for_payment"]);
      await app.accept(await app.get(checkout));
      app.supplier.reply(prebook, recording("hotel-prebook"));
      await app.openPayment(checkout);
      expect(app.supplier.last(prebook).body).not.toHaveProperty("voucherCode");
      expect((await app.get(checkout)).payments).toMatchObject([{ amount: 734.81 }]);
    });

    it.each(["The voucher code you entered is not valid: RTGT", "voucher is not active", "Voucher budget has been exhausted"])(
      "asks for the full price when Nuitée says %j", async (description) => {
        const app = start();
        const checkout = await discounted(app, (await issue(app)).code);
        app.supplier.reply(prebook, { error: { code: 4002, description } }, 400);
        await expectFullPrice(app, checkout, await pay(app, checkout));
        expect(await useOf(checkout)).toBe("Released");
        expect(app.supplier.count(prebook)).toBe(1);
      });

    it.each([
      [{ code: 4002, description: "offer is not valid" }, 400], [{ code: 4001, description: "voucher" }, 400], [{ code: 4002, description: "voucher" }, 422],
    ])("keeps the coupon after another refusal: %j, %s", async (error, status) => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      app.supplier.reply(prebook, { error }, status);
      expect(codeOf(await pay(app, checkout))).toEqual([400, "supplier_rejected_details"]);
      expect(await app.get(checkout)).toMatchObject({ status: "ReadyForPayment", currentRevision: { total: 714.81 } });
      expect(await useOf(checkout)).toBe("Released");
    });

    it("takes the coupon off the price, and never counts it as the hotel's own saving", async () => {
      const app = start();
      const rates = JSON.parse(recording("hotel-rates"));
      rates.data[0].roomTypes[0].offerInitialPrice = { amount: 900, currency: "AUD" };
      app.supplier.reply("POST /v3.0/hotels/rates", rates);
      const checkout = await discounted(app, (await issue(app)).code);
      expect((await pay(app, checkout)).status).toBe(200);
      const { currentRevision } = await app.get(checkout);
      expect(currentRevision).toMatchObject({ discount: 20, total: 714.81 });
      expect(currentRevision.components[0].lines.find(({ label }: { label: string }) => label === "Savings").values).toEqual(["AUD 165.19 less than the hotel's usual price"]);
    });

    it.each([734.81, 714.8, 714.82])("opens nothing when Nuitée would charge %s", async (sellingPriceToUser) => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      app.supplier.reply(prebook, held({ sellingPriceToUser }));
      await expectFullPrice(app, checkout, await pay(app, checkout));
      expect(await useOf(checkout)).toBe("Released");
    });

    it.each(["an outage", "no charged amount"])("frees the use and keeps the coupon after %s", async (problem) => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      if (problem === "an outage") app.supplier.fail(prebook);
      else app.supplier.reply(prebook, held({ sellingPriceToUser: undefined }));
      expect(codeOf(await pay(app, checkout, "same-key"))).toEqual([502, "supplier_unavailable"]);
      expect(await useOf(checkout)).toBe("Released");
      expect(await app.get(checkout)).toMatchObject({ status: "ReadyForPayment", currentRevision: { discount: 20 } });
      app.supplier.reply(prebook, held());
      expect((await pay(app, checkout, "same-key")).status).toBe(200);
      expect(await useOf(checkout)).toBe("Reserved");
    });

    it.each([
      // 10% of the new price.
      [{ benefit: { kind: "percentage", value: 10, maximum: 100 } }, 73.48, 750, { price: 750, discount: 75, total: 675 }],
      [{ minimumSpend: 700 }, 20, 690, { price: 690, discount: 0, total: 690 }],
    ] as [Partial<CouponInput>, number, number, object][])("works the discount out again when the price changes: %j", async (change, before, price, expected) => {
      const app = start();
      const checkout = await discounted(app, (await issue(app, change)).code);
      expect((await app.get(checkout)).currentRevision.discount).toBe(before);
      app.supplier.reply(prebook, held({ price, sellingPriceToUser: price - before }));
      expect(codeOf(await pay(app, checkout))).toEqual([409, "price_acceptance_required"]);
      expect(await app.get(checkout)).toMatchObject({ status: "AwaitingAcceptance", acceptance: null, payments: [], currentRevision: { number: 3, ...expected } });
      expect(await useOf(checkout)).toBe("Released");
    });

    it("reserves one use and opens one payment for a request sent twice at once", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      const replies = await Promise.all([pay(app, checkout, "same"), pay(app, checkout, "same"), pay(app, checkout)]);
      // Whoever does not get the page is told to ask again.
      for (const { status } of replies) expect([200, 202]).toContain(status);
      expect((await pay(app, checkout, "same")).body.paymentSession.paymentUrl).toContain("/pay/");
      expect(app.supplier.count(prebook)).toBe(1);
      expect((await app.get(checkout)).payments).toHaveLength(1);
      expect(await useOf(checkout)).toBe("Reserved");
    });

    it("gives the last use to one of two checkouts", async () => {
      const apps = [start(), start()];
      const { code } = await issue(apps[0]!);
      const checkouts = [await discounted(apps[0]!, code), await discounted(apps[1]!, code)];
      const replies = await Promise.all([0, 1].map((index) => pay(apps[index]!, checkouts[index]!)));
      expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
      const lost = replies.findIndex(({ status }) => status === 409);
      await expectFullPrice(apps[lost]!, checkouts[lost]!, replies[lost]!);
      expect(apps[lost]!.supplier.count(prebook)).toBe(0);
      expect(codeOf(await put(apps[lost]!, checkouts[lost]!, code))).toEqual([409, "coupon_used_up"]);
    });

    it("keeps the discounts of all uses within the budget", async () => {
      const [first, second] = [start(), start()];
      const { code } = await issue(first, { usageLimit: 5, budget: 39.99 });
      await first.openPayment(await discounted(first, code));
      expect(codeOf(await put(second, await second.acceptOffer(true), code))).toEqual([409, "coupon_used_up"]);
    });

    it("opens nothing when the coupon is taken off while Nuitée answers", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      app.supplier.answer(prebook, async () => {
        expect((await put(app, checkout, null)).status).toBe(200);
        return Response.json(held());
      });
      const reply = await pay(app, checkout);
      expect(codeOf(reply)).toEqual([409, "price_acceptance_required"]);
      expect(await app.get(checkout)).toMatchObject(fullPrice);
      expect(await useOf(checkout)).toBe("Released");
    });

    it("opens nothing for a checkout without a coupon when one is put on meanwhile", async () => {
      const app = start();
      const { code } = await issue(app);
      const checkout = await app.acceptOffer(true);
      app.supplier.answer(prebook, async () => {
        expect((await put(app, checkout, code)).status).toBe(200);
        return new Response(recording("hotel-prebook"));
      });
      const reply = await pay(app, checkout);
      expect(codeOf(reply)).toEqual([409, "price_acceptance_required"]);
      expect(reply.body.checkout).toMatchObject({ status: "AwaitingAcceptance", payments: [], currentRevision: { number: 2, total: 714.81 } });
      expect((await app.get(checkout)).payments).toEqual([]);
    });

    it("does not ask for an acceptance it already has", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      app.supplier.answer(prebook, async () => {
        await app.accept((await put(app, checkout, null)).body);
        return Response.json(held());
      });
      const reply = await pay(app, checkout, "same-key");
      expect(codeOf(reply)).toEqual([409, "checkout_not_awaiting_acceptance"]);
      expect(reply.body.checkout).toMatchObject({ status: "ReadyForPayment", payments: [], currentRevision: { total: 734.81 } });
      app.supplier.reply(prebook, recording("hotel-prebook"));
      expect((await pay(app, checkout, "same-key")).body.payments).toMatchObject([{ amount: 734.81 }]);
    });

    it("leaves the payment alone that was opened meanwhile", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      app.supplier.answer(prebook, async () => {
        await app.accept((await put(app, checkout, null)).body);
        app.supplier.reply(prebook, recording("hotel-prebook"));
        expect((await pay(app, checkout)).status).toBe(200);
        return Response.json(held());
      });
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const reply = await pay(app, checkout);
      errors.mockRestore();
      expect(codeOf(reply)).toEqual([409, "checkout_not_ready_for_payment"]);
      expect(await app.get(checkout)).toMatchObject({ status: "PaymentPending", payments: [{ amount: 734.81 }] });
      expect(await useOf(checkout)).toBe("Released");
    });

    it("asks again when the offer got a new price after it was last compared with what was accepted", async () => {
      // Another checkout for the same offer can save a new price between our comparison and the hold.
      let reads = 0;
      const app = startJourney({
        ...database.db,
        one: async (sql, values) => {
          if (sql.startsWith("select payload from booking.supplier_offers") && ++reads === 3) {
            await database.db.run("update booking.supplier_offers set payload = jsonb_set(payload::jsonb, '{total}', '750')::text");
          }
          return database.db.one(sql, values);
        },
      });
      const checkout = await app.acceptOffer(true);
      app.supplier.reply(prebook, recording("hotel-prebook").replace("734.81", "750.00"));
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      reads = 0;
      const reply = await pay(app, checkout);
      errors.mockRestore();
      expect(codeOf(reply)).toEqual([409, "price_acceptance_required"]);
      expect(await app.get(checkout)).toMatchObject({ status: "AwaitingAcceptance", payments: [], currentRevision: { number: 2, total: 750 } });
      expect(await database.db.query("select 1 from booking.supplier_prebooks")).toEqual([]);
      expect(app.supplier.count(prebook)).toBe(1);
    });

    it("hears from the Nuitée adapter itself that a voucher was refused", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const { offerId } = (await app.get(checkout)).components[0];
      const offer = (await findOffer(database.db, offerId))!;
      const hold = (code: string | null) => supplierCheckout(app.services.suppliers, "LiteAPI").hold(offer, {} as Party, code, app.services.now(), []).catch((error: unknown) => error);
      app.supplier.reply(prebook, { error: { code: 4002, description: "voucher is not active" } }, 400);
      expect(await hold("RTGT-2222222222")).toBe("voucher_refused");
      expect(await hold(null)).toMatchObject({ kind: "Rejected", supplierCode: "4002" });
    });

    it("carries on with the same hold after a crash before payment opened", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      await database.db.run(`create function booking.stop() returns trigger language plpgsql as $$ begin raise exception 'stopped'; end $$`);
      await database.db.run("create trigger stop before insert on booking.payment_attempts for each row execute function booking.stop()");
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await pay(app, checkout)).status).toBe(500);
      } finally {
        errors.mockRestore();
        await database.db.run("drop function booking.stop() cascade");
      }
      expect(await useOf(checkout)).toBe("Released");
      app.advance(3);
      expect((await pay(app, checkout)).status).toBe(200);
      expect(app.supplier.count(prebook)).toBe(1);
      expect(await useOf(checkout)).toBe("Reserved");
    });

    it("sweeps up a use that a crash left behind, but never one that is being paid for", async () => {
      const [app, paying] = [start(), start()];
      app.supplier.paymentStatus = "requires_payment_method";
      const { id, code } = await issue(app, { usageLimit: 2 });
      const [checkout, open] = [await discounted(app, code), await discounted(paying, code)];
      await paying.openPayment(open);
      await database.db.run("insert into booking.coupon_uses values ($1, $2, 20, 'Reserved', $3, $3)", [checkout.id, id, app.services.now()]);
      app.advance(14);
      await sweepCheckouts(app.services);
      expect(await useOf(checkout)).toBe("Reserved");
      app.advance(2);
      await sweepCheckouts(app.services);
      expect(await useOf(checkout)).toBe("Released");
      expect(await useOf(open)).toBe("Reserved");
    });

    it("frees the other uses, and erases what is due, when one use cannot be freed", async () => {
      const apps = [start(), start()];
      const { id, code } = await issue(apps[0]!, { usageLimit: 2 });
      const [stuck, next] = [await discounted(apps[0]!, code), await discounted(apps[1]!, code)];
      const { services } = apps[0]!;
      for (const [index, { id: checkoutId }] of [stuck, next].entries()) {
        await database.db.run("insert into booking.coupon_uses values ($1, $2, 20, 'Reserved', $3, $3)", [checkoutId, id, new Date(services.now().getTime() + index)]);
      }
      const unpaid = start();
      const abandoned = await unpaid.acceptOffer(true);
      await unpaid.openPayment(abandoned);
      apps[0]!.supplier.paymentStatus = "requires_payment_method";
      await database.db.run("update booking.supplier_prebooks set expires_at = '2026-12-26'");
      apps[0]!.advance(16);
      await database.db.run(`create function booking.stop() returns trigger language plpgsql as $$ begin raise exception 'stopped'; end $$`);
      await database.db.run(`create trigger stop before update on booking.coupon_uses for each row when (old.checkout_session_id = '${stuck.id}') execute function booking.stop()`);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      let failure: unknown;
      let logged: unknown[][] = [];
      try {
        await sweepCheckouts(services).catch((error: unknown) => { failure = error; });
        logged = errors.mock.calls;
        expect([await useOf(stuck), await useOf(next)]).toEqual(["Reserved", "Released"]);
        expect(await database.db.one("select protected_details as details from booking.supplier_prebooks where checkout_id = $1", [abandoned.id])).toEqual({ details: null });
        expect(failure).toBeUndefined();
        expect(logged.map(([line]) => JSON.parse(line as string))).toEqual([
          { message: "coupon use could not be released", checkoutId: stuck.id, error: "error: stopped" }]);
      } finally {
        errors.mockRestore();
        await database.db.run("drop function booking.stop() cascade");
      }
    });

    it("lets a slow attempt neither take nor free the use of a newer one", async () => {
      const app = start();
      const checkout = await discounted(app, (await issue(app)).code);
      const slow = (await loadCheckout(database.db, checkout.id))!;
      const first = (await reserveUse(app.services, slow))!;
      const second = (await reserveUse(app.services, slow))!;
      await releaseUse(database.db, app.services.now(), checkout.id, first.at);
      expect(await useOf(checkout)).toBe("Reserved");
      await releaseUse(database.db, app.services.now(), checkout.id, second.at);
      expect(await useOf(checkout)).toBe("Released");
      await put(app, checkout, null);
      await expect(reserveUse(app.services, slow)).rejects.toBeInstanceOf(StaleCheckout);
      expect(await useOf(checkout)).toBe("Released");
    });

    it("frees a use left behind when the coupon is taken off", async () => {
      const app = start();
      const { id, code } = await issue(app);
      const checkout = await discounted(app, code);
      await database.db.run("insert into booking.coupon_uses values ($1, $2, 20, 'Reserved', $3, $3)", [checkout.id, id, app.services.now()]);
      await put(app, checkout, null);
      expect(await useOf(checkout)).toBe("Released");
    });
  });

  /** The payment page of a checkout with a coupon, which has one use unless told otherwise. */
  const opened = async (change?: Partial<CouponInput>, options?: Parameters<typeof start>[0]) => {
    const app = start(options);
    const { code } = await issue(app, change);
    const checkout = await discounted(app, code);
    return { app, code, checkout, page: await app.openPayment(checkout) };
  };
  const bookingWith = (change: object) => {
    const { data } = JSON.parse(recording("hotel-booking"));
    return { data: { ...data, ...change } };
  };

  const watched = () => {
    const asked: string[] = [];
    const watching = (db: Db): Db => ({
      query: (sql, values) => (asked.push(sql), db.query(sql, values)), one: (sql, values) => (asked.push(sql), db.one(sql, values)),
      run: (sql, values) => (asked.push(sql), db.run(sql, values)), transaction: (work) => db.transaction((tx) => work(watching(tx))),
    });
    return { asked, db: watching(database.db) };
  };

  describe("a use follows its booking", () => {
    it("is free again when the customer gives up", async () => {
      const { app, code, checkout, page } = await opened();
      app.supplier.paymentStatus = "requires_payment_method";
      await app.ok("POST", `${page}/cancel`);
      expect(await useOf(checkout)).toBe("Released");
      const other = start();
      await other.openPayment(await discounted(other, code));
    });

    /** The customer cancelled in one tab, but its form is still open in another. */
    const cancelled = async (change: Partial<CouponInput> = {}) => {
      const booking = await opened(change);
      booking.app.supplier.paymentStatus = "requires_payment_method";
      await booking.app.ok("POST", `${booking.page}/cancel`);
      expect(await useOf(booking.checkout)).toBe("Released");
      return booking;
    };
    const refundOwed = {
      status: "RequiresSupport", recoveryCaseCount: 1, payments: [{ status: "RefundRequired", amount: 714.81 }],
      components: [{ status: "RefundRequired", failureCode: "coupon_used_up", refund: { amount: 714.81, currency: "AUD" } }],
    };

    it("is taken back when they had paid after all", async () => {
      const { app, checkout, page } = await cancelled();
      app.supplier.paymentStatus = "processing";
      await app.ok("POST", `${page}/complete`);
      expect(await useOf(checkout)).toBe("Reserved");
      app.supplier.paymentStatus = "succeeded";
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", payments: [{ amount: 714.81 }] });
      expect(await useOf(checkout)).toBe("Used");
    });

    it.each([{ usageLimit: 1 }, { usageLimit: 5, budget: 39.99 }])("is not taken back when none is left, so the payment is refunded (%j)", async (change) => {
      const { app, code, checkout, page } = await cancelled(change);
      const other = start();
      const theirs = await discounted(other, code);
      await other.openPayment(theirs);
      app.supplier.paymentStatus = "processing";
      await app.ok("POST", `${page}/complete`);
      expect([await useOf(checkout), await useOf(theirs)]).toEqual(["Released", "Reserved"]);
      app.supplier.paymentStatus = "succeeded";
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
      app.advance(4);
      await sweepCheckouts(app.services);
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("support");
      expect(await app.get(checkout)).toMatchObject(refundOwed);
      expect(await database.db.query("select reason from booking.booking_recovery_cases where checkout_session_id = $1", [checkout.id])).toEqual([{ reason: "refund_required" }]);
      expect(app.supplier.count(bookHotel)).toBe(0);
      expect([await useOf(checkout), await useOf(theirs)]).toEqual(["Released", "Reserved"]);
    });

    it("goes to one of two old forms that are paid at the same time", async () => {
      const first = await cancelled();
      const app = start();
      const checkout = await discounted(app, first.code);
      app.supplier.reply(prebook, held({ transactionId: "another-transaction" }));
      app.supplier.reply(bookHotel, bookingWith({ bookingId: "hotel-booking-2" }));
      const second = { app, checkout, page: await app.openPayment(checkout) };
      app.supplier.paymentStatus = "requires_payment_method";
      await app.ok("POST", `${second.page}/cancel`);
      const both = [first, second];
      for (const { app: { supplier } } of both) supplier.paymentStatus = "succeeded";
      expect((await Promise.all(both.map((one) => one.app.ok("POST", `${one.page}/complete`)))).map(({ status }) => status).sort()).toEqual(["confirmed", "support"]);
      expect((await Promise.all(both.map((one) => useOf(one.checkout)))).sort()).toEqual(["Released", "Used"]);
      expect(first.app.supplier.count(bookHotel) + app.supplier.count(bookHotel)).toBe(1);
    });

    it("is never held twice when an old form is paid while a new payment opens", async () => {
      const { app, code, checkout, page } = await cancelled();
      const other = start();
      const theirs = await discounted(other, code);
      app.supplier.paymentStatus = "succeeded";
      await Promise.all([app.ok("POST", `${page}/complete`), pay(other, theirs)]);
      expect([await useOf(checkout), await useOf(theirs)].filter((status) => status === "Reserved" || status === "Used")).toHaveLength(1);
    });

    it.each([
      ["cancelled payment", "Released", (app: App) => { app.supplier.paymentStatus = "canceled"; }],
      ["declined booking", "Released", (app: App) => app.supplier.reply(bookHotel, { error: { code: 2001, description: "sold out" } }, 400)],
      ["lost answer", "Reserved", (app: App) => app.supplier.fail(bookHotel)],
      ["pending booking", "Used", (app: App) => app.supplier.reply(bookHotel, bookingWith({ status: "PENDING" }))],
      ["confirmed booking", "Used", () => {}],
    ] as [string, string, (app: App) => void][])("after a %s it is %s", async (_, status, prepare) => {
      const { app, checkout, page } = await opened();
      prepare(app);
      await app.ok("POST", `${page}/complete`);
      expect(await useOf(checkout)).toBe(status);
    });

    it("is free again when a pending booking fails", async () => {
      const { app, checkout, page } = await opened();
      app.supplier.reply(bookHotel, bookingWith({ status: "PENDING" }));
      app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", bookingWith({ status: "FAILED" }));
      await app.ok("POST", `${page}/complete`);
      await checkBookings(app.services);
      expect((await app.get(checkout)).components[0]).toMatchObject({ status: "RefundRequired", refund: { amount: 714.81 } });
      expect(await useOf(checkout)).toBe("Released");
    });

    it("stays used when the booking is cancelled", async () => {
      const { app, code, checkout, page } = await opened();
      await app.ok("POST", `${page}/complete`);
      const other = start();
      expect(codeOf(await put(other, await other.acceptOffer(true), code))).toEqual([409, "coupon_used_up"]);
      app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", bookingWith({ status: "CANCELLED" }));
      expect((await app.ok("POST", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`, { acceptedRefundAmount: 0 })).status).toBe("Cancelled");
      expect(await useOf(checkout)).toBe("Used");
    });

    it("costs checkouts without a coupon no query", async () => {
      const { asked, db } = watched();
      const app = startJourney(db);
      await app.ok("POST", `${await app.openPayment(await app.acceptOffer(true))}/complete`);
      // Loading a checkout reads its coupon's code in the same query.
      expect(asked.filter((sql) => /booking\.coupon/.test(sql) && !/from booking\.checkout_sessions s\b/.test(sql))).toEqual([]);
    });

    it("lists a trip's checkouts with their codes in one query, however many there are", async () => {
      const { asked, db } = watched();
      const app = startJourney(db);
      app.supplier.paymentStatus = "requires_payment_method";
      const { code } = await issue(app, { usageLimit: 2 });
      const first = await discounted(app, code);
      await app.openPayment(first);
      const { tripId } = await app.get(first);
      const list = async () => {
        asked.length = 0;
        const found = await app.ok("GET", `/checkouts?tripId=${tripId}`);
        return { codes: found.map((item: any) => item.currentRevision.couponCode), queries: asked.length };
      };
      const one = await list();
      expect(one.codes).toEqual([code]);
      await app.openPayment(await discounted(app, code));
      await database.db.run("update booking.checkout_sessions set trip_id = $1", [tripId]);
      expect(await list()).toEqual({ codes: [code, code], queries: one.queries });
    });
  });

  describe("refunds", () => {
    const refundable = (amount: number, change: object = {}) => bookingWith({
      cancellationPolicies: { refundableTag: "RFN", cancelPolicyInfos: amount === 734.81 ? [] : [{ cancelTime: "2026-12-01 00:00:00", amount: 734.81 - amount }] }, ...change,
    });
    /** Booked, with a hotel that gives this much back. */
    const booked = async (refund: number, change?: object) => {
      const booking = await opened();
      await booking.app.ok("POST", `${booking.page}/complete`);
      booking.app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", refundable(refund, change));
      booking.app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", bookingWith({ status: "CANCELLED" }));
      const path = `/checkouts/${booking.checkout.id}/components/${booking.checkout.componentId}`;
      return { ...booking, quote: () => booking.app.ok("GET", `${path}/cancellation-quote`), cancel: (acceptedRefundAmount: number | null) => booking.app.send("POST", `${path}/cancellation`, { acceptedRefundAmount }) };
    };

    it.each([[734.81, 714.81, 0], [400, 380, 334.81], [20, 0, 714.81], [15, 0, 714.81], [0, 0, 714.81]])(
      "gives back what the hotel does less the discount: %s becomes %s, with a fee of %s", async (supplier, refundAmount, cancellationFee) => {
        const { app, checkout, quote, cancel } = await booked(supplier);
        // Switching coupons off changes nothing for bookings already made.
        app.services.couponsEnabled = false;
        expect(await quote()).toEqual({ canCancel: true, isEstimate: false, refundAmount, cancellationFee, currency: "AUD", reasonCode: null, isAirlineChange: false, serviceFee: null });
        if (supplier > 0) expect(codeOf(await cancel(supplier))).toEqual([409, "cancellation_quote_changed"]);
        const cancelled = await cancel(refundAmount);
        expect(cancelled.status).toBe(200);
        expect(cancelled.body).toMatchObject({ status: "Cancelled", components: [{ refund: refundAmount === 0 ? null : { amount: refundAmount, fee: cancellationFee, currency: "AUD" } }] });
      });

    it("never records more paid back than was charged", async () => {
      const { app, checkout, cancel } = await booked(734.81);
      await cancel(714.81);
      const record = (amount: number) => payRefund(app.services, checkout.id, checkout.componentId, amount, "staff-1");
      expect(await record(714.82)).toBe("refund_amount_invalid");
      expect(await record(714.81)).toBeNull();
      expect((await app.get(checkout)).payments).toMatchObject([{ status: "Refunded", amount: 714.81, refundedAmount: 714.81 }]);
    });

    it("leaves a refund in another currency to staff", async () => {
      const { app, quote, cancel } = await booked(734.81, { currency: "NZD" });
      expect(await quote()).toEqual({ canCancel: false, isEstimate: false, refundAmount: null, cancellationFee: null, currency: null, reasonCode: "refund_currency_differs", isAirlineChange: false, serviceFee: null });
      expect(codeOf(await cancel(null))).toEqual([409, "refund_currency_differs"]);
      expect(app.supplier.count("PUT /v3.0/bookings/hotel-booking-1")).toBe(0);
    });

    it("owes what was charged for a booking that was never made", async () => {
      const { app, checkout, page } = await opened();
      app.supplier.reply(bookHotel, { error: { code: 2001, description: "sold out" } }, 400);
      await app.ok("POST", `${page}/complete`);
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ refund: { amount: 714.81 } }] });
      expect(await payRefund(app.services, checkout.id, checkout.componentId, 734.81, "staff-1")).toBe("refund_amount_invalid");
    });

    it("tells the customer by email what they paid", async () => {
      const email = "coupon@b.co";
      const { app, page } = await opened({}, { subject: await createAccount(database, email, "a long enough password") });
      app.supplier.reply(bookHotel, { error: { code: 2001, description: "sold out" } }, 400);
      await app.ok("POST", `${page}/complete`);
      const mail = mailbox();
      app.advance(1);
      await deliverCustomerMessages({ ...app.services, sendCustomerMessage: customerMessageSender(mail.sendEmail, database.db, "https://app.example.test/esims/mine") });
      const text = mail.emails.map(renderText).join("\n");
      expect(text).toContain("AUD 714.81");
      expect(text).not.toContain("734.81");
    });
  });

  describe("shown to the customer", () => {
    it("lists their own coupons that work today, and nothing about why or by whom", async () => {
      const [app, other] = [start(), start()];
      expect(codeOf(await app.send("GET", "/me/coupons"))).toEqual([409, "profile_required"]);
      expect((await app.everyone.send("GET", "/me/coupons")).status).toBe(401);
      await app.prepare(true);
      await other.prepare(true);
      const customerId = await customerOf(app);
      const fixed = await issue(app, { customerId, minimumSpend: 100 });
      const percentage = await issue(app, { customerId, benefit: { kind: "percentage", value: 12.5, maximum: 50 }, endsOn: "2027-07-01" });
      await issue(app);
      await issue(app, { customerId: await customerOf(other) });
      await alter((await issue(app, { customerId })).id, "status = 'Inactive'");
      const common = { currency: "AUD", terms: "One per stay." };
      expect(await app.ok("GET", "/me/coupons")).toEqual([
        { ...common, code: fixed.code, kind: "fixed_amount", value: 20, maximumDiscount: null, minimumSpend: 100, endsOn: "2027-06-30" },
        { ...common, code: percentage.code, kind: "percentage", value: 12.5, maximumDiscount: 50, minimumSpend: 0, endsOn: "2027-07-01" },
      ]);
      app.services.couponsEnabled = false;
      expect(await app.ok("GET", "/me/coupons")).toEqual([]);
    });

    it.each([["en-AU", ["Price", "Discount", "Total to pay now"]], ["de", ["Preis", "Rabatt", "Jetzt zu zahlen"]]] as const)(
      "adds up the price on the payment page, in %s", async (locale, labels) => {
        const app = start();
        const { code } = await issue(app);
        const checkout = await discounted(app, code);
        await database.db.run("update booking.checkout_sessions set customer_locale = $1", [locale]);
        const { body } = await app.page(await app.openPayment(checkout));
        const rows = [...body.matchAll(/<div class="(?:part|total)"><span>(.*?)<\/span><(?:bdi|strong)>(.*?)<\/(?:bdi|strong)><\/div>/g)].map(([, label, amount]) => [label, amount]);
        const [price, discount, total] = locale === "de" ? ["734,81", "20,00", "714,81"] : ["734.81", "20.00", "714.81"];
        expect(rows).toEqual([[labels[0], `AUD ${price}`], [labels[1], `−AUD ${discount}`], [labels[2], `AUD ${total}`]]);
        expect(body).toContain('data-amount="714.81"');
        expect(body).not.toContain(code);
      });

    it("shows the total alone without a coupon", async () => {
      const app = start();
      const { body } = await app.page(await app.openPayment(await app.acceptOffer(true)));
      expect(body).not.toMatch(/class="part"|Discount/);
      expect(body).toContain("AUD 734.81");
    });
  });
});
