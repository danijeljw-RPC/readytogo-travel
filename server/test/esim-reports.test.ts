import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { areEventsMissing, needsAttention } from "../src/esim/attention.ts";
import { awardEsims } from "../src/esim/awards.ts";
import { decide, deliverEsims } from "../src/esim/deliveries.ts";
import { caseHistory } from "../src/booking/cases.ts";
import { askForMovements, readMovements } from "../src/esim/movements.ts";
import { processPaymentEvents, readPaymentEvents } from "../src/esim/payment-events.ts";
import { findPaymentByProvider, settlePayment } from "../src/esim/payments.ts";
import { recordCredit, recordRefund, refundByStaff, sendRefunds } from "../src/esim/refunds.ts";
import { reportEntries, reportMonth, reportMonths } from "../src/esim/report.ts";
import { findUnknownOrders } from "../src/esim/unknown-orders.ts";
import { reportMonth as pointsMonth } from "../src/rewards/redemption-report.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";
import { FakeStripe } from "./stripe-account.ts";

// Noon in Sydney on the first day of February.
const start = new Date("2027-02-01T01:00:00.000Z");
const day = 24 * 60;

describe("what staff see of eSIM orders", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let stripe = new FakeStripe();
  let ann: string;
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    now = start;
    [supplier, stripe] = [new FakeEsimGo(), new FakeStripe()];
    supplier.now = stripe.now = () => now;
    supplier.organisationNow = { ...supplier.organisationNow, currency: "USD" };
    await database.db.run("truncate esim.orders, esim.quotes, booking.operational_cases, consumer.customers, fx.rates, rewards.award_checks, esim.payment_events, esim.payment_event_reads cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await trustSupplier(database.db, start, "USD");
    await setUpProgramme(database.db);
    await rates(1.6, 1.25);
    await database.db.run("insert into rewards.earning_rules (request_id, product, percentage, starts_at, reason, created_by, created_at) values (gen_random_uuid(), 'Esim', 5, '2026-12-01', 'x', 'staff-1', '2026-12-01')");
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
    ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);
  });
  /** How much of each one euro is. */
  const rates = (aud: number, usd: number) => database.db.run(
    "insert into fx.rates (currency, per_eur, source, as_of, created_at) values ('AUD', $1, 'ECB', $3::timestamptz::date, $3), ('USD', $2, 'ECB', $3::timestamptz::date, $3)", [aud, usd, new Date(now.getTime() - 60_000)]);
  const settings = () => ({ now: () => now, esims: supplier.settings, esimPayments: stripe.settings });
  const services = () => ({ ...testServices(database.db), ...settings() });
  const client = () => testClient(database.db, settings()).as("ann");
  const later = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };
  /** An eSIM for each price, which costs us this many US dollars. */
  const buy = async (prices: number[], { currency = "AUD", points = 0, costs = 4, isPaid = true } = {}) => {
    if (points) await givePoints(database.db, ann, points);
    const plans = [];
    for (const price of prices) {
      const plan = await sell(database.db, now, ["FR"], { prices: { [currency]: price } });
      supplier.prices[plan.sku] = costs;
      plans.push(plan);
    }
    const { body: quote } = await client().send("POST", "/esims/quotes", { currency, devices: plans.map(({ productId, versionId }) => ({ count: 1, plans: [{ planId: productId, versionId }] })) }, { "idempotency-key": randomUUID() });
    const { status, body } = await client().send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, ...(points ? { points, toPay: quote.total - points / 100 } : {}) });
    expect(status, JSON.stringify(body)).toBe(201);
    if (body.status !== "Paid") {
      await client().send("POST", `/esims/orders/${body.id}/payment`, { returnTo: "app" });
      if (isPaid) { stripe.pay(); await settle(); }
    }
    return { id: body.id as string, reference: body.reference as string, units: (body.units as { id: string }[]).map(({ id }) => id), plans };
  };
  const settle = async () => (await settlePayment(services(), (await findPaymentByProvider(database.db, stripe.only.id))!)).outcome;
  const jobs = async () => { await deliverEsims(services()); await sendRefunds(services()); await awardEsims(services()); await awardEsims(services()); await readMovements(services()); };
  const giveBack = (unit: string, value: number) => refundByStaff(services(), unit, value, { id: randomUUID(), reason: "Asked for it", by: "staff-1" });
  const amounts = async (month = "2027-02") => (await reportMonth(database.db, month, true)).sum;
  const attention = async () => (await needsAttention(database.db, now, 100)).map(({ kind, number }) => (number === null ? kind : `${kind} ${number}`)).sort();
  const staff = async (method: string, path: string, { role = "esim-publisher", form = {} as Record<string, string> } = {}) => {
    const authenticate = async () => ({ subject: "staff-1", email: "staff@example.com", roles: [role || "booking-agent"], needsTwoStep: false });
    const response = await createAdminApp({ ...services(), authenticate }, {} as StaffSignIn).request(`https://admin.example.test/staff/esims${path}`, method === "GET" ? {} : {
      method, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://admin.example.test", "sec-fetch-site": "same-origin" }, body: new URLSearchParams(form),
    });
    return { status: response.status, text: await response.text(), location: response.headers.get("location") };
  };

  it("add up what came in and what it cost, and keep it when prices, margins and rates change", async () => {
    const { units } = await buy([3000, 3000], { points: 1000 });
    await jobs();
    later(10);
    await jobs();
    // AUD 50 paid with a card, and AUD 10 with points. Two eSIMs for USD 4 each, at 1.28.
    const first = await amounts();
    expect(first).toEqual({
      month: "2027-02", orders: 1, esims: 2, margin: 50 - 1.3 - 10.24,
      amounts: { Sale: 50, Refund: 0, Dispute: 0, StripeFee: 1.3, SupplierCost: 10.24, SupplierCredit: 0, Exchange: 0, PointsUsed: 10, PointsReturned: 0, PointsEarned: 2.5, PointsTakenBack: 0 },
    });
    expect(await giveBack(units[0]!, 3000)).toBeNull();
    expect(await recordCredit(services(), units[0]!, { currency: "USD", amount: 4, reference: "CN-1" }, { id: randomUUID(), reason: "x", by: "staff-1" })).toBeNull();
    await sendRefunds(services());
    await askForMovements(database.db, (await database.db.one<{ id: string }>("select id from esim.payments"))!.id, now);
    await jobs();
    const second = await amounts();
    expect(second.amounts).toEqual({ ...first.amounts, Refund: 25, SupplierCredit: 5.12, PointsReturned: 5, PointsTakenBack: 1.25 });
    expect(second.margin).toBe(18.58);

    // Another month: everything costs something else now.
    later(40 * day);
    await rates(2, 1);
    await database.db.run("insert into rewards.point_values (request_id, points_per_aud, reason, created_by, created_at) values (gen_random_uuid(), 50, 'x', 'x', $1)", [now]);
    await buy([9900], { costs: 20 });
    await jobs();
    expect(await amounts()).toEqual(second);
    expect((await amounts("2027-03")).amounts).toMatchObject({ Sale: 99, SupplierCost: 40 });
    expect((await reportMonths(database.db, true)).map(({ month, margin }) => [month, margin])).toEqual([["2027-03", 99 - 2.28 - 40], ["2027-02", 18.58]]);
    // None of it is a real sale.
    expect(await reportMonths(database.db, false)).toEqual([]);
  });

  it("agree with the ledger of points, and with the points report", async () => {
    const { units } = await buy([3000, 3000], { points: 1000 });
    await jobs();
    later(10);
    await jobs();
    await giveBack(units[0]!, 3000);
    await jobs();
    const ledger = await database.db.one("select -sum(reserved) filter (where kind = 'Redeemed') as used, sum(available) filter (where kind = 'Returned') as returned from rewards.entries where esim_unit_id is not null");
    const { lines } = await reportMonth(database.db, "2027-02", true);
    expect(Object.fromEntries(lines.filter(({ points }) => points !== null).map(({ kind, points }) => [kind, points]))).toEqual({ PointsUsed: 1000, PointsReturned: 500, PointsEarned: 250, PointsTakenBack: 125 });
    expect(ledger).toEqual({ used: 1000, returned: 500 });
    expect(await pointsMonth(database.db, "2027-02")).toMatchObject({ bookings: 0, points: 0, esimPoints: 1000, esimAmount: 10, esimReturned: 500, esimReturnedAmount: 5 });
  });

  it("count every refund, however many pages Stripe has of them", async () => {
    stripe.pageOf = 2;
    const { units } = await buy([3000, 3000, 3000, 3000, 3000]);
    await jobs();
    for (const unit of units) await giveBack(unit, 3000);
    await jobs();
    await askForMovements(database.db, (await database.db.one<{ id: string }>("select id from esim.payments"))!.id, now);
    await jobs();
    expect(await database.db.query("select kind, count(*) as count from esim.stripe_movements group by kind order by kind")).toEqual([{ kind: "Charge", count: 1 }, { kind: "Refund", count: 5 }]);
  });

  it("show what Stripe's exchange rate made of other currencies, and a lost dispute", async () => {
    stripe.settles = { currency: "aud", rate: 1.25 };
    await buy([2000], { currency: "USD" });
    await jobs();
    // USD 20 are AUD 25.60 at the bank's rate, and Stripe gave us AUD 25.
    expect((await amounts()).amounts).toMatchObject({ Sale: 25.6, Exchange: -0.6, StripeFee: 0.7 });
    stripe.dispute("needs_response");
    await settle();
    stripe.dispute("lost");
    await settle();
    await askForMovements(database.db, (await database.db.one<{ id: string }>("select id from esim.payments"))!.id, now);
    await jobs();
    const { sum, lines } = await reportMonth(database.db, "2027-02", true);
    expect(sum.amounts).toMatchObject({ Sale: 25.6, Dispute: 25.6, Exchange: 0, StripeFee: 25.7 });
    expect(lines.find(({ kind }) => kind === "Sale")).toMatchObject({ currency: "USD", amount: 20, aud: 25.6 });
  });

  it("show no exchange for money that came back, or that we do not count yet", async () => {
    stripe.settles = { currency: "aud", rate: 1.25 };
    const { units: [unit] } = await buy([2000], { currency: "USD" });
    const read = async () => {
      await settle();
      await askForMovements(database.db, (await database.db.one<{ id: string }>("select id from esim.payments"))!.id, now);
      await jobs();
      const months = await reportMonths(database.db, true);
      return (["Refund", "Dispute", "Exchange"] as const).map((kind) => months.reduce((sum, { amounts }) => sum + amounts[kind]!, 0));
    };
    expect(await read()).toEqual([0, 0, -0.6]);
    expect(await giveBack(unit!, 2000)).toBeNull();
    expect(await read()).toEqual([25.6, 0, 0]);
    // The bank sends it back in another month, when the rate is another one.
    later(40 * day);
    await rates(2, 1);
    stripe.refunds[0]!.status = "failed";
    expect(await read()).toEqual([0, 0, -0.6]);
    // The bank took it and has not decided. Then it gives it back.
    stripe.dispute("needs_response");
    expect(await read()).toEqual([0, 0, -0.6]);
    later(40 * day);
    await rates(3, 1);
    stripe.dispute("won");
    expect(await read()).toEqual([0, 0, -0.6]);
  });

  it("show as much exchange as the part of a refund that staff have recorded", async () => {
    stripe.settles = { currency: "aud", rate: 1.25 };
    const { units: [one, other] } = await buy([1000, 1000], { currency: "USD" });
    const refund = stripe.refund(2000);
    await settle();
    const read = async () => {
      await askForMovements(database.db, (await database.db.one<{ id: string }>("select id from esim.payments"))!.id, now);
      await jobs();
      const { Refund, Exchange } = (await amounts()).amounts;
      return [Refund, Exchange];
    };
    expect(await read()).toEqual([0, -0.6]);
    for (const [unit, expected] of [[one, [12.8, -0.3]], [other, [25.6, 0]]] as const) {
      expect(await recordRefund(services(), unit!, refund.id, 1000, { id: randomUUID(), reason: "x", by: "staff-1" })).toBeNull();
      expect(await read()).toEqual(expected);
    }
  });

  it("count nothing twice when Stripe repeats itself, and wait for a fee that is not there yet", async () => {
    stripe.settles = null;
    await buy([3000]);
    await jobs();
    expect((await amounts()).amounts.StripeFee).toBe(0);
    await readMovements(services());
    stripe.settles = { currency: "aud", rate: 1 };
    later(5);
    await Promise.all([1, 2, 3].map(() => readMovements(services())));
    for (const id of ["evt_1", "evt_2"]) stripe.events.unshift({ id, type: "payment_intent.succeeded", created: Math.floor(now.getTime() / 1000), livemode: false, data: { object: { object: "payment_intent", id: stripe.only.id } } });
    later(1);
    for (const _ of [1, 2]) { await readPaymentEvents(services()); await processPaymentEvents(services()); await readMovements(services()); later(6); }
    expect((await amounts()).amounts).toMatchObject({ Sale: 30, StripeFee: 0.9 });
    expect(await database.db.query("select kind from esim.stripe_movements")).toHaveLength(1);
    expect(await areEventsMissing(database.db, now)).toBe(true);
  });

  it("list what does not fit, until it does", async () => {
    await jobs();
    expect(await attention()).toEqual([]);
    supplier.isOn = false;
    const { units } = await buy([3000, 3000]);
    await jobs();
    expect(await attention()).toEqual([]);
    later(16);
    expect(await attention()).toEqual(["esim_not_delivered 1", "esim_not_delivered 2"]);
    later(day);
    supplier.isOn = true;
    supplier.next = ["unauthorised", "unauthorised"];
    await jobs();
    expect(await attention()).toEqual(["delivery_held 1", "delivery_held 2"]);
    expect(await decide(services(), units[0]!, { action: "GiveUp" }, { id: randomUUID(), reason: "x", by: "staff-1" })).toBeNull();
    stripe.failing.push({ path: /^\/refunds$/, status: 409 });
    await sendRefunds(services());
    later(2 * day);
    expect(await attention()).toEqual(["delivery_held 2", "refund_waiting 1"]);
    stripe.refundsAre = "failed";
    await sendRefunds(services());
    expect(await attention()).toContain("refund_failed 1");
    stripe.refund(500);
    await settle();
    expect(await attention()).toContain("refunded_at_stripe");
    stripe.dispute("needs_response");
    await settle();
    expect(await attention()).toContain("payment_disputed");
  });

  it("list payments without a result, missing fees and costs, and events that were given up", async () => {
    await buy([3000], { isPaid: false });
    later(200);
    expect(await attention()).toEqual(["payment_not_settled"]);
    stripe.pay();
    await settle();
    await deliverEsims(services());
    later(2 * day);
    expect(await attention()).toEqual(["stripe_fee_missing"]);
    await jobs();
    expect(await attention()).toEqual([]);
    await database.db.run("insert into esim.payment_events (id, type, provider_id, source, status, attempts, received_at, completed_at) values ('evt_9', 'refund.created', $1, 'Webhook', 'Failed', 8, $2, $2)", [stripe.only.id, now]);
    expect(await attention()).toEqual(["payment_event_failed"]);
  });

  it("find orders at the supplier that are not ours, once, and let publishers explain them", async () => {
    const { plans } = await buy([3000]);
    await jobs();
    supplier.add(plans[0]!.sku);
    await findUnknownOrders(services());
    const unknown = () => database.db.query<{ id: number; reference: string; cost: number; currency: string }>("select id, reference, cost, currency from esim.unknown_orders");
    // It may still be one of ours whose answer was lost.
    expect(await unknown()).toEqual([]);
    later(4 * 60);
    supplier.isListDown = true;
    await findUnknownOrders(services());
    supplier.isListDown = false;
    later(61);
    for (const _ of [1, 2]) { await findUnknownOrders(services()); later(61); }
    const [found] = await unknown();
    expect([found, (await unknown()).length]).toEqual([{ id: found!.id, reference: "go-2", cost: 4, currency: "USD" }, 1]);
    expect(await database.db.query("select reason from booking.operational_cases")).toEqual([{ reason: "esim_order_unknown" }]);
    const { id: caseId } = (await database.db.one<{ id: string }>("select id from booking.operational_cases"))!;
    expect(await caseHistory(database.db, caseId)).toMatchObject([{ action: "Commented", actor: "System", note: expect.stringMatching(new RegExp(`^eSIM Go, .+ \\(Test\\): go-2, ${plans[0]!.sku}$`)) }]);
    expect((await staff("GET", "/attention")).text).toContain("go-2");
    expect((await reportMonth(database.db, "2027-02", true)).unknownOrders).toEqual([{ currency: "USD", amount: 4, count: 1 }]);
    const path = `/attention/unknown/${found!.id}`;
    expect((await staff("POST", path, { role: "esim-editor", form: { reason: "x" } })).status).toBe(403);
    expect((await staff("POST", path, { form: { reason: "" } })).status).toBe(400);
    expect((await staff("POST", path, { form: { reason: "Bought in the portal to try it" } })).location).toContain("done=explained");
    expect((await staff("POST", path, { form: { reason: "x" } })).status).toBe(409);
    expect((await staff("GET", "/attention")).text).not.toContain("go-2");
  });

  it("count a cost in the month in which it was paid, also when that was found out later", async () => {
    await buy([3000]);
    // The last minutes of February in Sydney.
    now = new Date("2027-02-28T12:50:00Z");
    supplier.next = ["lost_after"];
    await jobs();
    for (let count = 0; count < 8; count++) { later(60); await jobs(); }
    expect(await database.db.query("select status from esim.supplier_orders")).toEqual([{ status: "Ordered" }]);
    expect((await amounts("2027-02")).amounts.SupplierCost).toBeGreaterThan(0);
    expect((await amounts("2027-03")).amounts.SupplierCost ?? 0).toBe(0);
    await database.db.run("alter table esim.supplier_orders disable trigger user");
    await database.db.run("update esim.supplier_orders set cost = null, currency = null");
    await database.db.run("alter table esim.supplier_orders enable trigger user");
    expect([(await reportMonth(database.db, "2027-02", true)).withoutCost, (await reportMonth(database.db, "2027-03", true)).withoutCost]).toEqual([1, 0]);
  });

  it("count money in the month in which Stripe moved it, also when we heard of it later", async () => {
    // The last minutes of February in Sydney.
    now = new Date("2027-02-28T12:50:00Z");
    const { units: [unit] } = await buy([3000], { isPaid: false });
    stripe.pay();
    stripe.movesNow();
    later(20);
    await settle();
    await jobs();
    const inMonths = async () => Promise.all(["2027-02", "2027-03", "2027-04"].map(async (month) => { const { Sale, Refund, StripeFee } = (await amounts(month)).amounts; return [Sale, Refund, StripeFee]; }));
    expect(await inMonths()).toEqual([[30, 0, 0.9], [0, 0, 0], [0, 0, 0]]);
    // Staff say in April what a refund from March in Stripe's dashboard was for.
    const refund = stripe.refund(1000);
    stripe.movesNow();
    later(40 * day);
    await settle();
    expect(await recordRefund(services(), unit!, refund.id, 1000, { id: randomUUID(), reason: "x", by: "staff-1" })).toBeNull();
    await askForMovements(database.db, (await database.db.one<{ id: string }>("select id from esim.payments"))!.id, now);
    await jobs();
    expect(await inMonths()).toEqual([[30, 0, 0.9], [0, 10, 0], [0, 0, 0]]);
  });

  it("leave out what an unknown order cost until it is checked in which unit the supplier counts", async () => {
    const { plans } = await buy([3000]);
    await jobs();
    const check = (unit: string | null, currency = "USD") => database.db.run(
      "insert into esim.price_checks (account_id, sku, currency, expected, answered, organisation, organisation_currency, unit, created_by, created_at) select id, 'x', $1::char(3), 4, 400, 'RTGT', $1::char(3), $2, 'x', $3 from esim.supplier_accounts", [currency, unit, now]);
    await check(null);
    supplier.prices[plans[0]!.sku] = 400;
    supplier.add(plans[0]!.sku);
    later(5 * 60);
    const seen = async () => {
      later(61);
      await findUnknownOrders(services());
      return (await database.db.query<{ cost: number | null }>("select cost from esim.unknown_orders")).map(({ cost }) => cost);
    };
    expect(await seen()).toEqual([null]);
    expect((await staff("GET", "/attention")).text).toContain("go-2");
    await check("Minor", "EUR");
    expect(await seen()).toEqual([null]);
    // Also one that was explained meanwhile.
    await database.db.run("update esim.unknown_orders set explanation = 'x', explained_by = 'x', explained_at = $1", [now]);
    await check("Minor");
    expect(await seen()).toEqual([4]);
    await check("Major");
    expect(await seen()).toEqual([4]);
    await expect(database.db.run("update esim.unknown_orders set cost = 5")).rejects.toThrow("stays as it was found");
  });

  it("find unknown orders also when there are more than one list can hold", async () => {
    await buy([3000]);
    await findUnknownOrders(services());
    // Nobody looked for two days. One minute has more than can ever be listed, in the end.
    for (let count = 0; count < 48; count++) { later(60); supplier.add("x"); }
    supplier.mostListed = 5;
    for (let run = 0; run < 6; run++) { later(61); await findUnknownOrders(services()); }
    const found = async () => (await database.db.one<{ count: number }>("select count(*) as count from esim.unknown_orders"))!.count;
    expect(await found()).toBe(48);
    const busy = now;
    for (let count = 0; count < 5; count++) supplier.add("x");
    for (let run = 0; run < 6; run++) { later(61); await findUnknownOrders(services()); }
    expect(await found()).toBe(48);
    // It waits just before that minute, and goes on when the list can be read.
    const { readTo } = (await database.db.one<{ readTo: Date }>(`select read_to as "readTo" from esim.supplier_order_reads`))!;
    expect(busy.getTime() - readTo.getTime()).toBeLessThan(2 * 60_000);
    supplier.mostListed = 6;
    later(61);
    await findUnknownOrders(services());
    expect(await found()).toBe(53);
  });

  it("tell everything about an order but who it is for and what installs it", async () => {
    const { id, reference, units } = await buy([3000], { points: 1000 });
    await jobs();
    await client().send("POST", `/esims/mine/${units[0]}/installation`);
    await giveBack(units[0]!, 1000);
    await jobs();
    expect((await staff("GET", `/orders?order=${reference.toLowerCase()}`)).location).toBe(`/staff/esims/orders/${id}`);
    expect((await staff("GET", "/orders?order=RTGE-NONE")).status).toBe(404);
    const pages = [(await staff("GET", `/orders/${id}`)).text, (await staff("GET", `/orders/${id}/download`)).text, (await staff("GET", "/reports?orders=test")).text, (await staff("GET", "/reports/2027-02")).text,
      (await staff("GET", "/reports/download")).text, (await staff("GET", "/reports/2027-02/download")).text, (await staff("GET", "/attention")).text];
    for (const text of ["Order paid", "Points redeemed", "Supplier ordered", "go-1", "Delivery delivered", "Installation details shown", "Refund asked", "Stripe balance charge"]) {
      expect(pages[0]).toContain(text);
      expect(pages[1]).toContain(text);
    }
    expect(pages[3]).toContain(reference);
    expect(pages[5]).toContain(`2027-02-01,${reference},1,`);
    for (const text of pages) expect(text).not.toMatch(new RegExp(`MATCH-|LPA:|smdp\\.|8900000000|${ann}|@example|client_secret`));
    expect((await staff("GET", "/reports/2027-13")).status).toBe(404);
    expect(await reportEntries(database.db, "2027-01", true)).toEqual([]);
  });

  it("can be asked about, and are open only to staff for eSIMs", async () => {
    const { id } = await buy([3000]);
    for (const path of ["/attention", "/orders", `/orders/${id}`, `/orders/${id}/download`, "/reports", "/reports/download", "/reports/2027-02", "/reports/2027-02/download"]) {
      expect([path, (await staff("GET", path, { role: "" })).status]).toEqual([path, 403]);
      expect([path, (await staff("GET", path, { role: "esim-viewer" })).status]).toEqual([path, 200]);
    }
    const form = { form: randomUUID(), reason: "The customer says it never came" };
    expect((await staff("POST", `/orders/${id}/help`, { role: "", form })).status).toBe(403);
    expect((await staff("POST", `/orders/${id}/help`, { role: "esim-viewer", form: { ...form, reason: "" } })).status).toBe(400);
    for (const one of [form, form, { ...form, form: randomUUID(), reason: "And again" }]) { later(1); expect((await staff("POST", `/orders/${id}/help`, { role: "esim-viewer", form: one })).status).toBe(303); }
    expect(await database.db.query("select reason, esim_order_id from booking.operational_cases")).toEqual([{ reason: "esim_order_asked_for_help", esim_order_id: id }]);
    expect(await database.db.query("select 1 from esim.escalations")).toHaveLength(2);
    // Whoever deals with the case reads there what it is about, without a look at the order.
    const caseId = (await database.db.one<{ id: string }>("select id from booking.operational_cases"))!.id;
    expect((await caseHistory(database.db, caseId)).map(({ action, actor, note }) => [action, actor, note])).toEqual([["Commented", "staff-1", "The customer says it never came"], ["Commented", "staff-1", "And again"]]);
    expect(await attention()).toEqual(["asked_for_help"]);
    expect((await staff("GET", `/orders/${id}`)).text).toContain("The customer says it never came");
    await database.db.run("update booking.operational_cases set resolved_at = $1", [now]);
    expect(await attention()).toEqual([]);
  });
});
