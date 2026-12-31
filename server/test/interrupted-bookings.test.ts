import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
const duplicate = { error: { code: 4005, description: "duplicate client reference" } };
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
    await vi.waitFor(() => expect(app.supplier.count(route)).toBe(1));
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
  const foundCases = () => database.db.query<{ id: string; reason: string; note: string }>(
    `select o.id, o.reason, e.note from booking.operational_cases o left join booking.problem_case_events e on e.case_id = o.id and e.action = 'Commented'`);
  const emailsOf = async (checkout: JourneyCheckout) => (await database.db.query<{ template: string }>(
    "select template from booking.notification_outbox where checkout_id = $1", [checkout.id])).map(({ template }) => template);
  const unknown = { status: "RequiresSupport", recoveryCaseCount: 1, components: [{ status: "RequiresSupport", failureCode: "booking_outcome_unknown" }] };

  describe("a paid hotel", () => {
    it("is finished although payment opened long ago", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      app.supplier.reply(bookHotel, duplicate, 400);
      app.supplier.reply(findHotel, { data: [{ bookingId: "hotel-booking-1" }] });
      await pass(app, 6);
      // The first attempt may still be running.
      expect(app.supplier.count(bookHotel)).toBe(1);
      expect((await app.get(checkout)).status).toBe("BookingPending");
      await pass(app, 174);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0, components: [{ status: "Confirmed" }], payments: [{ status: "Captured" }] });
      expect(app.supplier.count(bookHotel)).toBe(2);
    });

    it("is resumed once by jobs that run at the same time", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app);
      app.advance(8);
      app.supplier.reply(bookHotel, recording("hotel-booking"));
      await Promise.all([1, 2, 3].map(() => sweepCheckouts(app.services)));
      await sweepCheckouts(app.services);
      expect((await app.get(checkout)).status).toBe("Completed");
      expect(app.supplier.count(bookHotel)).toBe(2);
    });

    it("is never called failed when the supplier refuses the second attempt", async () => {
      const app = start();
      const { checkout } = await interruptedHotel(app, 5);
      app.supplier.reply(bookHotel, refusal, 400);
      app.supplier.reply(findHotel, { data: [] });
      await pass(app, 30);
      expect(await app.get(checkout)).toMatchObject({ ...unknown, payments: [{ status: "Captured" }] });
    });

    it.each([refusal, { error: { code: 2014, description: "payment not completed" } }])("is confirmed when the supplier refuses the second attempt but has the first (%j)", async (reply) => {
      const app = start();
      const { checkout } = await interruptedHotel(app, 5);
      app.supplier.reply(bookHotel, reply, 400);
      app.supplier.reply(findHotel, { data: [{ bookingId: "hotel-booking-1" }] });
      await pass(app, 30);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", recoveryCaseCount: 0 });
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

  it("never calls a flight failed when only the second attempt was refused", async () => {
    const app = start();
    const route = "POST /v3.0/flights/bookings/";
    const checkout = await app.acceptOffer(false);
    await cutShort(app, await app.openPayment(checkout), route);
    app.supplier.reply(route, refusal, 400);
    await pass(app, 10);
    expect(await app.get(checkout)).toMatchObject(unknown);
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
      await vi.waitFor(() => expect(app.supplier.count(order)).toBe(1));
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
