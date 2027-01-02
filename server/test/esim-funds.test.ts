import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { alertSender } from "../src/email/messages.ts";
import { checkBalance, fundsNow, readBalance, recheckSupply, saveFundSettings, validationLastsMs } from "../src/esim/funds.ts";
import { expireOrders } from "../src/esim/orders.ts";
import { alertStaff } from "../src/support/alerts.ts";
import { SupplierError } from "../src/suppliers/http.ts";
import { mailbox } from "./accounts.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { FakeStripe } from "./stripe-account.ts";
import { emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

describe("our balance at eSIM Go", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let account: number;
  let sold: Awaited<ReturnType<typeof sell>>;
  beforeEach(async () => {
    now = start;
    supplier = new FakeEsimGo();
    await database.db.run("truncate esim.orders, esim.quotes, consumer.customers, fx.rates cascade");
    await clearShop(database.db);
    account = await trustSupplier(database.db, start);
    for (const subject of ["ann", "bo"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
    }
    sold = await sell(database.db, start, ["FR"], { prices: { AUD: 3000 } });
    supplier.prices[sold.sku] = 10;
    supplier.organisationNow.balance = 100;
  });
  const services = () => ({ ...testServices(database.db), now: () => now, esims: supplier.settings });
  const client = (subject = "ann", change: object = {}) => testClient(database.db, { now: () => now, esims: supplier.settings, ...change }).as(subject);
  const quote = async (count = 1, subject = "ann") => (await client(subject).send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count, plans: [{ planId: sold.productId, versionId: sold.versionId }] }] }, { "idempotency-key": randomUUID() })).body as { id: string; total: number };
  const order = ({ id, total }: { id: string; total: number }, subject = "ann", change: object = {}, more: object = {}) => client(subject, change).send("POST", "/esims/orders", { quoteId: id, total, devicesAreReady: true, ...more });
  const left = async () => (await fundsNow(database.db, account)).left;
  const settings = (change: object) => saveFundSettings(database.db, account, randomUUID(), { isStopped: false, lowBalance: null, countsTestCredit: false, reason: "x", ...change }, "staff-1", now);
  const problems = async () => (await database.db.query<{ purpose: string; problem: string | null; cost: number | null }>("select purpose, problem, cost from esim.validations order by id")).map(({ purpose, problem, cost }) => [purpose, problem, cost]);
  const count = async (table: string) => (await database.db.one<{ count: number }>(`select count(*) as count from ${table}`))!.count;
  const failing = (kind: "Rejected" | "Unauthorised" | "Unavailable" | "Conflict") => () => { throw new SupplierError("eSIM Go", "validate", kind, 400); };

  it("is held for an order until that is over", async () => {
    const placed = await order(await quote(3));
    expect(placed.status).toBe(201);
    expect(supplier.asked).toEqual([[{ sku: sold.sku, quantity: 3 }]]);
    expect(await fundsNow(database.db, account)).toMatchObject({ held: 30, left: 70, failure: null, reading: { balance: 100, currency: "AUD" } });
    await client().send("POST", `/esims/orders/${placed.body.id}/cancellation`);
    expect(await left()).toBe(100);
    await order(await quote());
    expect(await left()).toBe(90);
    now = later(31);
    await expireOrders(services());
    expect(await left()).toBe(100);
    expect(await database.db.query("select outcome from esim.fund_holds")).toEqual([{ outcome: "Released" }, { outcome: "Released" }]);
    expect(JSON.stringify(placed.body)).not.toMatch(/balance|cost|(?<!re)fund/i);
  });

  it("can be spent to the last cent", async () => {
    supplier.prices[sold.sku] = 4.4;
    supplier.organisationNow.balance = 13.2;
    // 3 × 4.4 is 13.200000000000001 in floating point.
    const placed = await order(await quote(3));
    expect([placed.status, await left()]).toEqual([201, 0]);
    now = later(validationLastsMs / 60_000);
    expect(await recheckSupply(services(), placed.body.id, "Payment")).toBeNull();
    expect(await left()).toBe(0);
  });

  it("is what was asked for last, even if an earlier answer is saved after it", async () => {
    const [first, second] = [await quote(), await quote()];
    let answer: () => void = () => {};
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    supplier.change = async (reply) => { await waiting; return reply; };
    const slow = order(first);
    await expect.poll(() => supplier.asked.length).toBe(1);
    now = later(1);
    supplier.change = (reply) => reply;
    supplier.organisationNow = { ...supplier.organisationNow, balance: 15 };
    expect((await order(second)).status).toBe(201);
    answer();
    // It was told 100 before, but 15 is what there is now, and the other order holds 10 of that.
    expect((await slow).body.code).toBe("supply_unavailable");
    expect(await fundsNow(database.db, account)).toMatchObject({ reading: { balance: 15 }, left: 5 });
  });

  it("is never promised twice, when two orders want the last of it", async () => {
    supplier.organisationNow.balance = 15;
    const quotes = [await quote(1, "ann"), await quote(1, "bo")];
    const answers = await Promise.all([order(quotes[0]!, "ann"), order(quotes[1]!, "bo")]);
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(answers.find(({ status }) => status === 409)!.body.code).toBe("supply_unavailable");
    expect([await count("esim.orders"), await count("esim.order_events"), await left()]).toEqual([1, 1, 5]);
    const loser = answers[0]!.status === 409 ? 0 : 1;
    await client(["ann", "bo"][1 - loser]).send("POST", `/esims/orders/${answers[1 - loser]!.body.id}/cancellation`);
    expect((await order(quotes[loser]!, ["ann", "bo"][loser])).status).toBe(201);
  });

  it("is enough before points pay for everything, or no points are used", async () => {
    await database.db.run(emptyTables);
    await setUpProgramme(database.db);
    const ann = (await database.db.one<{ id: string }>("select id from consumer.customers where subject = 'ann'"))!.id;
    await joinProgramme(database.db, ann);
    await givePoints(database.db, ann, 3000);
    const made = await quote();
    const pay = () => order(made, "ann", {}, { points: 3000, toPay: 0 });
    const points = () => database.db.one("select sum(available) as available, sum(reserved) as reserved from rewards.entries");
    supplier.organisationNow.balance = 9;
    expect(await pay()).toMatchObject({ status: 409, body: { code: "supply_unavailable" } });
    expect([await points(), await count("esim.orders")]).toEqual([{ available: 3000, reserved: 0 }, 0]);
    supplier.organisationNow.balance = 10;
    expect(await pay()).toMatchObject({ status: 201, body: { status: "Paid", toPay: 0 } });
    expect([await points(), await left()]).toEqual([{ available: 0, reserved: 3000 }, 0]);
  });

  it("stops what cannot be delivered at a margin that we allow, and never raises the price", async () => {
    const made = await quote(2);
    const attempt = async (change: FakeEsimGo["change"] | null, price = 10) => {
      supplier.change = change ?? ((answer) => answer);
      supplier.prices[sold.sku] = price;
      const { status, body } = await order(made);
      return status === 409 ? body.code : status;
    };
    expect(await attempt((answer) => ({ ...answer, isValid: false }))).toBe("plan_unavailable");
    expect(await attempt(failing("Rejected"))).toBe("plan_unavailable");
    for (const kind of ["Unauthorised", "Unavailable", "Conflict"] as const) expect(await attempt(failing(kind)), kind).toBe("supply_unavailable");
    for (const wrong of [{ isValid: null }, { currency: "USD" }, { total: 5 }, { total: null }, { lines: [] }, { lines: [{ sku: "other", quantity: 2, price: 10 }] }, { lines: [{ sku: sold.sku, quantity: 1, price: 20 }] }, { lines: [{ sku: sold.sku, quantity: 2, price: null }] }]) {
      expect(await attempt((answer) => ({ ...answer, ...wrong })), JSON.stringify(wrong)).toBe("supply_unavailable");
    }
    expect(await attempt(null, 30)).toBe("plan_unavailable");
    // Ten times what staff last knew is a mistake in the unit. Nobody is shown it as a cost.
    expect(await attempt(null, 300)).toBe("plan_unavailable");
    expect(await attempt(null, 29.5)).toBe(201);
    expect((await problems()).map(([, problem]) => problem)).toEqual(["not_orderable", "not_orderable", "supplier_unauthorised", "supplier_unavailable", "supplier_conflict", ...Array(8).fill("answer_unexpected"), "cost_too_high", "cost_strange", null]);
    expect(await database.db.query("select amount, source from esim.wholesale_prices order by id")).toEqual([{ amount: 30, source: "SupplierApi" }, { amount: 29.5, source: "SupplierApi" }]);
    expect((await client().send("GET", "/esims/orders")).body.orders[0].total).toBe(60);
  });

  it("needs a supplier that staff have checked", async () => {
    const made = await quote();
    const code = async (change: object = {}) => { const { status, body } = await order(made, "ann", change); return status === 409 ? body.code : status; };
    expect(await code({ esims: { ...supplier.settings, client: null } })).toBe("supply_unavailable");
    supplier.organisationNow = { ...supplier.organisationNow, name: "Someone else" };
    expect(await code()).toBe("supply_unavailable");
    supplier.organisationNow = { ...supplier.organisationNow, name: "RTGT", balance: null };
    expect(await code()).toBe("supply_unavailable");
    supplier.organisationNow.balance = 100;
    await settings({ isStopped: true });
    const asked = supplier.asked.length;
    expect(await code()).toBe("supply_unavailable");
    expect(supplier.asked).toHaveLength(asked);
    await settings({});
    // Test credit is no money, unless staff say so.
    supplier.organisationNow.testCredit = 95;
    expect(await code()).toBe("supply_unavailable");
    await settings({ countsTestCredit: true });
    expect(await code()).toBe(201);
    expect((await problems()).map(([, problem]) => problem)).toEqual(["organisation_changed", "balance_missing", "stopped", null, null]);
  });

  it("is asked for no longer when the order would be refused anyway", async () => {
    const quotes = [];
    for (let index = 0; index < 6; index += 1) quotes.push(await quote());
    for (const made of quotes.slice(0, 5)) expect((await order(made)).status).toBe(201);
    expect(await order(quotes[5]!)).toMatchObject({ status: 409, body: { code: "too_many_open_orders" } });
    const asked = supplier.asked.length;
    expect((await order(quotes[0]!)).status).toBe(200);
    now = later(15);
    expect(await order(quotes[5]!)).toMatchObject({ status: 409, body: { code: "quote_expired" } });
    expect(supplier.asked).toHaveLength(asked);
  });

  it("is asked about again before money is taken, once the answer is old", async () => {
    const { body: placed } = await order(await quote());
    const recheck = () => recheckSupply(services(), placed.id, "Payment");
    now = new Date(start.getTime() + validationLastsMs - 1);
    expect([await recheck(), supplier.asked.length]).toEqual([null, 1]);
    now = new Date(start.getTime() + validationLastsMs);
    supplier.prices[sold.sku] = 12;
    expect([await recheck(), supplier.asked.length, await left()]).toEqual([null, 2, 88]);
    now = later(20);
    supplier.change = failing("Unavailable");
    expect([await recheck(), (await fundsNow(database.db, account)).held]).toEqual(["supplier_unavailable", 0]);
    supplier.change = (answer) => answer;
    expect([await recheck(), (await fundsNow(database.db, account)).held]).toEqual([null, 12]);
    await settings({ isStopped: true });
    expect(await recheck()).toBe("stopped");
    await settings({});
    now = later(31);
    await expireOrders(services());
    expect([await recheck(), (await fundsNow(database.db, account)).held]).toEqual([null, 0]);
  });

  it("is asked about again before the supplier is, and a new cost after the payment changes nothing for the customer", async () => {
    const { body: placed } = await order(await quote());
    const stripe = new FakeStripe();
    const { body: { paymentUrl } } = await client("ann", { esimPayments: stripe.settings }).send("POST", `/esims/orders/${placed.id}/payment`, { returnTo: "app" });
    stripe.pay();
    await client("ann", { esimPayments: stripe.settings }).send("POST", `${new URL(paymentUrl).pathname}/complete`);
    const recheck = () => recheckSupply(services(), placed.id, "Procurement");
    const held = async () => (await fundsNow(database.db, account)).held;
    expect([await recheck(), supplier.asked.length]).toEqual([null, 2]);
    supplier.prices[sold.sku] = 20;
    expect([await recheck(), await held()]).toEqual([null, 20]);
    // Paid orders keep what they hold, because we still owe them.
    supplier.prices[sold.sku] = 31;
    expect([await recheck(), await held()]).toEqual(["cost_too_high", 20]);
    supplier.prices[sold.sku] = 25;
    supplier.organisationNow.balance = 24;
    expect([await recheck(), await held()]).toEqual(["funds_short", 20]);
    supplier.organisationNow.balance = 25;
    expect([await recheck(), await held()]).toEqual([null, 25]);
    expect((await client().send("GET", `/esims/orders/${placed.id}`)).body).toEqual({ ...placed, status: "Paid", units: placed.units.map((unit: object) => ({ ...unit, delivery: "Preparing" })) });
  });

  it("counts what was spent since it was read", async () => {
    const { body: placed } = await order(await quote());
    now = later(1);
    await database.db.run("update esim.fund_holds set outcome = 'Spent', ended_at = $2 where order_id = $1", [placed.id, now]);
    await database.db.run(
      "insert into esim.supplier_orders (unit_id, account_id, sku, status, reference, currency, cost, started_at, spent_at, ended_at) values ($1, $2, 'x', 'Ordered', 'go-1', 'AUD', 10, $3, $3, $3)", [placed.units[0].id, account, now]);
    expect(await left()).toBe(90);
    now = later(2);
    supplier.organisationNow.balance = 90;
    await readBalance(services(), true);
    expect(await left()).toBe(90);
  });

  it("is compared with the portal, because nobody says in which unit it is", async () => {
    const check = async (answered: number | null, expected: number, currency = "AUD") => {
      supplier.organisationNow.balance = answered;
      const made = await checkBalance(services(), "staff-1", { currency, expected });
      return made === "not_connected" ? made : made.unit;
    };
    expect(await check(105, 105.37)).toBe("Major");
    expect(await check(105.37, 105.37)).toBe("Major");
    expect(await check(10537, 105.37)).toBe("Minor");
    expect(await check(500, 105.37)).toBeNull();
    expect(await check(null, 105.37)).toBeNull();
    expect(await check(105, 105, "USD")).toBeNull();
    expect(await check(0, 0.01)).toBeNull();
    supplier.organisationNow.currency = "JPY";
    expect(await check(500, 500, "JPY")).toBe("Major");
    supplier.organisationNow.currency = "AUD";
    expect(await check(10000, 100)).toBe("Minor");
    supplier.organisationNow.testCredit = 500;
    await readBalance(services(), true);
    expect(await fundsNow(database.db, account)).toMatchObject({ left: 95, reading: { balance: 100, testCredit: 5 } });
  });

  it("is read now and then, and staff hear once that it is low", async () => {
    const mail = mailbox();
    const run = async () => { await readBalance(services()); await alertStaff({ db: database.db, now: () => now, sendAlert: alertSender(mail.sendEmail, "https://admin.example.test") }); };
    await settings({ lowBalance: 50 });
    await run();
    await run();
    expect([await count("esim.balance_readings"), mail.emails.length]).toEqual([1, 0]);
    supplier.organisationNow.balance = 49;
    now = later(30);
    await run();
    now = later(60);
    await run();
    expect(mail.emails).toMatchObject([{ subject: "Low eSIM balance", button: { url: "https://admin.example.test/staff/esims/funds" } }]);
    supplier.organisationNow.balance = 80;
    now = later(90);
    await run();
    // Orders hold so much that little is left, though nothing was spent.
    await order(await quote(4));
    await run();
    expect(mail.emails).toHaveLength(2);
    supplier.organisation = async () => { throw new SupplierError("eSIM Go", "organisation", "Unavailable", 503); };
    now = later(120);
    await run();
    expect(await fundsNow(database.db, account)).toMatchObject({ left: 40, failure: { failure: "supplier_unavailable" }, reading: { createdAt: later(90) } });
  });

  it("tells staff when it was too little for an order, once", async () => {
    const mail = mailbox();
    supplier.organisationNow.balance = 5;
    for (let index = 0; index < 3; index += 1) {
      expect((await order(await quote())).status).toBe(409);
      await readBalance(services());
      await alertStaff({ db: database.db, now: () => now, sendAlert: alertSender(mail.sendEmail, "https://admin.example.test") });
    }
    expect(mail.emails).toHaveLength(1);
  });

  describe("on the staff site", () => {
    const origin = "https://admin.example.test";
    const staff = (role = "esim-publisher", change: object = {}) => {
      const app = createAdminApp({ ...services(), ...change, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: [role], needsTwoStep: false }) }, {} as StaffSignIn);
      return { page: async (method: "GET" | "POST", path: string, form: Record<string, string> = {}) => {
        const answer = await app.request(origin + path, method === "GET" ? {} : { method, body: new URLSearchParams(form), headers: { origin } });
        return { status: answer.status, text: await answer.text() };
      } };
    };
    const area = "/staff/esims/funds";
    it("shows what is left, and can be stopped and written down by publishers", async () => {
      await order(await quote());
      const shown = await staff().page("GET", area);
      expect(shown.status).toBe(200);
      for (const text of ["AUD 90.00", "AUD 10.00", "Can be delivered", "Enough"]) expect(shown.text).toContain(text);
      const form = /name="form" value="([^"]+)"/.exec(shown.text)![1]!;
      const payment = { form, currency: "aud", amount: "250", paidOn: "2027-02-01", reference: "TOP-1", reason: "Top up" };
      for (const _ of [1, 2]) expect((await staff().page("POST", `${area}/payments`, payment)).status).toBe(303);
      expect((await staff().page("POST", `${area}/payments`, { ...payment, amount: "-250", reason: "Typed twice" })).status).toBe(303);
      expect(await database.db.query("select amount, paid_on, created_by from esim.replenishments order by id")).toEqual([{ amount: 250, paid_on: "2027-02-01", created_by: "staff-1" }, { amount: -250, paid_on: "2027-02-01", created_by: "staff-1" }]);
      // It is only a record.
      expect(await left()).toBe(90);
      for (const wrong of [{ amount: "0" }, { amount: "x" }, { currency: "ZZ" }, { paidOn: "2027-02-03" }, { paidOn: "x" }, { reference: "" }, { reason: "" }]) {
        expect((await staff().page("POST", `${area}/payments`, { ...payment, ...wrong })).status, JSON.stringify(wrong)).toBe(400);
      }
      expect((await staff().page("POST", `${area}/settings`, { form, buying: "stopped", low: "50", reason: "Problem at the supplier" })).status).toBe(303);
      expect((await staff().page("GET", area)).text).toContain("Buying stopped, Alert below 50.00, Test credit does not count");
      expect((await order(await quote())).body.code).toBe("supply_unavailable");
      expect((await staff().page("POST", `${area}/settings`, { form, buying: "on", low: "-1", reason: "x" })).status).toBe(400);
      expect((await staff().page("POST", `${area}/settings`, { form, buying: "on", low: "", reason: "" })).status).toBe(400);
      expect((await staff().page("POST", `${area}/check`, { currency: "AUD", expected: "100" })).status).toBe(303);
      expect((await staff().page("POST", `${area}/check`, { currency: "AUD", expected: "0" })).status).toBe(400);
      expect((await staff().page("POST", `${area}/reading`, {})).status).toBe(303);
      supplier.organisation = async () => { throw new SupplierError("eSIM Go", "organisation", "Unauthorised", 403); };
      expect(await staff().page("POST", `${area}/check`, { currency: "AUD", expected: "100" })).toMatchObject({ status: 409, text: expect.stringContaining("eSIM Go refused the key.") });
    });
    it("lets others only look", async () => {
      for (const role of ["esim-viewer", "esim-editor"]) {
        const shown = await staff(role).page("GET", area);
        expect([shown.status, shown.text.includes(`action="${area}`)]).toEqual([200, false]);
        for (const path of ["check", "reading", "settings", "payments"]) expect((await staff(role).page("POST", `${area}/${path}`, {})).status).toBe(403);
      }
      expect((await staff("support-agent").page("GET", area)).status).toBe(403);
      expect((await staff("esim-viewer", { esims: { ...supplier.settings, client: null } }).page("GET", area)).text).toContain("eSIM Go is not connected.");
    });
  });
});
