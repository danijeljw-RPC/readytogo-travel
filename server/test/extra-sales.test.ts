import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import type { Checkout } from "../src/booking/checkout.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { applyExtras } from "../src/booking/extra-sales.ts";
import { liteApiBooked, liteApiExtra } from "../src/booking/liteapi-extras.ts";
import { failExtra, payExtraRefund, payRefund } from "../src/booking/refunds.ts";
import { enqueueCheck, loadCheckout } from "../src/booking/store.ts";
import { testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const [first, second] = ["1st additional bag prepaid", "2nd additional bag prepaid"];
const look = "GET /v3.0/flights/bookings/flight-booking-1";

describe("seats and bags that were paid for", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.notification_outbox cascade");
    await database.db.run(`insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
      values (gen_random_uuid(), 'Sandbox', 'LiteAPI', 'AU', 'Extras', true, 'docs/x', '2026-12-28', 'test', 'test', now())`);
    for (const level of ["warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    return () => { vi.restoreAllMocks(); };
  });

  /** A flight with two bags that was paid for and sent to the airline. */
  const start = async () => {
    const app = startJourney(database.db);
    const states: Record<number, string> = { 2: "requires_payment_method", 3: "requires_payment_method" };
    for (const [n, amount] of [[2, 11936], [3, 28224]] as const) app.supplier.answer(`GET /v1/payment_intents/pi_test${n}`, async () => Response.json({ status: states[n], currency: "aud", amount }));
    app.supplier.reply("POST /v3.0/flights/prebooks/flight-prebook-1/services", recording("flight-services"));
    app.supplier.reply("GET /v3.0/flights/prebooks/flight-prebook-1", recording("flight-extras"));
    app.supplier.reply("GET /v3.0/data/flights/airports/iatas/MEL", { data: [{ iata: "MEL", name: "Melbourne", tz: "Australia/Melbourne" }] });
    const checkout = await app.acceptOffer(false);
    await app.openPayment(checkout);
    const { extras } = await app.ok("GET", `/checkouts/${checkout.id}/extras`);
    const chosen = extras.filter(({ category }: any) => category === "bag").map(({ id }: any) => ({ travellerId: checkout.travellerId, extraId: id, quantity: 1 }));
    await app.ok("PUT", `/checkouts/${checkout.id}/extras`, { revisionNumber: 1, extras: chosen });
    app.advance(1);
    await app.accept(await app.get(checkout));
    const page = await app.openPayment(checkout);
    states[3] = "succeeded";

    const [{ booking }] = JSON.parse(recording("flight-booking")).data;
    const [{ booking: held }] = JSON.parse(recording("flight-services")).data;
    const [{ booking: { journey } }] = JSON.parse(recording("flight-extras")).data;
    /** What the airline says about the bags, by name. Null for an answer that does not list them. */
    const says = (bags: Record<string, string | string[]> | null, change: object = {}) => app.supplier.reply(look, { data: [{ booking: {
      ...booking, status: "CONFIRMED", journey, ...change,
      ...(bags && { bookedServices: Object.entries(bags).flatMap(([name, status]) => [status].flat().map((each) => ({ ...held.bookedServices.find((service: any) => service.name === name), status: each }))) }),
    } }] });
    const check = async (minutes = 10) => {
      app.advance(minutes);
      const { components: [component] } = (await loadCheckout(database.db, checkout.id))!;
      await enqueueCheck(database.db, component!, "Customer", "test", app.services.now());
      await checkBookings(app.services);
    };
    const shown = async () => (await app.get(checkout)).components[0].extras;
    return {
      ...app, checkout, says, check, shown,
      pay: () => app.ok("POST", `${page}/complete`),
      states: async () => Object.fromEntries((await shown()).map(({ name, status, refund }: any) => [name, refund ? [status, refund.amount, refund.paidAmount] : [status]])),
      saleOf: async (name: string): Promise<string> => (await shown()).find((each: any) => each.name === name).id,
    };
  };
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases order by created_at, id")).map(({ reason }) => reason);
  const emails = () => database.db.query<{ payload: any }>("select payload_json::json as payload from booking.notification_outbox where template = 'extras-failed-v1' order by created_at, id");

  it("are written down once the booking is sent, and wait for the airline apart from the flight", async () => {
    const app = await start();
    expect(await app.shown()).toEqual([]);
    await app.pay();
    expect(await app.states()).toEqual({ [first]: ["Waiting"], [second]: ["Waiting"] });
    app.says({ [first]: "confirmed", [second]: "requested" });
    await app.check();
    expect((await app.get(app.checkout)).components[0].status).toBe("Confirmed");
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Waiting"] });
    app.says({ [first]: "confirmed", [second]: "confirmed" });
    await app.check();
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Confirmed"] });
    const [sale] = await database.db.query("select amount, currency, passenger_index, payment_reference from booking.extra_sales order by name");
    expect(sale).toMatchObject({ amount: 81.44, currency: "AUD", passenger_index: 0, payment_reference: (await loadCheckout(database.db, app.checkout.id))!.payments.at(-1)!.providerPaymentReference });
    expect(await database.db.query("select e.status, e.supplier_status, e.actor from booking.extra_sale_events e join booking.extra_sales s on s.id = e.extra_sale_id where s.name = $1 order by e.created_at", [second]))
      .toEqual([{ status: "Waiting", supplier_status: null, actor: "customer" }, { status: "Confirmed", supplier_status: "confirmed", actor: "supplier" }]);
    expect([await cases(), await emails()]).toEqual([[], []]);
  });

  it("are refunded once when one of them failed, however often the airline says so", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: ["replaced", "failed"] });
    await app.check();
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Failed", 81.44, null] });
    expect(await cases()).toEqual(["extra_not_delivered"]);
    expect((await emails()).map(({ payload }) => payload)).toMatchObject([{ currency: "AUD", extras: [{ name: second, flight: "SYD – MEL", refund: 81.44 }] }]);

    const [good, bad] = [await app.saleOf(first), await app.saleOf(second)];
    const pay = (sale: string, amount: number) => payExtraRefund(app.services, app.checkout.id, sale, amount, "staff-1");
    // What was delivered is not refunded, nor more than it cost.
    expect(await pay(good, 10)).toBe("refund_not_owed");
    expect([await pay(bad, 81.45), await pay(bad, 0), await pay(bad, 1.234)]).toEqual(Array(3).fill("refund_amount_invalid"));
    expect((await Promise.all([pay(bad, 81.44), pay(bad, 81.44)])).sort()).toEqual([null, "refund_already_paid"].sort());
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Failed", 81.44, 81.44] });
    expect((await app.get(app.checkout)).payments.at(-1)).toMatchObject({ status: "PartlyRefunded", refundedAmount: 81.44 });
    expect(await database.db.query("select payload_json::json as payload from booking.notification_outbox where template = 'refund-paid-v1'")).toEqual([{ payload: { amount: 81.44, currency: "AUD" } }]);
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Failed", 81.44, 81.44] });
  });

  it("owe nothing more when they are confirmed late, and staff hear of it", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: "failed" });
    await app.check();
    app.says({ [first]: "confirmed", [second]: ["failed", "confirmed"] });
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Confirmed"] });
    expect(await payExtraRefund(app.services, app.checkout.id, await app.saleOf(second), 81.44, "staff-1")).toBe("refund_not_owed");
    expect(await cases()).toEqual(["extra_not_delivered", "extra_confirmed_after_it_failed"]);
  });

  it("have an unknown refund when the airline takes back what it had confirmed", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: "confirmed" });
    await app.check();
    app.says({ [first]: "confirmed", [second]: "cancelled" });
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Failed", null, null] });
    expect((await emails())[0]!.payload.extras).toMatchObject([{ name: second, flight: "SYD – MEL", refund: null }]);
    expect(await payExtraRefund(app.services, app.checkout.id, await app.saleOf(second), 0, "staff-1")).toBeNull();
    expect((await app.get(app.checkout)).payments.at(-1)).toMatchObject({ status: "Captured", refundedAmount: 0 });
  });

  it.each([["says nothing of them", null], ["uses a word that we do not know", { [first]: "on_hold", [second]: "on_hold" }], ["leaves them out", {}]])("go to staff after a day, once, when the airline %s", async (_, bags) => {
    const app = await start();
    await app.pay();
    app.says(bags);
    await app.check();
    expect([await app.states(), await cases()]).toEqual([{ [first]: ["Waiting"], [second]: ["Waiting"] }, []]);
    await app.check(25 * 60);
    expect(await cases()).toEqual(["extra_not_confirmed", "extra_not_confirmed"]);
    await database.db.run("update booking.operational_cases set resolved_at = now()");
    await app.check(25 * 60);
    expect(await cases()).toHaveLength(2);

    const sale = await app.saleOf(second);
    expect(await failExtra(app.services, app.checkout.id, sale, "staff-1")).toBeNull();
    expect(await failExtra(app.services, app.checkout.id, sale, "staff-1")).toBe("extra_not_waiting");
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Waiting"], [second]: ["Failed", 81.44, null] });
    expect(await emails()).toHaveLength(1);
  });

  it("are asked about again soon while one of them waits", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: "pending" });
    await app.check();
    const due = async () => ((await database.db.one<{ due: Date }>("select due_at as due from booking.reconciliation_work"))!.due.getTime() - app.services.now().getTime()) / 60_000;
    expect(await due()).toBe(5);
    app.says({ [first]: "confirmed", [second]: "confirmed" });
    await app.check();
    expect(await due()).toBe(24 * 60);
  });

  it("go to staff after a day also when the flight has left by then, and are not asked about for ever", async () => {
    const app = await start();
    await app.pay();
    const [{ booking: { journey } }] = JSON.parse(recording("flight-extras")).data;
    // It leaves at 21:00 in Melbourne, two hours after it was booked.
    const today = (time: string) => time.replace(/^.{16}/, "2026-12-28T21:00");
    app.says({ [first]: "confirmed", [second]: "pending" }, { journey: { ...journey, segments: journey.segments.map((segment: any) => ({ ...segment, departureTime: today(segment.departureTime), arrivalTime: today(segment.arrivalTime).replace("21:00", "22:30") })) } });
    await app.check();
    expect(await cases()).toEqual([]);
    const due = async () => (await database.db.one<{ due: Date | null }>("select due_at as due from booking.reconciliation_work where status = 'Pending'"))?.due ?? null;
    let looks = 0;
    for (let next = await due(); next; next = await due()) {
      expect(++looks).toBeLessThan(100);
      app.advance(Math.max((next.getTime() - app.services.now().getTime()) / 60_000, 0));
      await checkBookings(app.services);
    }
    expect(await cases()).toEqual(["extra_not_confirmed"]);
    expect(app.services.now().getTime() - Date.parse("2026-12-28T08:00:00Z")).toBeLessThan(25 * 60 * 60_000);
  });

  it("never lead to more money back than was paid, when the booking is cancelled too", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: "failed" });
    await app.check();
    const quote = "GET /v3.0/flights/bookings/flight-booking-1/cancellations";
    const quoted = (amount: number) => app.supplier.reply(quote, { data: [{ confidence: "confirmed", refund: { display: { amount, currency: "AUD" } }, penalty: { display: { amount: 0, currency: "AUD" } } }] });
    const path = `/checkouts/${app.checkout.id}/components/${app.checkout.componentId}/cancellation-quote`;
    quoted(100);
    expect(await app.ok("GET", path)).toMatchObject({ refundAmount: 100 });
    // All that was paid, although the bag is refunded by itself.
    quoted(282.24);
    expect(await app.ok("GET", path)).toMatchObject({ refundAmount: 200.8, cancellationFee: 0 });

    app.says({ [first]: "cancelled", [second]: "cancelled" }, { status: "CANCELLED" });
    await app.check();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Failed", 81.44, null] });
    expect(await payExtraRefund(app.services, app.checkout.id, await app.saleOf(second), 81.44, "staff-1")).toBeNull();
    const pay = (amount: number) => payRefund(app.services, app.checkout.id, app.checkout.componentId, amount, "staff-1");
    expect(await pay(200.81)).toBe("refund_amount_invalid");
    expect(await pay(200.8)).toBeNull();
    expect((await app.get(app.checkout)).payments.at(-1)).toMatchObject({ status: "Refunded", refundedAmount: 282.24 });
  });

  it("leave the refund of the whole booking no more than the rest, in whichever order staff record them", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: "failed" });
    await app.check();
    app.says({ [first]: "cancelled", [second]: "cancelled" }, { status: "CANCELLED" });
    await app.check();
    const pay = (amount: number) => payRefund(app.services, app.checkout.id, app.checkout.componentId, amount, "staff-1");
    expect(await pay(282.24)).toBe("refund_amount_invalid");
    expect(await pay(200.8)).toBeNull();
    expect(await payExtraRefund(app.services, app.checkout.id, await app.saleOf(second), 81.44, "staff-1")).toBeNull();
    expect((await app.get(app.checkout)).payments.at(-1)).toMatchObject({ status: "Refunded", refundedAmount: 282.24 });
  });

  it("owe nothing by themselves when the refund of the whole booking has them already", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "confirmed", [second]: "pending" });
    await app.check();
    app.says({ [first]: "cancelled", [second]: "cancelled" }, { status: "CANCELLED" });
    await app.check();
    expect(await payRefund(app.services, app.checkout.id, app.checkout.componentId, 282.24, "staff-1")).toBeNull();
    expect(await failExtra(app.services, app.checkout.id, await app.saleOf(second), "staff-1")).toBeNull();
    expect(await app.states()).toEqual({ [first]: ["Confirmed"], [second]: ["Failed"] });
  });

  it("are only in the email when they are still not added by the time that it is sent", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "failed", [second]: "failed" });
    await app.check();
    app.says({ [first]: "confirmed", [second]: "failed" });
    await app.check();
    const sent: any[] = [];
    const deliver = () => deliverCustomerMessages({ ...app.services, sendCustomerMessage: async (message) => { if (message.template === "extras-failed-v1") sent.push(message.payload); return { sent: true, reference: "r" }; } });
    await deliver();
    expect(sent).toMatchObject([{ extras: [{ name: second, refund: 81.44 }] }]);

    // It fails again, and is added once more before anybody is told.
    app.says({ [first]: "failed", [second]: "failed" });
    await app.check();
    app.says({ [first]: "confirmed", [second]: "failed" });
    await app.check();
    await deliver();
    expect(sent).toHaveLength(1);
  });

  describe("with the same name", () => {
    const now = new Date("2026-12-28T08:00:00Z");
    const bag = (weightKg: number | null, status: string, more: object = {}) => ({
      serviceId: `s-${weightKg}`, name: "Additional bag", category: "baggage", passengerType: "ADT", passengerIndex: 0, segmentKey: "s1", quantity: 1, status, ...(weightKg && { metadata: { baggage: { bagType: "checked", weightKg } } }), ...more,
    });
    const segments = [{ segmentKey: "s1", originCode: "SYD", destinationCode: "MEL" }];
    /** Two bags for one traveller that were offered to everybody: one of 23 kg and one of 32 kg. */
    const sold = () => {
      const extraSales = [23, 32].map((weightKg) => ({
        id: `${weightKg}`, componentBookingId: "c1", passengerIndex: 0, category: "bag", name: "Additional bag", seat: null, origin: "SYD", destination: "MEL", quantity: 1, amount: weightKg, currency: "AUD", status: "Waiting",
        extraId: liteApiExtra(bag(weightKg, "", { passengerType: "ALL" }), "AUD")!.id, createdAt: now.toISOString(), updatedAt: now.toISOString(),
      }));
      return { extraSales, payments: [], extraRefunds: [], extraEvents: [], refunds: [], components: [{ id: "c1", offerId: "o1" }], revisions: [{ number: 1, discount: 0, components: [{ offerId: "o1", minimumTotal: 100 }] }], currentRevisionNumber: 1 } as unknown as Checkout;
    };
    const look = (checkout: Checkout, ...bookedServices: object[]) => {
      const { late } = applyExtras(checkout, "c1", liteApiBooked({ bookedServices, journey: { segments } } as never) ?? null, now);
      return [...checkout.extraSales.map(({ status }) => status), late.length];
    };

    it("are told apart by their weight", () => {
      expect(look(sold(), bag(23, "confirmed"), bag(32, "failed"))).toEqual(["Confirmed", "Failed", 0]);
      expect(look(sold(), bag(32, "confirmed"))).toEqual(["Waiting", "Confirmed", 0]);
      // What is left over can only be the other one.
      expect(look(sold(), bag(32, "confirmed"), bag(null, "failed"))).toEqual(["Failed", "Confirmed", 0]);
    });

    it("never share one answer when nothing tells them apart", () => {
      expect(look(sold(), bag(null, "confirmed"))).toEqual(["Waiting", "Waiting", 0]);
      expect(look(sold(), bag(null, "failed"))).toEqual(["Waiting", "Waiting", 2]);
      expect(look(sold(), bag(null, "confirmed"), bag(null, "failed"))).toEqual(["Waiting", "Waiting", 2]);
      expect(look(sold(), bag(null, "confirmed"), bag(null, "confirmed"))).toEqual(["Confirmed", "Confirmed", 0]);
      expect(look(sold(), bag(null, "failed"), bag(null, "failed"))).toEqual(["Failed", "Failed", 0]);
      const checkout = sold();
      checkout.extraSales[0]!.status = "Failed";
      // Staff found out which one it is not.
      expect(look(checkout, bag(null, "confirmed"), bag(null, "failed"))).toEqual(["Failed", "Confirmed", 0]);
    });
  });

  it("are described for the app", async () => {
    const app = await start();
    await app.pay();
    app.says({ [first]: "failed", [second]: "failed" });
    await app.check();
    await payExtraRefund(app.services, app.checkout.id, await app.saleOf(first), 50, "staff-1");
    const shown = await app.shown();
    const plain = { ...shown[0], seat: "3A", origin: null, destination: null, refund: null };
    expectSchema(schemas["BookedExtra"]!, [...shown, plain, { ...shown[1], refund: { ...shown[1].refund, amount: null } }], "extras");
  });

  it("are seen to by staff on the booking's page", async () => {
    const app = await start();
    await app.pay();
    const origin = "https://staff.example.com";
    const staff = (roles: string[]) => createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles, needsTwoStep: false }) } as never, {} as StaffSignIn);
    const page = async () => (await staff(["support-agent"]).request(`${origin}/staff/bookings/${app.checkout.id}`)).text();
    const post = async (path: string, form: Record<string, string> = {}, roles = ["support-agent"]) => {
      const reply = await staff(roles).request(`${origin}/staff/bookings/${app.checkout.id}/extras/${path}`, { method: "POST", body: new URLSearchParams(form), headers: { origin, "sec-fetch-site": "same-origin" } });
      return [reply.status, reply.headers.get("location")?.split("?")[1] ?? null];
    };
    const sale = await app.saleOf(second);
    expect(await page()).toContain(`Record ${second} SYD MEL as not delivered`);
    expect((await post(`${sale}/failure`, {}, ["eligibility-reviewer"]))[0]).toBe(403);
    expect((await post(`${randomUUID()}/failure`))[0]).toBe(404);
    expect(await post(`${sale}/failure`)).toEqual([303, "done=extra-failed"]);
    expect((await post(`${sale}/failure`))[0]).toBe(409);
    expect(await page()).toContain("AUD 81.44 owed");
    expect((await post(`${sale}/refund`, { amount: "1000" }))[0]).toBe(400);
    expect(await post(`${sale}/refund`, { amount: "81.44" })).toEqual([303, "done=refund-paid"]);
    expect(await page()).toContain("AUD 81.44 paid");
  });
});
