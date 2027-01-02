import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import type { Checkout, ExtraRefund, ExtraSale } from "../src/booking/checkout.ts";
import { costsOf, pricesOf } from "../src/booking/costs.ts";
import { loadCheckout } from "../src/booking/store.ts";
import { getBooking } from "../src/booking/views.ts";
import { toCents } from "../src/lib/money.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";

describe("what a booking costs", () => {
  const database = useDatabase();
  let [app, started] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  beforeEach(async () => {
    for (const level of ["warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.notification_outbox cascade");
    app = startJourney(database.db);
    return () => { vi.restoreAllMocks(); };
  });
  const begin = async (isHotel: boolean, isPaid = true) => {
    started = await app.acceptOffer(isHotel);
    if (isPaid) await app.ok("POST", `${await app.openPayment(started)}/complete`);
    return (await loadCheckout(database.db, started.id))!;
  };
  const sale = (checkout: Checkout, change: Partial<ExtraSale>): ExtraSale => ({
    id: randomUUID(), componentBookingId: checkout.components[0]!.id, requestKey: randomUUID(), paymentReference: checkout.payments.at(-1)!.providerPaymentReference, travellerId: started.travellerId, passengerIndex: 0,
    extraId: "x", category: "bag", name: "Checked bag 23kg", seat: null, origin: "SYD", destination: "MEL", quantity: 1, amount: 45, currency: "AUD", status: "Confirmed", createdAt: checkout.createdAt, updatedAt: checkout.createdAt, ...change,
  });
  const refundOf = ({ id, currency }: ExtraSale, change: Partial<ExtraRefund>): ExtraRefund =>
    ({ id: randomUUID(), extraSaleId: id, amount: null, currency, createdAt: "2026-12-28T00:00:00Z", withdrawnAt: null, paidAmount: null, paidBy: null, paidAt: null, ...change });
  const adds = ({ price, extras, discount }: ReturnType<typeof costsOf>) => toCents(price) + extras.reduce((sum, { amount }) => sum + toCents(amount), 0) - toCents(discount);

  it("is split as the supplier splits it, to the cent, and only when that is this very price", async () => {
    const checkout = await begin(false, false);
    const [component] = checkout.revisions.at(-1)!.components;
    const { total } = costsOf(checkout);
    component!.breakdown = { base: 100.1, taxes: 15.15, fees: Math.round((total - 115.25) * 100) / 100 };
    const costs = costsOf(checkout);
    expect(costs).toMatchObject({ price: total, base: 100.1, taxes: 15.15, dueNow: total, paid: [], refunded: [], refundOwed: [] });
    expect(toCents(costs.base!) + toCents(costs.taxes!) + toCents(costs.fees!)).toBe(toCents(costs.price));
    for (const breakdown of [null, { base: 100.1, taxes: 15.15, fees: 0 }]) {
      component!.breakdown = breakdown;
      expect(costsOf(checkout)).toMatchObject({ price: total, base: null, taxes: null, fees: null });
    }
  });

  it("counts an extra once, whether it is only chosen or already sold", async () => {
    const checkout = await begin(false);
    const revision = checkout.revisions.at(-1)!;
    const { facts } = revision.components[0]!;
    if (facts?.product !== "Flight") throw new Error("no flight");
    const service = { travellerId: started.travellerId, passengerIndex: 0, extraId: "x", serviceId: "secret", quantity: 3, category: "bag", name: "Checked bag 23kg", seat: null, amount: 10.1, origin: "SYD", destination: "MEL" };
    facts.services = [service, { ...service, extraId: "free", amount: 0, quantity: 1 }];
    const before = costsOf(checkout);
    expect(before.extras.map(({ amount }) => amount)).toEqual([30.3, 0]);
    expect(adds(before)).toBe(toCents(revision.total));
    checkout.extraSales.push(sale(checkout, { quantity: 3, amount: 30.3 }));
    expect(costsOf(checkout)).toEqual(before);
    expect(JSON.stringify(before)).not.toContain("secret");
  });

  it("keeps what was bought later, in other currencies too, apart from the total", async () => {
    const checkout = await begin(false);
    const { total } = costsOf(checkout);
    const [seat, bag, never, lost] = [
      sale(checkout, { paymentReference: "later-1", category: "seat", seat: "7A", amount: 12.5 }), sale(checkout, { paymentReference: "later-2", amount: 45, currency: "EUR" }),
      sale(checkout, { paymentReference: "later-3", status: "Failed", amount: 99 }), sale(checkout, { paymentReference: "later-4", status: "Failed", amount: 20 }),
    ] as const;
    checkout.extraSales.push(seat, bag, never, lost);
    checkout.extraRefunds.push(refundOf(lost, { amount: 20 }), refundOf(bag, { amount: null }));
    const costs = costsOf(checkout);
    expect(costs).toMatchObject({ total, extras: [], dueNow: 0, refunded: [], refundOwed: [{ currency: "AUD", amount: 20 }], isRefundUnknown: true });
    expect(costs.later.map(({ amount, currency }) => [amount, currency])).toEqual([[12.5, "AUD"], [45, "EUR"], [20, "AUD"]]);
    expect(costs.paid).toEqual([{ currency: "AUD", amount: Math.round((total + 32.5) * 100) / 100 }, { currency: "EUR", amount: 45 }]);
  });

  it("adds up partial refunds, and never one that was withdrawn", async () => {
    const checkout = await begin(true);
    const { id } = checkout.components[0]!;
    const [one, two] = [sale(checkout, { amount: 30 }), sale(checkout, { amount: 6 })];
    checkout.extraSales.push(one, two);
    checkout.extraRefunds.push(refundOf(one, { amount: 30, paidAmount: 30, paidAt: "2026-12-29T00:00:00Z" }), refundOf(two, { amount: 6, withdrawnAt: "2026-12-29T00:00:00Z" }));
    checkout.refunds.push({ id: randomUUID(), componentBookingId: id, amount: 634.81, fee: 70, currency: "AUD", isEstimate: false, createdAt: checkout.createdAt, paidAmount: null, paidBy: null, paidAt: null });
    expect(costsOf(checkout)).toMatchObject({ refunded: [{ currency: "AUD", amount: 30 }], refundOwed: [{ currency: "AUD", amount: 634.81 }], isRefundUnknown: false });
    Object.assign(checkout.refunds[0]!, { paidAmount: 600.01, paidAt: "2026-12-29T00:00:00Z" });
    expect(costsOf(checkout)).toMatchObject({ refunded: [{ currency: "AUD", amount: 630.01 }], refundOwed: [] });
  });

  it("does not say what is due while a payment is in doubt, nor ask for money that is not wanted any more", async () => {
    const checkout = await begin(true, false);
    const { total } = costsOf(checkout);
    expect(costsOf(checkout).dueNow).toBe(total);
    expect(costsOf({ ...checkout, status: "Expired" }).dueNow).toBe(0);
    const paid = await begin(true);
    const payment = paid.payments.at(-1)!;
    expect(costsOf(paid)).toMatchObject({ dueNow: 0, paid: [{ currency: "AUD", amount: total }] });
    Object.assign(payment, { status: "OutcomeUnknown" });
    expect(costsOf(paid)).toMatchObject({ dueNow: null, paid: [] });
    // No supplier form, so nothing was taken.
    Object.assign(payment, { status: "Captured", isCollected: false });
    expect(costsOf(paid)).toMatchObject({ dueNow: 0, paid: [] });
  });

  it("is the same for the customer and for staff, who also see earlier prices, and never shows what we earn", async () => {
    const checkout = await begin(true);
    const shown = await app.get(started);
    const staff = (await getBooking(database.db, checkout.id))!;
    expect(shown.costs).toEqual(JSON.parse(JSON.stringify(staff.costs)));
    expect(JSON.stringify(shown)).not.toMatch(/margin|commission|supplierCost|netRate/i);

    const item = { category: "seat", name: "Seat 7A", seat: "7A", origin: "SYD", destination: "MEL", quantity: 1, amount: 12.5 };
    const bare = { ...item, seat: null, origin: null, destination: null };
    const sum = { currency: "AUD", amount: 12.5 };
    const full = { ...shown.costs, extras: [item, bare], later: [{ ...item, currency: "AUD" }, { ...bare, currency: "AUD" }], paid: [sum], refunded: [sum], refundOwed: [sum] };
    expectSchema(schemas.BookingCosts!, [{ ...full, base: 1, taxes: 1, fees: 1, points: 100, dueNow: null }, { ...full, base: null, taxes: null, fees: null, points: null, dueNow: 0 }], "costs");

    const first = checkout.revisions[0]!;
    checkout.revisions.push({ ...first, id: randomUUID(), number: 2, total: 700, discount: 20 });
    checkout.acceptance!.revisionNumber = 2;
    const prices = JSON.parse(JSON.stringify(pricesOf(checkout)));
    expect(prices).toMatchObject([{ number: 2, price: 720, discount: 20, total: 700, acceptedAt: expect.any(String) }, { number: 1, discount: 0, total: first.total, acceptedAt: null }]);
    expectSchema(schemas.StaffBookingPrice!, prices, "prices");

    const site = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff-1", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
    const html = await (await site.request(`/staff/bookings/${checkout.id}`)).text();
    const fact = (name: string) => new RegExp(`<dt>${name}</dt><dd>(.*?)</dd>`).exec(html)?.[1];
    expect(["Total", "Paid", "Due now"].map(fact)).toEqual(["AUD 734.81", "AUD 734.81", "AUD 0.00"]);
    expect(html).not.toContain("Earlier prices");
  });
});
