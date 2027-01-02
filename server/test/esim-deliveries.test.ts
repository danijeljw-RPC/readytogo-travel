import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { decide, deliverEsims, installDetailsOf, type StaffAction } from "../src/esim/deliveries.ts";
import { fundsNow, readBalance, recheckSupply, saveFundSettings } from "../src/esim/funds.ts";
import { findPaymentByProvider, settlePayment } from "../src/esim/payments.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testPayments, testServices, useDatabase } from "./harness.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";
import { FakeStripe } from "./stripe-account.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
type Sold = Awaited<ReturnType<typeof sell>>;

describe("delivering eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let stripe = new FakeStripe();
  let account: number;
  let ann: string;
  let one: Sold;
  let two: Sold;
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    now = start;
    [supplier, stripe] = [new FakeEsimGo(), new FakeStripe()];
    supplier.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, booking.operational_cases, consumer.customers, fx.rates cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    account = await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
    ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);
    await givePoints(database.db, ann, 9000);
    [one, two] = [await sell(database.db, start, ["FR"], { prices: { AUD: 3000 } }), await sell(database.db, start, ["DE"], { prices: { AUD: 3000 } })];
    supplier.prices = { [one.sku]: 10, [two.sku]: 12 };
  });
  const settings = () => ({ now: () => now, esims: supplier.settings, esimPayments: stripe.settings });
  const services = (change: object = {}) => ({ ...testServices(database.db), ...settings(), ...change });
  const client = () => testClient(database.db, settings()).as("ann");
  /** A paid order with one eSIM for each of these products. Without points, Stripe takes the money. */
  const paid = async (products: Sold[], points = products.length * 3000) => {
    const quote = (await client().send("POST", "/esims/quotes", { currency: "AUD", devices: products.map(({ productId, versionId }) => ({ count: 1, plans: [{ planId: productId, versionId }] })) }, { "idempotency-key": randomUUID() })).body;
    const placed = await client().send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, ...(points ? { points, toPay: quote.total - points / 100 } : {}) });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const id = placed.body.id as string;
    if (placed.body.status !== "Paid") {
      expect((await client().send("POST", `/esims/orders/${id}/payment`, { returnTo: "app" })).status).toBe(200);
      stripe.pay();
      expect((await settlePayment(services(), (await findPaymentByProvider(database.db, stripe.only.id))!)).outcome).toBe("saved");
    }
    return { id, reference: placed.body.reference as string, units: (placed.body.units as { id: string }[]).map((unit) => unit.id) };
  };
  const run = () => deliverEsims(services());
  const after = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); return run(); };
  const states = async () => (await database.db.query<{ status: string; reason: string | null }>("select f.status, f.reason from esim.fulfilments f join esim.order_units u on u.id = f.id order by f.created_at, u.number")).map(({ status, reason }) => (reason ? `${status}: ${reason}` : status));
  const attempts = async () => (await database.db.query<{ status: string }>("select status from esim.supplier_orders order by id")).map(({ status }) => status);
  const cases = async () => {
    const found = await database.db.query<{ reason: string; isOfOrder: boolean }>(
      `select reason, esim_order_id is not null as "isOfOrder" from booking.operational_cases where resolved_at is null order by created_at, reason`);
    // Staff have to see which order each is about.
    expect(found.filter(({ isOfOrder }) => !isOfOrder)).toEqual([]);
    return found.map(({ reason }) => reason);
  };
  const pointsNow = async () => (await database.db.one("select sum(available)::int as available, sum(reserved)::int as reserved from rewards.entries where customer_id = $1", [ann]))!;
  const by = () => ({ id: randomUUID(), reason: "Looked in the portal", by: "staff-1" });
  const choose = (unit: string, asked: StaffAction) => decide(services(), unit, asked, by());

  it("orders each eSIM once, links it to its unit and settles what was held", async () => {
    const { id, units } = await paid([one, two]);
    expect((await client().send("GET", `/esims/orders/${id}`)).body.units.map(({ delivery }: any) => delivery)).toEqual(["Preparing", "Preparing"]);
    expect(await fundsNow(database.db, account)).toMatchObject({ held: 22 });
    await run();
    expect([await states(), await attempts(), supplier.made.length]).toEqual([["Delivered", "Delivered"], ["Ordered", "Ordered"], 2]);
    const linked = await database.db.query<{ sku: string; reference: string; iccid: string }>(
      "select s.unit_id, s.sku, s.reference, s.currency, s.cost, d.iccid from esim.supplier_orders s join esim.delivered_esims d on d.supplier_order_id = s.id and d.unit_id = s.unit_id order by s.cost");
    expect(linked).toMatchObject([{ unit_id: units[0], sku: one.sku, currency: "AUD", cost: 10 }, { unit_id: units[1], sku: two.sku, currency: "AUD", cost: 12 }]);
    for (const { sku, reference, iccid } of linked) expect(supplier.made.find((order) => order.reference === reference)!.lines).toMatchObject([{ sku, esims: [{ iccid }] }]);
    expect(await database.db.query("select outcome, amount from esim.fund_holds")).toEqual([{ outcome: "Spent", amount: 22 }]);
    expect(await pointsNow()).toEqual({ available: 3000, reserved: 0 });
    expect(supplier.asked).toHaveLength(2);
    const order = (await client().send("GET", `/esims/orders/${id}`)).body;
    expect(order.units.map(({ delivery }: any) => delivery)).toEqual(["Ready", "Ready"]);
    expect(JSON.stringify(order)).not.toMatch(/MATCH|smdp|8900000000|go-1/);
    await after(5);
    expect(supplier.made).toHaveLength(2);
    expect(await cases()).toEqual([]);
  });

  it("is never ordered twice by workers at the same time", async () => {
    await paid([one, one, two]);
    await Promise.all([run(), run(), run(), run()]);
    for (const _ of [1, 2, 3]) await after(20);
    expect([await states(), supplier.made.length]).toEqual([["Delivered", "Delivered", "Delivered"], 3]);
  });

  it("finds the order after an answer was lost, and does not order again", async () => {
    supplier.next = ["lost_after"];
    await paid([one]);
    await run();
    expect([await states(), await attempts()]).toEqual([["Retrying: order_unclear"], ["Unclear"]]);
    supplier.isListDown = true;
    await after(1);
    expect(await states()).toEqual(["Retrying: order_unclear"]);
    supplier.isListDown = false;
    await after(10);
    expect([await states(), supplier.made.length]).toEqual([["Delivered"], 1]);
  });

  it("finds the order after we crashed while it was made", async () => {
    await paid([one]);
    supplier.during = async () => { supplier.add(one.sku); throw new Error("the worker died"); };
    await run();
    expect([await states(), await attempts()]).toEqual([["Processing"], ["Started"]]);
    supplier.during = async () => {};
    await after(1);
    expect(await states()).toEqual(["Processing"]);
    await after(2);
    expect([await states(), supplier.made.length]).toEqual([["Delivered"], 1]);
  });

  it("leaves it to staff when nobody can tell whether it was ordered", async () => {
    supplier.next = ["lost_before"];
    const { units: [unit] } = await paid([one]);
    await run();
    for (const minutes of [1, 15, 60, 60]) await after(minutes);
    expect([await states(), supplier.made.length, await cases()]).toEqual([["Held: esim_order_unclear"], 0, ["esim_delivery_waiting", "esim_order_unclear"]]);
    await after(600);
    expect(supplier.made).toEqual([]);
    expect([await choose(unit!, { action: "GiveUp" }), await choose(unit!, { action: "Link", reference: "go-9" })]).toEqual(["may_be_ordered", "reference_unknown"]);
    expect(await choose(unit!, { action: "NotOrdered" })).toBeNull();
    expect(await cases()).toEqual([]);
    await run();
    expect([await states(), await attempts(), supplier.made.length]).toEqual([["Delivered"], ["NotMade", "Ordered"], 1]);
    expect(await choose(unit!, { action: "GiveUp" })).toBe("not_held");
  });

  it("does not guess between two orders that look alike", async () => {
    supplier.next = ["lost_after"];
    const { units: [unit] } = await paid([one]);
    await run();
    supplier.add(one.sku);
    supplier.add(two.sku);
    await after(1);
    expect(await states()).toEqual(["Held: esim_order_unclear"]);
    expect(await choose(unit!, { action: "Link", reference: "go-3" })).toBe("does_not_fit");
    expect(await choose(unit!, { action: "Retry" })).toBeNull();
    await run();
    expect([await states(), supplier.made.length]).toEqual([["Held: esim_order_unclear"], 3]);
    expect(await choose(unit!, { action: "Link", reference: "go-1" })).toBeNull();
    await run();
    expect(await states()).toEqual(["Delivered"]);
    expect(await database.db.query("select cost from esim.supplier_orders")).toEqual([{ cost: 10 }]);
    supplier.next = ["lost_before"];
    now = new Date(now.getTime() + 60 * 60_000);
    const { units: [other] } = await paid([one]);
    await run();
    await after(150);
    expect(await choose(other!, { action: "Link", reference: "go-1" })).toBe("reference_used");
  });

  it("keeps two lost answers for the same product apart", async () => {
    supplier.next = ["lost_after"];
    await paid([one, one]);
    await run();
    expect((await states()).sort()).toEqual(["Retrying: order_unclear", "Retrying: supplier_busy"]);
    supplier.isHidden = true;
    await after(5);
    expect([(await states()).sort(), supplier.made.length]).toEqual([["Retrying: order_unclear", "Retrying: supplier_busy"], 1]);
    supplier.isHidden = false;
    await after(10);
    await after(1);
    expect([await states(), supplier.made.length]).toEqual([["Delivered", "Delivered"], 2]);
  });

  it("gives up only the eSIM that cannot be had, and gives its points back", async () => {
    const { id } = await paid([one, two], 1000);
    supplier.change = (answer) => ({ ...answer, isValid: !answer.lines.some(({ sku }) => sku === two.sku) });
    await run();
    expect([await states(), (await attempts()).sort()]).toEqual([["Delivered", "Retrying: refused"], ["Ordered", "Refused"]]);
    await after(16);
    await after(31);
    expect([await states(), supplier.made.length]).toEqual([["Delivered", "Failed: refused"], 1]);
    expect(await pointsNow()).toEqual({ available: 8500, reserved: 0 });
    expect(await database.db.query("select outcome, amount from esim.fund_holds")).toEqual([{ outcome: "Spent", amount: 10 }]);
    expect(await cases()).toEqual(["esim_not_delivered"]);
    expect((await client().send("GET", `/esims/orders/${id}`)).body.units.map(({ delivery }: any) => delivery)).toEqual(["Ready", "Failed"]);
  });

  it("delivers the eSIM that still earns enough when the other costs too much", async () => {
    await paid([one, two]);
    supplier.prices = { ...supplier.prices, [two.sku]: 31 };
    await run();
    expect([(await states()).sort(), supplier.made.length]).toEqual([["Delivered", "Retrying: cost_too_high"], 1]);
  });

  it("tells staff of every eSIM that waits while nothing can be bought, and not only of the oldest", async () => {
    await paid([one, two, one]);
    supplier.isOn = false;
    now = new Date(now.getTime() + 20 * 60_000);
    for (const count of [2, 3, 3]) {
      await deliverEsims(services(), 2);
      expect(await cases()).toHaveLength(count);
    }
  });

  it("orders nothing while staff have stopped it, it is switched off or our key is refused", async () => {
    const { units: [unit] } = await paid([one]);
    const stop = (isStopped: boolean) => saveFundSettings(database.db, account, randomUUID(), { isStopped, lowBalance: null, countsTestCredit: false, reason: "x" }, "staff-1", now);
    await stop(true);
    await run();
    expect([await states(), supplier.made.length]).toEqual([["Retrying: stopped"], 0]);
    await stop(false);
    supplier.isOn = false;
    await after(20);
    expect([await states(), await cases()]).toEqual([["Retrying: stopped"], ["esim_delivery_waiting"]]);
    supplier.isOn = true;
    supplier.next = ["unauthorised"];
    await run();
    expect([await states(), await attempts()]).toEqual([["Retrying: supplier_unauthorised"], ["Refused"]]);
    await stop(true);
    await after(24 * 60);
    expect(await states()).toEqual(["Held: esim_delivery_waiting"]);
    await stop(false);
    expect(await choose(unit!, { action: "Retry" })).toBeNull();
    await run();
    expect([await states(), await cases()]).toEqual([["Delivered"], []]);
  });

  it("waits for money at the supplier", async () => {
    await paid([one]);
    supplier.organisationNow = { ...supplier.organisationNow, balance: 5 };
    await run();
    expect([await states(), supplier.made.length]).toEqual([["Retrying: funds_short"], 0]);
    supplier.organisationNow = { ...supplier.organisationNow, balance: 500 };
    await after(5);
    expect(await states()).toEqual(["Delivered"]);
  });

  it("waits for money for what is left when the rest cannot be had", async () => {
    await paid([one, two]);
    supplier.change = (answer) => ({ ...answer, isValid: !answer.lines.some(({ sku }) => sku === two.sku) });
    supplier.organisationNow = { ...supplier.organisationNow, balance: 5 };
    await run();
    expect([(await states()).sort(), supplier.made.length]).toEqual([["Retrying: funds_short", "Retrying: refused"], 0]);
    supplier.organisationNow = { ...supplier.organisationNow, balance: 10 };
    await after(5);
    expect([(await states()).sort(), supplier.made.length]).toEqual([["Delivered", "Retrying: refused"], 1]);
  });

  const balance = (amount: number) => { supplier.organisationNow = { ...supplier.organisationNow, balance: amount }; };
  it("counts each purchase from the time that it was made, and holds only what is still to be bought", async () => {
    balance(100);
    await paid([one, two]);
    supplier.change = (answer) => ({ ...answer, isValid: !answer.lines.some(({ sku }) => sku === two.sku) });
    await run();
    expect(await fundsNow(database.db, account)).toMatchObject({ held: 12, left: 78 });
    supplier.change = (answer) => answer;
    balance(90);
    await after(16);
    expect(await states()).toEqual(["Delivered", "Delivered"]);
    expect(await fundsNow(database.db, account)).toMatchObject({ held: 0, left: 78 });
    expect(await database.db.query("select outcome, amount from esim.fund_holds")).toEqual([{ outcome: "Spent", amount: 22 }]);
  });

  it("does not count a purchase again that was only found after the balance was read", async () => {
    balance(100);
    supplier.next = ["lost_after"];
    await paid([one]);
    await run();
    now = new Date(now.getTime() + 5 * 60_000);
    balance(90);
    await readBalance(services(), true);
    await after(5);
    expect(await states()).toEqual(["Delivered"]);
    expect(await fundsNow(database.db, account)).toMatchObject({ held: 0, left: 90 });
  });

  it("counts what was held when nobody can read what the supplier took", async () => {
    balance(100);
    const buy = supplier.buy.bind(supplier);
    supplier.buy = async (sku) => ({ ...await buy(sku), total: null });
    await paid([one]);
    await run();
    expect([await states(), await database.db.query("select cost from esim.supplier_orders")]).toEqual([["Delivered"], [{ cost: null }]]);
    expect(await fundsNow(database.db, account)).toMatchObject({ held: 0, left: 90 });
    expect(await database.db.query("select outcome, amount from esim.fund_holds")).toEqual([{ outcome: "Spent", amount: 10 }]);
  });

  it("does not hold money again for what was bought while the supplier was asked", async () => {
    balance(100);
    const { id } = await paid([one, two]);
    now = new Date(now.getTime() + 10 * 60_000);
    let isFirst = true;
    supplier.change = async (answer) => {
      if (isFirst) {
        isFirst = false;
        supplier.next = ["slow", "lost_before"];
        await run();
      }
      return answer;
    };
    expect(await recheckSupply(services(), id, "Procurement")).toBeNull();
    expect((await attempts()).sort()).toEqual(["Ordered", "Unclear"]);
    const { left, cost } = (await database.db.one<{ left: number; cost: number }>("select (select amount from esim.fund_holds) as left, cost from esim.supplier_orders where status = 'Ordered'"))!;
    expect(left + cost).toBe(22);
  });

  it("waits until the supplier has the eSIM, and then tells staff", async () => {
    supplier.next = ["slow", "slow"];
    const { units } = await paid([one, two]);
    supplier.isHidden = true;
    await run();
    expect([await states(), supplier.made.length]).toEqual([["Retrying: esim_not_ready", "Retrying: esim_not_ready"], 2]);
    await after(31);
    expect(await states()).toEqual(["Held: esim_details_missing", "Held: esim_details_missing"]);
    supplier.isHidden = false;
    expect(await choose(units[0]!, { action: "GiveUp" })).toBe("may_be_ordered");
    for (const unit of units) expect(await choose(unit, { action: "Retry" })).toBeNull();
    await run();
    expect([await states(), supplier.made.length, await cases()]).toEqual([["Delivered", "Delivered"], 2, []]);
  });

  it("keeps back what the customer's money was taken back for, before and after it was ordered", async () => {
    const reverse = () => database.db.run("update esim.payments set is_disputed = true, updated_at = $1", [now]);
    const first = await paid([one], 0);
    await reverse();
    await run();
    expect([await states(), supplier.made.length, await cases()]).toEqual([["Held: esim_payment_reversed"], 0, ["esim_payment_reversed"]]);
    expect(await choose(first.units[0]!, { action: "GiveUp" })).toBeNull();
    expect(await cases()).toEqual(["esim_not_delivered"]);
    const second = await paid([one], 0);
    supplier.during = async () => { await reverse(); };
    await run();
    expect([await states(), supplier.made.length, (await database.db.query("select 1 from esim.delivered_esims")).length]).toEqual([["Failed: given_up", "Held: esim_payment_reversed"], 1, 0]);
    // Staff can hand it over all the same.
    expect(await choose(second.units[0]!, { action: "Retry" })).toBeNull();
    await run();
    expect([(await states()).at(-1), supplier.made.length]).toEqual(["Delivered", 1]);
  });

  it("keeps what installs an eSIM encrypted, also after the key was changed", async () => {
    const { units: [unit] } = await paid([one]);
    await run();
    const stored = () => database.db.one<{ protected_details: string }>("select protected_details from esim.delivered_esims");
    const before = (await stored())!.protected_details;
    expect(Buffer.from(before, "base64").toString("latin1")).not.toContain("MATCH");
    const keys: [string, string] = ["new-key", testPayments.dataKeys[0]];
    await deliverEsims(services({ payments: { ...testPayments, dataKeys: keys } }));
    const afterwards = (await stored())!.protected_details;
    expect(afterwards).not.toBe(before);
    expect(installDetailsOf(["new-key"], unit!, afterwards)).toEqual({ matchingId: "MATCH-1", smdpAddress: "smdp.example.com" });
    for (const level of ["error", "warn"] as const) expect(JSON.stringify(vi.mocked(console[level]).mock.calls)).not.toMatch(/MATCH|smdp/);
  });

  it("is guarded by the database", async () => {
    const { units: [unit] } = await paid([one]);
    await run();
    for (const sql of [
      "update esim.fulfilments set status = 'Pending', ended_at = null, next_attempt_at = now()", "delete from esim.fulfilments", "update esim.supplier_orders set cost = 1", "delete from esim.supplier_orders",
      `insert into esim.supplier_orders (unit_id, account_id, sku, status, started_at) values ('${unit}', ${account}, 'x', 'Started', now())`, "delete from esim.delivered_esims where false; update esim.fulfilments set reason = 'x'",
    ]) await expect(database.db.run(sql), sql).rejects.toThrow();
    await paid([two]);
    for (const status of ["Delivered", "Failed"]) await expect(database.db.run(`update esim.fulfilments set status = '${status}', ended_at = now(), next_attempt_at = null where ended_at is null`), status).rejects.toThrow("does not agree");
  });

  describe("for staff", () => {
    const origin = "https://admin.example.test";
    const area = "/staff/esims/deliveries";
    const staff = async (method: "GET" | "POST", path: string, form: Record<string, string> = {}, role = "esim-publisher") => {
      const app = createAdminApp({ ...services(), authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: [role], needsTwoStep: false }) }, {} as StaffSignIn);
      const answer = await app.request(origin + path, method === "GET" ? {} : { method, body: new URLSearchParams(form), headers: { origin } });
      return { status: answer.status, text: await answer.text() };
    };
    it("shows deliveries, and lets publishers decide about those that are held", async () => {
      supplier.next = ["lost_before"];
      const { reference, units } = await paid([one, two]);
      await run();
      await after(150);
      // Which of them went first is not fixed.
      const held = (await database.db.one<{ id: string }>("select id from esim.fulfilments where status = 'Held'"))!.id;
      const list = await staff("GET", `${area}?order=${reference.toLowerCase()}&show=held`);
      expect(list.text).toContain(held);
      expect(list.text).not.toContain(units.find((id) => id !== held)!);
      const path = `${area}/${held}`;
      const page = await staff("GET", path);
      expect(page.text).toContain("It was ordered");
      expect(page.text).not.toContain("Do not deliver it");
      const form = randomUUID();
      for (const wrong of [{ action: "" }, { reason: "" }, { action: "Link", reference: "a b" }]) expect((await staff("POST", path, { form, action: "NotOrdered", reason: "Not in the portal", reference: "", ...wrong })).status).toBe(400);
      expect((await staff("POST", path, { form, action: "Link", reason: "x", reference: "go-77" }))).toMatchObject({ status: 409, text: expect.stringContaining("no order with that reference") });
      for (const _ of [1, 2]) expect((await staff("POST", path, { form, action: "NotOrdered", reason: "Not in the portal", reference: "" })).status).toBe(303);
      await run();
      const done = await staff("GET", path);
      for (const text of ["Delivered", "Not in the portal", "staff-1", "go-2"]) expect(done.text).toContain(text);
      expect(done.text).toMatch(/AUD 1[02]\.00/);
      for (const { text } of [done, await staff("GET", area)]) expect(text).not.toMatch(/MATCH|smdp|8900000000/);
      expect((await staff("POST", path, { form, action: "Retry", reason: "x" }, "esim-viewer")).status).toBe(403);
      expect((await staff("GET", path, {}, "esim-viewer")).text).not.toContain("<h2>Decide");
      expect((await staff("GET", area, {}, "support-agent")).status).toBe(403);
      for (const missing of [randomUUID(), "x"]) expect((await staff("GET", `${area}/${missing}`)).status).toBe(404);
      expect((await staff("POST", `${area}/${randomUUID()}`, { form, action: "Retry", reason: "x" })).status).toBe(404);
    });
  });
});
