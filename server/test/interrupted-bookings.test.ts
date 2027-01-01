import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { claimOrder, findPrebookByPayment } from "../src/booking/prebooks.ts";
import { completePayment } from "../src/booking/service.ts";
import { changeCase } from "../src/booking/cases.ts";
import { findLostOrders } from "../src/booking/lost-orders.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { runJobs } from "../src/jobs.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { duffelOrder, recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const bookHotel = "POST /v3.0/rates/book";
const findHotel = "GET /v3.0/bookings";
const order = "POST /air/orders";
const findOrder = "GET /air/orders";
const refusal = { error: { code: 2001, description: "prebook expired" } };

describe("bookings that were cut short", () => {
  const database = useDatabase();
  // The recorded replies reuse supplier references, which the database rightly allows only once.
  beforeEach(() => database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers,
    booking.idempotency_records, booking.notification_outbox, booking.booking_versions, booking.operational_cases, booking.problem_case_events cascade`));
  const start = (options?: Parameters<typeof startJourney>[1]) => startJourney(database.db, options);
  type App = ReturnType<typeof start>;

  const jobs = (app: App) => runJobs({ ...testServices(database.db), ...app.services });
  /** Every job, once a minute. */
  const pass = async (app: App, minutes: number, each: (minute: number) => void = () => {}) => {
    for (let minute = 1; minute <= minutes; minute++) {
      app.advance(1);
      await jobs(app);
      each(minute);
    }
  };
  /** The customer pays, and we stop while the supplier is still answering. */
  const cutShort = async (app: App, page: string, route: string) => {
    app.supplier.answer(route, () => new Promise(() => {}));
    void app.everyone.send("POST", `${page}/complete?confirmed=true`);
    await vi.waitFor(() => expect(app.supplier.count(route)).toBe(1), { timeout: 10_000 });
  };
  const interruptedHotel = async (app: App, afterMinutes = 40) => {
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    app.advance(afterMinutes);
    await cutShort(app, page, bookHotel);
    return { checkout, page };
  };
  const eraseDetails = (checkout: JourneyCheckout) =>
    database.db.run("update booking.supplier_prebooks set protected_details = null where checkout_id = $1", [checkout.id]);
  const casesOf = (checkout: JourneyCheckout) => database.db.query<{ id: string; reason: string; resolved: boolean }>(
    "select id, reason, resolved_at is not null as resolved from booking.booking_recovery_cases where checkout_session_id = $1 order by created_at", [checkout.id]);
  const prebookOf = async (checkout: JourneyCheckout) => {
    const { reference } = (await database.db.one<{ reference: string }>(
      "select payment_reference as reference from booking.supplier_prebooks where checkout_id = $1", [checkout.id]))!;
    return findPrebookByPayment(database.db, reference);
  };
  const foundCases = () => database.db.query<{ id: string; reason: string; note: string }>(
    `select o.id, o.reason, e.note from booking.operational_cases o left join booking.problem_case_events e on e.case_id = o.id and e.action = 'Commented'`);
  const emailsOf = async (checkout: JourneyCheckout) => (await database.db.query<{ template: string }>(
    "select template from booking.notification_outbox where checkout_id = $1", [checkout.id])).map(({ template }) => template);
  const unknown = { status: "RequiresSupport", recoveryCaseCount: 1, components: [{ status: "RequiresSupport", failureCode: "booking_outcome_unknown" }] };

  describe("a paid hotel", () => {
    const isThere = { data: [{ bookingId: "hotel-booking-1" }] };

    it("is finished although payment opened long ago", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      // Sending it again would work, and could book it twice.
      app.supplier.reply(bookHotel, recording("hotel-booking"));
      app.supplier.reply(findHotel, isThere);
      await pass(app, 6);
      // The first attempt may still be running.
      expect(app.supplier.count(findHotel)).toBe(0);
      expect((await app.get(checkout)).status).toBe("BookingPending");
      await pass(app, 174);
      expect(app.supplier.count(bookHotel)).toBe(1);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0, components: [{ status: "Confirmed" }], payments: [{ status: "Captured" }] });
    });

    it("is looked up once by jobs that run at the same time", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      app.advance(8);
      app.supplier.reply(bookHotel, recording("hotel-booking"));
      app.supplier.reply(findHotel, isThere);
      await Promise.all([1, 2, 3].map(() => sweepCheckouts(app.services)));
      await sweepCheckouts(app.services);
      expect([app.supplier.count(bookHotel), app.supplier.count(findHotel)]).toEqual([1, 1]);
      expect((await app.get(checkout)).status).toBe("Completed");
    });

    it.each([[{ data: [] }, 200], [{ error: { code: 500 } }, 500]])("goes to staff, never ordered again, when it was cut short and is not found (%j)", async (reply, status) => {
      const app = start();
      const { checkout } = await interruptedHotel(app, 5);
      app.supplier.reply(bookHotel, recording("hotel-booking"));
      app.supplier.reply(findHotel, reply, status);
      await pass(app, 30);
      expect(app.supplier.count(bookHotel)).toBe(1);
      expect(await app.get(checkout)).toMatchObject({ ...unknown, payments: [{ status: "Captured" }] });
    });

    describe.each([
      { code: 2014, description: "booking incomplete, booking data was not updated", message: "booking incomplete" },
      { code: 2014, description: "payment status save failed", message: "booking incomplete" },
      { code: 2014, message: "booking incomplete" }, { code: 2014 },
      { code: 2013, description: "booking failed, provider booking response is invalid", message: "booking failed" }, { code: 2013, message: "booking failed" },
      { code: 5000, description: "payment transaction id save failed", message: "unable to process request" }, { code: 5000 },
    ])("answered with %j", (error) => {
      const answered = async (found: object) => {
        const app = start();
        const checkout = await app.acceptOffer(true);
        const page = await app.openPayment(checkout);
        app.supplier.reply(bookHotel, { error }, 400);
        app.supplier.reply(findHotel, found);
        await app.ok("POST", `${page}/complete`);
        await pass(app, 30);
        expect(app.supplier.count(bookHotel)).toBe(1);
        return app.get(checkout);
      };
      it("is confirmed when it is there", async () => expect(await answered(isThere)).toMatchObject({ status: "Completed", recoveryCaseCount: 0 }));
      it("goes to staff when it is not", async () => expect(await answered({ data: [] })).toMatchObject({ ...unknown, payments: [{ status: "Captured" }] }));
    });

    it.each([[2013, 400], [4000, 400], [4002, 400], [4003, 400], [4004, 400], [4010, 400], [40033, 400], [40034, 400], [40035, 400], [40036, 400],
      [40037, 400], [40039, 400], [4012, 410]])("is refunded when it is certainly declined (%i)", async (code, status) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const page = await app.openPayment(checkout);
      app.supplier.reply(bookHotel, { error: { code, description: "booking not confirmed" } }, status);
      await app.ok("POST", `${page}/complete`);
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", failureCode: "supplier_declined_booking" }] });
      expect(app.supplier.count(findHotel)).toBe(0);
    });

    it("can be claimed by only one attempt", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      await app.openPayment(checkout);
      const prebook = (await prebookOf(checkout))!;
      const claims = await Promise.all([1, 2, 3].map(() => claimOrder(database.db, prebook, app.services.now())));
      expect(claims.sort()).toEqual(["AlreadySent", "AlreadySent", "Claimed"]);
    });

    it.each([[isThere, { status: "Completed", recoveryCaseCount: 0 }], [{ data: [] }, unknown]])("is only looked up when another attempt claims it first (%j)", async (found, expected) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      await app.openPayment(checkout);
      app.supplier.reply(findHotel, found);
      const prebook = (await prebookOf(checkout))!;
      const { db } = app.services;
      const overtaken = { ...db, run: async (sql: string, values?: unknown[]) => {
        if (sql.includes("set ordered_at = ") && !sql.includes("null, protected")) {
          await db.run("update booking.supplier_prebooks set ordered_at = now() where id = $1", [prebook.id]);
        }
        return db.run(sql, values);
      } };
      await completePayment({ ...app.services, db: overtaken }, checkout.id, prebook.paymentReference, "page");
      expect(app.supplier.count(bookHotel)).toBe(0);
      expect(await app.get(checkout)).toMatchObject(expected);
    });

    it("is still finished when its checkout was changed while the supplier answered", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const page = await app.openPayment(checkout);
      app.supplier.answer(bookHotel, async () => {
        await database.db.run("update booking.checkout_sessions set updated_at = updated_at + interval '1 second' where id = $1", [checkout.id]);
        return new Response(recording("hotel-booking"));
      });
      await app.ok("POST", `${page}/complete`);
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0 });
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    it("is looked up, never ordered again, once its details are erased", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      await eraseDetails(checkout);
      app.supplier.reply(findHotel, { data: [{ bookingId: "hotel-booking-1" }] });
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0, components: [{ status: "Confirmed" }] });
      expect(app.supplier.count(bookHotel)).toBe(1);
      expect(new URL(app.supplier.last(findHotel).url).searchParams.get("clientReference")).toBe(`rtgt-${checkout.componentId.replaceAll("-", "")}`);
    });

    it.each([[{ data: [] }, 200], [{ error: { code: 500 } }, 500]])("goes to staff when its details are erased and nothing is found (%j)", async (reply, status) => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      await eraseDetails(checkout);
      app.supplier.reply(findHotel, reply, status);
      await pass(app, 60);
      expect(await app.get(checkout)).toMatchObject({ ...unknown, payments: [{ status: "Captured" }] });
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    it("is refunded when it was certainly never sent", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      await eraseDetails(checkout);
      await database.db.run("update booking.supplier_prebooks set ordered_at = null where checkout_id = $1", [checkout.id]);
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", failureCode: "booking_details_unavailable" }] });
    });

    it("is still refunded when it is declined after a payment that had not completed", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const page = await app.openPayment(checkout);
      app.supplier.paymentStatus = "requires_capture";
      app.supplier.reply(bookHotel, { error: { code: 2014, description: "payment not completed" } }, 400);
      expect((await app.ok("POST", `${page}/complete`)).status).toBe("unpaid");
      app.supplier.reply(bookHotel, { error: { code: 2001, description: "sold out" } }, 400);
      await app.ok("POST", `${page}/complete`);
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", failureCode: "supplier_declined_booking" }] });
    });

    const runBackfill = () => database.pool.query(readFileSync(join(import.meta.dirname, "../db/migrations/0022_bookings_cut_short.sql"), "utf8"));

    it("may have been sent when it was cut short just before the update", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      await eraseDetails(checkout);
      await database.db.run("update booking.supplier_prebooks set ordered_at = null, created_at = now() where checkout_id = $1", [checkout.id]);
      for (const _ of [1, 2]) await runBackfill();
      await database.db.run("update booking.supplier_prebooks set created_at = $2 where checkout_id = $1", [checkout.id, app.services.now()]);
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject(unknown);
    });

    it.each([
      ["confirmed", recording("hotel-booking"), 200, { status: "Completed", recoveryCaseCount: 0 }],
      ["declined", JSON.stringify(refusal), 400, { components: [{ status: "RefundRequired" }] }],
    ])("ends as it would when it is marked as ordered while it is being made (%s)", async (_, reply, status, expected) => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const page = await app.openPayment(checkout);
      let answer = (_: Response) => {};
      app.supplier.answer(bookHotel, () => new Promise((resolve) => { answer = resolve; }));
      const booking = app.ok("POST", `${page}/complete`);
      await vi.waitFor(() => expect(app.supplier.count(bookHotel)).toBe(1), { timeout: 10_000 });
      // As older code leaves it, which does not record that it has sent the order.
      await database.db.run("update booking.supplier_prebooks set ordered_at = null where checkout_id = $1", [checkout.id]);
      await runBackfill();
      answer(new Response(reply, { status }));
      await booking;
      await pass(app, 30);
      expect(await app.get(checkout)).toMatchObject(expected);
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    it("may have been sent when it was cut short before orders were recorded", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      await eraseDetails(checkout);
      await database.db.run("update booking.supplier_prebooks set ordered_at = null where checkout_id = $1", [checkout.id]);
      await database.db.run("alter table booking.supplier_prebooks drop column looked_up_at");
      await database.pool.query(readFileSync(join(import.meta.dirname, "../db/migrations/0021_lost_order_lookups.sql"), "utf8"));
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject(unknown);
    });
  });

  describe("a LiteAPI flight", () => {
    const route = "POST /v3.0/flights/bookings/";
    const confirmed = recording("flight-booking").replace("PENDING_CONFIRMATION", "CONFIRMED");

    it("goes to staff, never sent again, when it was cut short", async () => {
      const app = start();
      const checkout = await app.acceptOffer(false);
      await cutShort(app, await app.openPayment(checkout), route);
      app.supplier.reply(route, confirmed);
      await pass(app, 30);
      expect(app.supplier.count(route)).toBe(1);
      expect(await app.get(checkout)).toMatchObject({ ...unknown, payments: [{ status: "Captured" }] });
    });

    /** No answer to the first request, then this one to its repeat. */
    const repeated = async (body: string, status: number) => {
      const app = start();
      const checkout = await app.acceptOffer(false);
      const page = await app.openPayment(checkout);
      app.supplier.answer(route, async () => {
        if (app.supplier.count(route) === 1) throw new TypeError("connection reset");
        return new Response(body, { status });
      });
      await app.ok("POST", `${page}/complete`);
      await pass(app, 30);
      expect(app.supplier.count(route)).toBe(2);
      return { checkout, found: await app.get(checkout) };
    };

    it.each([
      [400, 45063, "The search session has expired"], [404, 45029, "The offer has expired"], [409, 45035, "A concurrent operation is already in progress"],
      [400, 2014, "payment not completed"], [500, 55015, "An internal server error occurred"],
    ])("goes to staff when it got no answer and its repeat is refused (%i, %i)", async (status, code, description) => {
      const warn = vi.mocked(console.warn).mockClear();
      const { checkout, found } = await repeated(JSON.stringify({ error: { code, description } }), status);
      expect(found).toMatchObject({ ...unknown, payments: [{ status: "Captured" }] });
      expect(found.components[0].refund).toBeNull();
      expect(await emailsOf(checkout)).not.toContain("booking-failed-v1");
      expect(warn.mock.calls.flat().filter((line) => String(line).includes(description))).toHaveLength(1);
    });

    it("is confirmed when its repeat succeeds", async () => {
      expect((await repeated(confirmed, 200)).found).toMatchObject({ status: "Completed", recoveryCaseCount: 0 });
    });
  });

  describe("asking about a booking that is paid but not begun", () => {
    const paid = async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      await app.openPayment(checkout);
      return { app, checkout, recover: () => app.send("POST", `/checkouts/${checkout.id}/recover`, {}) };
    };
    const booked = { status: "Completed", recoveryCaseCount: 0, components: [{ status: "Confirmed" }] };

    it("leaves it to be booked after the payment was reported", async () => {
      const { app, checkout, recover } = await paid();
      await app.ok("POST", `/checkouts/${checkout.id}/payment-return`, { completionReference: "done" });
      const before = await app.get(checkout);
      const asked = await recover();
      expect([asked.status, asked.body.status, asked.body.recoveryCaseCount]).toEqual([202, "PaymentPending", 0]);
      expect(await app.get(checkout)).toEqual(before);
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject(booked);
      expect(await casesOf(checkout)).toEqual([]);
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    it("leaves it to be booked however often it is asked, with the jobs running", async () => {
      const { app, checkout, recover } = await paid();
      for (let count = 0; count < 2; count++) expect((await recover()).status).toBeLessThan(300);
      app.advance(4);
      await Promise.all([jobs(app), recover(), jobs(app), recover()]);
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject(booked);
      expect(await casesOf(checkout)).toEqual([]);
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    it("books it when it was asked for between cancelling and paying in another tab", async () => {
      const app = start();
      const checkout = await app.acceptOffer(true);
      const page = await app.openPayment(checkout);
      app.supplier.paymentStatus = "requires_payment_method";
      await app.ok("POST", `${page}/cancel`);
      expect((await app.get(checkout)).status).toBe("Expired");
      const key = randomUUID();
      const ask = () => app.send("POST", `/checkouts/${checkout.id}/book`, {}, key);
      expect((await ask()).status).toBe(409);
      app.supplier.paymentStatus = "succeeded";
      await pass(app, 10);
      expect(await app.get(checkout)).toMatchObject(booked);
      expect(await casesOf(checkout)).toEqual([]);
      expect(app.supplier.count(bookHotel)).toBe(1);
      expect((await ask()).status).not.toBe(202);
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    describe("until long after its price was held", () => {
      const intent = "GET /v1/payment_intents/pi_test1";
      const hour = 60;
      /** Paid, and then no jobs until this many minutes after the price was held. */
      const paidLongAgo = async (minutes: number, status = "succeeded") => {
        const context = await paid();
        context.app.supplier.paymentStatus = status;
        await context.recover();
        expect(await context.app.get(context.checkout)).toMatchObject({ status: "PaymentPending", payments: [{ status: status === "succeeded" ? "Captured" : "Authorised" }] });
        context.app.advance(30 + minutes);
        return context;
      };
      const refunded = { status: "RequiresSupport", recoveryCaseCount: 1, components: [{ status: "RefundRequired", failureCode: "booking_details_unavailable" }] };

      it("asks about the payment again, then books it", async () => {
        const { app, checkout } = await paidLongAgo(5 * hour);
        const before = app.supplier.calls.length;
        await jobs(app);
        const routes = app.supplier.calls.slice(before).map(({ route }) => route).filter((route) => [intent, bookHotel].includes(route));
        expect(routes).toEqual([intent, bookHotel]);
        expect(await app.get(checkout)).toMatchObject(booked);
      });

      it("does not book it when the payment has been cancelled", async () => {
        const { app, checkout } = await paidLongAgo(5 * hour, "requires_capture");
        app.supplier.paymentStatus = "canceled";
        await pass(app, 10);
        expect(app.supplier.count(bookHotel)).toBe(0);
        const found = await app.get(checkout);
        expect(["Expired", "Failed"]).toContain(found.status);
        expect(found.components[0].refund).toBeNull();
        expect(await casesOf(checkout)).toEqual([]);
      });

      it.each(["no answer", "processing"])("waits while the payment cannot be checked (%s), then books it once", async (answer) => {
        const { app, checkout, recover } = await paidLongAgo(5 * hour);
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        if (answer === "no answer") app.supplier.fail(intent);
        else app.supplier.paymentStatus = answer;
        await pass(app, 5);
        expect(app.supplier.count(bookHotel)).toBe(0);
        expect(await app.get(checkout)).toMatchObject({ status: "PaymentPending", recoveryCaseCount: 0, payments: [{ status: "Captured" }] });
        expect((await recover()).status).toBe(202);
        app.supplier.reply(intent, { status: "succeeded", currency: "aud", amount: 73481 });
        // On the very next pass.
        await pass(app, 1);
        errors.mockRestore();
        expect(await app.get(checkout)).toMatchObject(booked);
        expect(app.supplier.count(bookHotel)).toBe(1);
      });

      it("refunds it when the payment could not be checked for a day", async () => {
        const { app, checkout } = await paidLongAgo(23 * hour);
        app.supplier.fail(intent);
        await pass(app, 3);
        expect((await app.get(checkout)).status).toBe("PaymentPending");
        app.advance(hour);
        await pass(app, 2);
        expect(await app.get(checkout)).toMatchObject(refunded);
        expect(app.supplier.count(bookHotel)).toBe(0);
      });

      it("refunds it after more than a day", async () => {
        const { app, checkout } = await paidLongAgo(24 * hour + 1);
        for (const _ of [1, 2]) await jobs(app);
        expect(app.supplier.count(bookHotel)).toBe(0);
        expect(await app.get(checkout)).toMatchObject(refunded);
        expect((await casesOf(checkout)).map(({ reason }) => reason)).toEqual(["refund_required"]);
      });

      it("books one without a payment form, which has nothing to ask about", async () => {
        const app = start({ duffel: true });
        const checkout = await app.acceptOffer(false);
        const page = await app.openPayment(checkout, { gender: "M" });
        await app.ok("POST", `/checkouts/${checkout.id}/payment-return`, { completionReference: page.split("/").at(-1) });
        app.advance(5 * hour);
        await jobs(app);
        expect(app.supplier.count(order)).toBe(1);
        expect((await app.get(checkout)).status).toBe("Completed");
      });
    });

    it("refunds it when the jobs were away until its details were erased", async () => {
      const { app, checkout, recover } = await paid();
      for (let count = 0; count < 2; count++) await recover();
      await eraseDetails(checkout);
      app.advance(3 * 24 * 60);
      await pass(app, 2);
      expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", failureCode: "booking_details_unavailable" }] });
      expect(app.supplier.count(bookHotel)).toBe(0);
    });
  });

  describe("a Duffel order", () => {
    const ourOrder = (checkout: JourneyCheckout) => ({ data: [{ ...duffelOrder, metadata: { reference: `rtgt-${checkout.componentId.replaceAll("-", "")}` } }] });
    const confirmPage = async (app: App) => {
      const checkout = await app.acceptOffer(false);
      return { checkout, page: await app.openPayment(checkout, { gender: "M" }) };
    };
    const lost = async (app: App) => {
      const { checkout, page } = await confirmPage(app);
      app.supplier.fail(order);
      app.supplier.reply(findOrder, { data: [] });
      await app.ok("POST", `${page}/complete?confirmed=true`);
      expect(await app.get(checkout)).toMatchObject(unknown);
      return checkout;
    };
    const close = async (app: App, id: string) => expect(await changeCase(database.db, app.services.now(), id, "staff-1", { action: "resolve", note: "Refunded" })).toBe(true);

    it("is looked for every 15 minutes, from the first hour on", async () => {
      const app = start({ duffel: true });
      await lost(app);
      const looked: number[] = [];
      let count = app.supplier.count(findOrder);
      await pass(app, 125, (minute) => {
        if (app.supplier.count(findOrder) > count) looked.push(minute);
        count = app.supplier.count(findOrder);
      });
      expect(looked).toEqual([1, 16, 31, 46, 61, 76, 91, 106, 121]);
    });

    it("is looked for once by jobs that run at the same time", async () => {
      const app = start({ duffel: true });
      await lost(app);
      const before = app.supplier.count(findOrder);
      await Promise.all([1, 2, 3].map(() => findLostOrders(app.services)));
      expect(app.supplier.count(findOrder)).toBe(before + 1);
    });

    it("is not hidden by asking how the booking stands meanwhile", async () => {
      const app = start({ duffel: true });
      const { checkout, page } = await confirmPage(app);
      let answer = (_: Response) => {};
      app.supplier.answer(order, () => new Promise((resolve) => { answer = resolve; }));
      const booking = app.ok("POST", `${page}/complete?confirmed=true`);
      await vi.waitFor(() => expect(app.supplier.count(order)).toBe(1), { timeout: 10_000 });
      for (let count = 0; count < 2; count++) {
        const asked = await app.send("POST", `/checkouts/${checkout.id}/recover`, {});
        expect([asked.status, asked.body.status, asked.body.recoveryCaseCount]).toEqual([202, "BookingPending", 0]);
      }
      answer(Response.json({ data: duffelOrder }));
      expect((await booking).status).toBe("confirmed");
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0 });
    });

    it("is found after someone asked about a booking that had stopped", async () => {
      const app = start({ duffel: true });
      const { checkout, page } = await confirmPage(app);
      await cutShort(app, page, order);
      app.advance(8);
      await app.send("POST", `/checkouts/${checkout.id}/recover`, {});
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ failureCode: "booking_reference_unavailable" }] });
      app.supplier.reply(findOrder, ourOrder(checkout));
      await pass(app, 1);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed", failureCode: null }] });
      expect(await casesOf(checkout)).toMatchObject([{ reason: "booking_reference_unavailable", resolved: true }]);
      expect(app.supplier.count(order)).toBe(1);
    });

    it("is not confirmed once staff have closed its case, but shown to them once", async () => {
      const app = start({ duffel: true });
      const checkout = await lost(app);
      await close(app, (await casesOf(checkout))[0]!.id);
      app.supplier.reply(findOrder, ourOrder(checkout));
      await Promise.all([findLostOrders(app.services), findLostOrders(app.services)]);
      await pass(app, 40);
      expect(await foundCases()).toMatchObject([{ reason: "order_found_after_case_closed", note: expect.stringContaining("ord_example") }]);
      const staff = app.everyone.as("staff", ["support-agent"]);
      expect((await staff.send("GET", `/staff/bookings/${checkout.id}`)).body.problemCases).toContainEqual(
        expect.objectContaining({ reason: "order_found_after_case_closed" }));
      await close(app, (await foundCases())[0]!.id);
      await pass(app, 40);
      expect(await foundCases()).toHaveLength(1);
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ status: "RequiresSupport" }] });
      expect(await emailsOf(checkout)).not.toContain("booking-confirmed-v1");
    });

    it("is not confirmed when staff close the case while it is being looked up", async () => {
      const app = start({ duffel: true });
      const checkout = await lost(app);
      app.supplier.answer(findOrder, async () => {
        await close(app, (await casesOf(checkout))[0]!.id);
        return Response.json(ourOrder(checkout));
      });
      await pass(app, 1);
      expect((await app.get(checkout)).status).toBe("RequiresSupport");
      expect(await foundCases()).toHaveLength(1);
    });
  });

  it("is confirmed when the supplier's booking was recorded but its checkout went to staff", async () => {
    const app = start();
    const { checkout } = await interruptedHotel(app, 1);
    // What asking about a booking while it was being made used to leave behind.
    app.advance(8);
    await app.send("POST", `/checkouts/${checkout.id}/recover`, {});
    await database.db.run("update booking.supplier_prebooks set status = 'Booked', booking_reference = 'hotel-booking-1', protected_details = null where checkout_id = $1", [checkout.id]);
    await pass(app, 1);
    expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed" }] });
    expect(app.supplier.count(bookHotel)).toBe(1);
  });
});
