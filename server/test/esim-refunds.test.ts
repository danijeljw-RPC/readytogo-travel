import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { awardEsims } from "../src/esim/awards.ts";
import { decide, deliverEsims } from "../src/esim/deliveries.ts";
import { findPaymentByProvider, settlePayment } from "../src/esim/payments.ts";
import { recordCredit, recordRefund, refundByStaff, sendRefunds } from "../src/esim/refunds.ts";
import { checkAwards } from "../src/rewards/check.ts";
import { balanceOf } from "../src/rewards/ledger.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";
import { FakeStripe } from "./stripe-account.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const day = 24 * 60;

describe("money back for eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let stripe = new FakeStripe();
  let ann: string;
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    now = start;
    [supplier, stripe] = [new FakeEsimGo(), new FakeStripe()];
    supplier.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, booking.operational_cases, consumer.customers, fx.rates, rewards.award_checks cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    await database.db.run("insert into rewards.earning_rules (request_id, product, percentage, starts_at, reason, created_by, created_at) values (gen_random_uuid(), 'Esim', 5, '2026-12-01', 'x', 'staff-1', '2026-12-01')");
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
    ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);
  });
  const settings = () => ({ now: () => now, esims: supplier.settings, esimPayments: stripe.settings });
  const services = () => ({ ...testServices(database.db), ...settings() });
  const client = () => testClient(database.db, settings()).as("ann");
  /** An order with an eSIM for each price, in cents. */
  const buy = async (prices: number[], points = 0) => {
    if (points) await givePoints(database.db, ann, points);
    const plans = [];
    for (const price of prices) plans.push(await sell(database.db, now, ["FR"], { prices: { AUD: price } }));
    const { body: quote } = await client().send("POST", "/esims/quotes", { currency: "AUD", devices: plans.map(({ productId, versionId }) => ({ count: 1, plans: [{ planId: productId, versionId }] })) }, { "idempotency-key": randomUUID() });
    const placed = await client().send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, ...(points ? { points, toPay: quote.total - points / 100 } : {}) });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    if (placed.body.status !== "Paid") {
      await client().send("POST", `/esims/orders/${placed.body.id}/payment`, { returnTo: "app" });
      stripe.pay();
      await check();
    }
    return { id: placed.body.id as string, units: (placed.body.units as { id: string }[]).map(({ id }) => id), plans };
  };
  /** What an event from Stripe leads to. */
  const check = async () => (await settlePayment(services(), (await findPaymentByProvider(database.db, stripe.only.id))!)).outcome;
  const jobs = async () => { await deliverEsims(services()); await sendRefunds(services()); await awardEsims(services()); await awardEsims(services()); };
  const after = async (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); await jobs(); };
  const balance = () => balanceOf(database.db, ann);
  const by = () => ({ id: randomUUID(), reason: "Asked for it", by: "staff-1" });
  const giveBack = (unit: string, value: number, asked = by()) => refundByStaff(services(), unit, value, asked);
  const refunds = () => database.db.query("select cause, status, money_minor as money, points, failure from esim.refunds order by created_at, cause desc, money_minor desc");
  const sent = () => stripe.refunds.map(({ amount, status }) => `${amount} ${status}`);
  const cases = async () => {
    const found = await database.db.query<{ reason: string; orderId: string | null }>('select reason, esim_order_id as "orderId" from booking.operational_cases where resolved_at is null order by created_at, reason');
    // Staff have to see which order each is about.
    expect(found.filter(({ orderId }) => orderId === null)).toEqual([]);
    return found.map(({ reason }) => reason);
  };
  const shownRefunds = async (id: string) => (await client().send("GET", `/esims/orders/${id}`)).body.units.map(({ refund }: any) => refund);
  /** Two eSIMs for AUD 30 each, of which AUD 10 are paid with 1,000 points. Delivered, and the points that they earned are given. */
  const twoTravellers = async () => {
    const order = await buy([3000, 3000], 1000);
    await jobs();
    await after(10);
    expect(await balance()).toEqual({ available: 0, pending: 250, reserved: 0 });
    return order;
  };

  it("gives one of two travellers AUD 25 and 500 points back, and takes the 125 that it earned", async () => {
    const { id, units } = await twoTravellers();
    expect(await shownRefunds(id)).toEqual([null, null]);
    const asked = by();
    expect([await giveBack(units[0]!, 3000, asked), await giveBack(units[0]!, 3000, asked)]).toEqual([null, null]);
    expect(await shownRefunds(id)).toEqual([{ money: 25, points: 500, isComplete: false }, null]);
    await Promise.all([1, 2, 3].map(() => sendRefunds(services())));
    await after(5);
    expect([sent(), await refunds()]).toEqual([["2500 succeeded"], [{ cause: "Staff", status: "Succeeded", money: 2500, points: 500, failure: null }]]);
    expect(stripe.calls.find(({ path }) => path === "/refunds")!.form).toMatchObject({ payment_intent: stripe.only.id, amount: "2500" });
    expect(await balance()).toEqual({ available: 500, pending: 125, reserved: 0 });
    expect(await shownRefunds(id)).toEqual([{ money: 25, points: 500, isComplete: true }, null]);
    expectSchema(schemas.EsimRefund!, (await shownRefunds(id)).slice(0, 1), "refund");
    // Stripe tells us of it, more than once.
    for (const _ of [1, 2]) expect(await check()).toBe("saved");
    expect(await cases()).toEqual([]);
    expect(await giveBack(units[0]!, 1)).toBe("amount_invalid");
    // What was ordered and paid stays as it was.
    expect(await database.db.query("select money_minor, points from esim.order_units order by number")).toEqual([{ money_minor: 2500, points: 500 }, { money_minor: 2500, points: 500 }]);
  });

  it("adds up parts of an eSIM to exactly what was paid", async () => {
    const { units: [unit] } = await buy([3333], 1000);
    await jobs();
    await after(10);
    const earned = (await balance()).pending;
    for (const part of [1111, 1, 2000]) {
      expect(await giveBack(unit!, part)).toBeNull();
      await after(1);
    }
    expect(await giveBack(unit!, 222)).toBe("amount_invalid");
    expect(await giveBack(unit!, 221)).toBeNull();
    await after(1);
    expect(stripe.refunds.reduce((sum, { amount }) => sum + amount, 0)).toBe(2333);
    expect(earned).toBeGreaterThan(0);
    expect(await balance()).toEqual({ available: 1000, pending: 0, reserved: 0 });
  });

  it("takes points below zero that were earned and spent, and gives none for money that went back first", async () => {
    const { units } = await buy([3000, 3000]);
    await jobs();
    await after(10);
    await after(31 * day);
    expect(await balance()).toMatchObject({ available: 300 });
    await givePoints(database.db, ann, -300);
    await giveBack(units[0]!, 3000);
    await after(1);
    expect(await balance()).toMatchObject({ available: -150, pending: 0 });
    const second = await buy([2000]);
    await deliverEsims(services());
    await giveBack(second.units[0]!, 2000);
    await sendRefunds(services());
    await after(10);
    expect(await balance()).toMatchObject({ available: -150, pending: 0 });
  });

  it("sends the money of an eSIM that was not delivered by itself", async () => {
    const { id, units } = await buy([3000, 3000], 1000);
    expect(await giveBack(units[0]!, 100)).toBe("not_ended");
    expect(await decide(services(), units[1]!, { action: "GiveUp" }, by())).toBeNull();
    expect(await shownRefunds(id)).toEqual([null, { money: 25, points: 500, isComplete: false }]);
    await jobs();
    expect([await refunds(), sent()]).toEqual([[{ cause: "NotDelivered", status: "Succeeded", money: 2500, points: 0, failure: null }], ["2500 succeeded"]]);
    await after(10);
    expect(await balance()).toEqual({ available: 500, pending: 125, reserved: 0 });
    expect(await shownRefunds(id)).toEqual([null, { money: 25, points: 500, isComplete: true }]);
    // The other one is delivered all the same.
    expect(await database.db.query("select status from esim.fulfilments order by status")).toEqual([{ status: "Delivered" }, { status: "Failed" }]);
    expect(await cases()).toEqual([]);
  });

  it("gives back points alone when points paid for everything", async () => {
    const { id, units } = await buy([3000, 3000], 6000);
    await jobs();
    expect(await giveBack(units[0]!, 1500)).toBeNull();
    expect(await balance()).toMatchObject({ available: 1500 });
    expect(await decide(services(), units[1]!, { action: "GiveUp" }, by())).toBe("not_held");
    expect([await refunds(), sent(), await shownRefunds(id)]).toEqual([[{ cause: "Staff", status: "Succeeded", money: 0, points: 1500, failure: null }], [], [{ money: 0, points: 1500, isComplete: true }, null]]);
  });

  it("does not send money twice when Stripe's answer was lost, also days later", async () => {
    const { units } = await buy([3000]);
    await jobs();
    await giveBack(units[0]!, 3000);
    stripe.failing = [{ path: /^\/refunds$/, status: null }];
    await sendRefunds(services());
    expect(await refunds()).toMatchObject([{ status: "Retrying", failure: "unanswered" }]);
    expect(sent()).toEqual(["3000 succeeded"]);
    await after(3 * day);
    expect([await refunds(), sent()]).toEqual([[{ cause: "Staff", status: "Succeeded", money: 3000, points: 0, failure: null }], ["3000 succeeded"]]);
  });

  it("waits for a slow refund, and tells staff when one fails", async () => {
    const { id, units } = await buy([3000], 1000);
    await jobs();
    await after(10);
    stripe.refundsAre = "pending";
    await giveBack(units[0]!, 3000);
    await sendRefunds(services());
    expect([await refunds(), (await balance()).available]).toEqual([[{ cause: "Staff", status: "Retrying", money: 2000, points: 1000, failure: "on_its_way" }], 0]);
    stripe.refunds[0]!.status = "succeeded";
    await check();
    expect(await balance()).toMatchObject({ available: 1000, pending: 0 });
    // The customer's bank sends it back. The points stay where they are, and only the money is owed again.
    stripe.refundFails();
    await check();
    expect(await refunds()).toMatchObject([{ status: "Failed", failure: "failed" }]);
    expect(await cases()).toEqual(["esim_payment_refund_failed", "esim_refund_failed"]);
    stripe.refundsAre = "succeeded";
    expect(await giveBack(units[0]!, 3000)).toBeNull();
    await sendRefunds(services());
    expect([sent(), await balance()]).toEqual([["2000 succeeded", "2000 failed"], { available: 1000, pending: 0, reserved: 0 }]);
    expect(await shownRefunds(id)).toEqual([{ money: 20, points: 1000, isComplete: true }]);
  });

  it("waits while a bank decides, keeps everything when we win, and sends nothing more when we lose", async () => {
    const { units } = await twoTravellers();
    await giveBack(units[0]!, 3000);
    stripe.dispute("needs_response");
    await check();
    await sendRefunds(services());
    expect([await refunds(), sent()]).toMatchObject([[{ status: "Retrying", failure: "payment_unclear" }], []]);
    expect(await giveBack(units[1]!, 3000)).toBe("payment_disputed");
    stripe.dispute("won");
    await check();
    await after(61);
    expect(sent()).toEqual(["2500 succeeded"]);
    expect(await balance()).toMatchObject({ available: 500, pending: 125 });
    expect(await cases()).toEqual(["esim_payment_disputed"]);

    const lost = await buy([4000, 2000]);
    await jobs();
    await after(10);
    const before = await balance();
    await giveBack(lost.units[0]!, 1000);
    stripe.dispute("needs_response");
    await check();
    stripe.dispute("lost");
    for (const _ of [1, 2]) await check();
    await after(61);
    expect(sent()).toEqual(["2500 succeeded"]);
    expect((await refunds()).slice(1)).toEqual([{ cause: "Staff", status: "Failed", money: 1000, points: 0, failure: "replaced" }, ...[4000, 2000].map((money) => ({ cause: "Dispute", status: "Succeeded", money, points: 0, failure: null }))]);
    expect((await balance()).pending).toBe(before.pending - 300);
    expect(await cases()).toContain("esim_dispute_lost");
    for (const unit of lost.units) expect(await giveBack(unit, 1)).toBe("amount_invalid");
  });

  it("stops while somebody sent money in Stripe, until staff say what it was for", async () => {
    const { units } = await twoTravellers();
    const made = stripe.refund(2500);
    await check();
    expect(await cases()).toEqual(["esim_payment_refunded_at_stripe"]);
    await giveBack(units[1]!, 1200);
    await sendRefunds(services());
    expect(sent()).toEqual(["2500 succeeded"]);
    const record = (unit: string, id: string, money: number, asked = by()) => recordRefund(services(), unit, id, money, asked);
    expect([await record(units[0]!, "re_other", 2500), await record(units[0]!, made.id, 2501)]).toEqual(["refund_unknown", "amount_invalid"]);
    const asked = by();
    for (const _ of [1, 2]) expect(await record(units[0]!, made.id, 2500, asked)).toBeNull();
    expect(await record(units[0]!, made.id, 2500)).toBe("refund_used");
    expect(await record(units[1]!, made.id, 1)).toBe("amount_invalid");
    expect(await balance()).toMatchObject({ available: 500, pending: 125 });
    await after(61);
    expect(sent()).toEqual(["1000 succeeded", "2500 succeeded"]);
    expect(await record(units[1]!, stripe.refunds[0]!.id, 1000)).toBe("refund_used");
  });

  it("notices when a refund from Stripe's dashboard fails later, for every eSIM that it was for", async () => {
    const { id, units } = await twoTravellers();
    const made = stripe.refund(3000);
    await check();
    const record = (unit: string, money: number) => recordRefund(services(), unit, made.id, money, by());
    expect([await record(units[0]!, 2000), await record(units[1]!, 1000)]).toEqual([null, null]);
    expect(await shownRefunds(id)).toMatchObject([{ money: 20, isComplete: true }, { money: 10, isComplete: true }]);
    await database.db.run("truncate booking.operational_cases cascade");
    stripe.refundFails(made);
    for (const _ of [1, 2]) expect(await check()).toBe("saved");
    expect(await refunds()).toMatchObject([{ status: "Failed", failure: "failed" }, { status: "Failed", failure: "failed" }]);
    expect((await cases()).toSorted()).toEqual(["esim_payment_refund_failed", "esim_refund_failed"]);
    // The customer is still owed it, so staff can give it again.
    expect(await giveBack(units[0]!, 3000)).toBeNull();
    await after(1);
    expect(sent()[0]).toBe("2500 succeeded");
  });

  it("reads all of Stripe's refunds, however many there are", async () => {
    const { units } = await twoTravellers();
    stripe.pageOf = 2;
    for (const _ of [1, 2, 3, 4, 5]) expect(await giveBack(units[0]!, 300)).toBeNull();
    await after(1);
    expect(sent()).toHaveLength(5);
    const oldest = stripe.refunds.at(-1)!;
    stripe.refundFails(oldest);
    expect(await check()).toBe("saved");
    expect(await database.db.query("select provider_id from esim.refunds where status = 'Failed'")).toEqual([{ provider_id: oldest.id }]);
    // Half a list is none.
    stripe.failing = [{ path: /starting_after/, status: 500 }];
    expect(await check()).toBe("unanswered");
  });

  it("counts what the bank took in full when a refund that was on its way fails after a lost dispute", async () => {
    const { units } = await twoTravellers();
    stripe.refundsAre = "pending";
    expect(await giveBack(units[0]!, 1200)).toBeNull();
    await sendRefunds(services());
    stripe.dispute("lost");
    await check();
    const taken = async () => (await database.db.one<{ money: number }>("select coalesce(sum(money_minor), 0)::int as money from esim.refunds where cause = 'Dispute' and status <> 'Failed'"))!.money;
    expect(await taken()).toBe(4000);
    await check();
    expect(await taken()).toBe(4000);
    stripe.refundFails();
    for (const _ of [1, 2]) await check();
    expect(await taken()).toBe(5000);
    expect((await balance()).pending).toBe(0);
    stripe.dispute("won");
    await check();
    expect(await taken()).toBe(0);
    stripe.dispute("lost");
    await check();
    expect(await taken()).toBe(0);
  });

  it("lets staff withdraw one that was bought, and keeps the supplier's credit apart", async () => {
    const { units: [unit] } = await buy([3000], 1000);
    expect(await recordCredit(services(), unit!, { currency: "AUD", amount: 1, reference: "CN-1" }, by())).toBe("credit_too_high");
    supplier.next = ["slow"];
    supplier.isHidden = true;
    await deliverEsims(services());
    await after(31);
    const { cost } = (await database.db.one<{ cost: number }>("select cost from esim.supplier_orders where status = 'Ordered'"))!;
    expect(await decide(services(), unit!, { action: "GiveUp" }, by())).toBe("may_be_ordered");
    expect(await decide(services(), unit!, { action: "Withdraw" }, by())).toBeNull();
    await sendRefunds(services());
    expect([sent(), await balance()]).toMatchObject([["2000 succeeded"], { available: 1000, pending: 0, reserved: 0 }]);
    const before = await refunds();
    const asked = by();
    const credit = (amount: number, one = by(), currency = "AUD") => recordCredit(services(), unit!, { currency, amount, reference: "CN-1" }, one);
    expect([await credit(cost / 2, asked), await credit(cost / 2, asked), await credit(cost / 2 + 0.01), await credit(cost / 4, by(), "USD"), await credit(cost / 2)]).toEqual([null, null, "credit_too_high", "credit_too_high", null]);
    expect([await refunds(), sent()]).toEqual([before, ["2000 succeeded"]]);
  });

  it("is never more than was paid, whoever asks at the same time", async () => {
    const { units: [unit] } = await buy([3000]);
    await jobs();
    const answers = await Promise.all([1, 2, 3].map(() => giveBack(unit!, 2000)));
    expect(answers.filter((answer) => answer === null)).toHaveLength(1);
    const add = (money: number) => database.db.run(
      `insert into esim.refunds (id, unit_id, order_id, cause, status, value_minor, money_minor, points, provider_amount, reason, created_by, created_at, next_attempt_at)
       select gen_random_uuid(), id, order_id, 'Staff', 'Pending', $2, $2, 0, $2, 'x', 'x', $3, $3 from esim.order_units where id = $1`, [unit, money, now]);
    await expect(add(1001)).rejects.toThrow("more goes back than was paid");
    await expect(database.db.run("update esim.refunds set money_minor = 1")).rejects.toThrow("does not change");
    await expect(database.db.run("delete from esim.refunds")).rejects.toThrow("does not change");
  });

  it("is looked at once a day for points that do not fit", async () => {
    const { units } = await twoTravellers();
    await after(40 * day);
    await checkAwards(services());
    expect(await cases()).toEqual([]);
    await database.db.run(
      `insert into esim.refunds (id, unit_id, order_id, cause, status, value_minor, money_minor, points, provider_amount, provider_id, reason, created_by, created_at, ended_at)
       select gen_random_uuid(), id, order_id, 'Staff', 'Succeeded', 3000, 2500, 500, 2500, 're_x', 'x', 'x', $2, $2 from esim.order_units where id = $1`, [units[0], now]);
    await after(2 * day);
    for (const _ of [1, 2, 3]) await checkAwards(services());
    expect(await cases()).toEqual(["esim_points_left_after_refund", "esim_points_not_returned"]);
  });

  it("is shown to staff, and only given by publishers, with a reason and a look at it first", async () => {
    const { id, units: [unit] } = await twoTravellers();
    const staff = async (method: string, path: string, input: Record<string, string> = {}, role = "esim-publisher") => {
      const app = createAdminApp({ ...services(), authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: [role], needsTwoStep: false }) }, {} as StaffSignIn);
      const response = await app.request(`https://admin.example.test/staff/esims/deliveries/${unit}${path}`, method === "GET" ? {} : {
        method, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://admin.example.test", "sec-fetch-site": "same-origin" }, body: new URLSearchParams(input),
      });
      return { status: response.status, text: await response.text() };
    };
    const first = await staff("GET", "");
    for (const text of ["Money back", "AUD 25.00", "Preview", "Refund that was sent in Stripe", "Credit from eSIM Go"]) expect(first.text).toContain(text);
    expect((await staff("GET", "", {}, "esim-viewer")).text).not.toContain("Preview");
    const form = randomUUID();
    const typed = { form, value: "30.00", reason: "Phone is too old" };
    for (const path of ["/refund", "/recorded", "/credit"]) expect((await staff("POST", path, typed, "esim-viewer")).status).toBe(403);
    for (const wrong of [{ value: "1.234" }, { value: "x" }, { reason: "" }]) expect((await staff("POST", "/refund", { ...typed, ...wrong })).status).toBe(400);
    expect(await staff("POST", "/refund", { ...typed, value: "30.01" })).toMatchObject({ status: 409 });
    const preview = await staff("POST", "/refund", typed);
    expect([preview.status, await refunds()]).toEqual([200, []]);
    for (const text of ["AUD 25.00", "500", "Phone is too old", "Give back"]) expect(preview.text).toContain(text);
    for (const _ of [1, 2]) expect((await staff("POST", "/refund", { ...typed, confirmed: "yes" })).status).toBe(303);
    expect(await refunds()).toHaveLength(1);
    await sendRefunds(services());
    expect((await staff("POST", "/recorded", { form, reference: "x", value: "1", reason: "x" })).status).toBe(400);
    expect((await staff("POST", "/credit", { form, currency: "AUD", value: "0", reference: "CN", reason: "x" })).status).toBe(400);
    const page = (await staff("GET", "")).text;
    for (const text of ["Succeeded", "re_1x", "Phone is too old", "staff-1"]) expect(page).toContain(text);
    expect(await shownRefunds(id)).toMatchObject([{ isComplete: true }, null]);
  });
});
