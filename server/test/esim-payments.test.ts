import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expireOrders } from "../src/esim/orders.ts";
import { isPayable, stripeAmount } from "../src/esim/payable.ts";
import { createStripe } from "../src/esim/stripe.ts";
import { digitsOf } from "../src/lib/currencies.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";
import { FakeStripe } from "./stripe-account.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

describe("paying for eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let stripe = new FakeStripe();
  beforeEach(async () => {
    now = start;
    [supplier, stripe] = [new FakeEsimGo(), new FakeStripe()];
    await database.db.run("truncate esim.orders, esim.quotes, consumer.customers, fx.rates cascade");
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    for (const subject of ["ann", "bo"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
    }
  });
  const settings = (change: object = {}) => ({ now: () => now, esims: supplier.settings, esimPayments: stripe.settings, ...change });
  const services = (change: object = {}) => ({ ...testServices(database.db), ...settings(change) });
  const client = (subject = "ann", change: object = {}) => testClient(database.db, settings(change)).as(subject);
  const order = async ({ amount = 2550, currency = "AUD", name, points, toPay, language, cruise }: { amount?: number; currency?: string; name?: string; points?: number; toPay?: number; language?: string; cruise?: object } = {}) => {
    const sold = await sell(database.db, start, ["FR"], { prices: { [currency]: amount }, ...(name ? { name } : {}) });
    const quote = await client().send("POST", "/esims/quotes", { currency, devices: [{ count: 2, plans: [{ planId: sold.productId, versionId: sold.versionId }] }], cruise }, { "idempotency-key": randomUUID() });
    const placed = await client().send("POST", "/esims/orders", { quoteId: quote.body.id, total: quote.body.total, points, toPay, devicesAreReady: true }, language ? { "accept-language": language } : {});
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    return placed.body as { id: string; reference: string };
  };
  const pay = (id: string, subject = "ann", change: object = {}, body: object = { returnTo: "app" }) => client(subject, change).send("POST", `/esims/orders/${id}/payment`, body);
  const look = async (id: string) => { const { body } = await client().send("GET", `/esims/orders/${id}`); return [body.status, body.isPaymentProcessing]; };
  const visit = async (address: string) => {
    const { status, body, headers } = await testClient(database.db, settings()).send("GET", new URL(address).pathname + new URL(address).search);
    return { status, headers, text: body as string };
  };
  const complete = (address: string, change: object = {}) => testClient(database.db, settings(change)).send("POST", `${new URL(address).pathname}/complete`);
  const payments = () => database.db.query("select status, provider_id, provider_amount from esim.payments order by created_at, id");
  const events = async () => (await database.db.query<{ reason: string }>("select reason from esim.order_events order by id")).map(({ reason }) => reason);

  it("charges what the order says, and only once the server has seen it paid", async () => {
    const placed = await order({ name: "Europe <5 GB>" });
    const opened = await pay(placed.id);
    expect(opened).toMatchObject({ status: 200, body: { paymentUrl: expect.stringMatching(/^http:\/\/localhost\/pay\/esims\/[0-9a-f]{64}$/), expiresAt: later(30).toISOString() } });
    expectSchema(described("POST", "/esims/orders/{id}/payment").responses["200"]!.content!["application/json"]!.schema, [opened.body], "page");
    const { headers, form } = stripe.calls[0]!;
    expect(form).toEqual({ amount: "5100", currency: "aud", "automatic_payment_methods[enabled]": "true", description: placed.reference, "metadata[payment]": stripe.only.metadata["payment"], "metadata[order]": placed.id });
    expect(headers).toMatchObject({ authorization: "Bearer rk_test_x", "stripe-version": expect.stringMatching(/\.endive$/), "content-type": "application/x-www-form-urlencoded" });
    const page = await visit(opened.body.paymentUrl);
    expect(page.status).toBe(200);
    for (const text of ["AUD 51.00", "2 × Europe &lt;5 GB&gt;", "Sold by", "Ready To Go Travel", "pk_test_x", stripe.only.client_secret, "js.stripe.com/endive/stripe.js", "esim-pay.js"]) expect(page.text).toContain(text);
    expect(page.text).not.toMatch(/rk_test|liteapi|RTGE-/i);
    expect(page.headers.get("content-security-policy")).not.toContain("liteapi");
    // Coming back says nothing by itself.
    expect((await visit(`${opened.body.paymentUrl}/return?redirect_status=succeeded`)).status).toBe(200);
    expect(await complete(opened.body.paymentUrl)).toMatchObject({ status: 200, body: { status: "open", location: expect.stringMatching(/\?unpaid=1$/) } });
    expect((await visit(`${opened.body.paymentUrl}?unpaid=1`)).text).toContain("That payment was not completed");
    expect(await look(placed.id)).toEqual(["AwaitingPayment", false]);
    stripe.pay();
    expect((await complete(opened.body.paymentUrl)).body).toEqual({ status: "paid", location: `https://app.example.test/esims/orders/${placed.id}` });
    expect(await look(placed.id)).toEqual(["Paid", false]);
    expect((await visit(opened.body.paymentUrl)).text).toContain("Your order is paid");
    expect([await events(), await payments()]).toEqual([["placed", "paid"], [{ status: "Succeeded", provider_id: stripe.only.id, provider_amount: 5100 }]]);
    expect(await pay(placed.id)).toMatchObject({ status: 409, body: { code: "order_not_payable" } });
  });

  it("says on the page that plans for a cruise only work in port", async () => {
    const words = "In port only — no service at sea";
    const [cruise, trip] = [await order({ cruise: { calls: [{ port: "marseille" }] } }), await order()];
    expect((await visit((await pay(cruise.id)).body.paymentUrl)).text).toContain(words);
    expect((await visit((await pay(trip.id)).body.paymentUrl)).text).not.toContain(words);
  });

  it("opens one payment, however often it is asked for", async () => {
    const placed = await order();
    const answers = await Promise.all([1, 2, 3].map(() => pay(placed.id)));
    const addresses = new Set(answers.filter(({ status }) => status === 200).map(({ body }) => body.paymentUrl));
    expect([addresses.size, stripe.intents.size, (await payments()).length]).toEqual([1, 1, 1]);
    // A declined card leaves the same one open.
    stripe.pay("requires_payment_method");
    await complete([...addresses][0]!);
    expect((await pay(placed.id)).body.paymentUrl).toBe([...addresses][0]);
    expect(stripe.intents.size).toBe(1);
  });

  it("survives a payment that Stripe did not answer, or failed to make", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const placed = await order();
    stripe.failing = [{ path: /^\/payment_intents$/, status: null }];
    expect(await pay(placed.id)).toMatchObject({ status: 409, body: { code: "payment_unavailable" } });
    expect((await pay(placed.id)).status).toBe(200);
    // The same key found the one that was made.
    expect(stripe.intents.size).toBe(1);
    const other = await order();
    for (const status of [500, 400, 401]) {
      stripe.failing = [{ path: /^\/payment_intents$/, status }];
      expect((await pay(other.id)).body.code).toBe("payment_unavailable");
    }
    expect((await pay(other.id)).status).toBe(200);
    expect((await payments()).map((payment) => (payment as { status: string }).status).sort()).toEqual(["Cancelled", "Cancelled", "Cancelled", "Open", "Open"]);
    // While Stripe still works on a double tap, nothing is given up.
    const third = await order();
    stripe.failing = [{ path: /^\/payment_intents$/, status: 409 }];
    expect((await pay(third.id)).body.code).toBe("payment_unavailable");
    expect((await pay(third.id)).status).toBe(200);
  });

  it("waits for banks that take longer, and holds the order and its points meanwhile", async () => {
    await database.db.run(emptyTables);
    await setUpProgramme(database.db);
    const ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);
    await givePoints(database.db, ann, 1000);
    const points = async () => (await database.db.one<{ available: number }>("select sum(available) as available from rewards.entries"))!.available;
    const placed = await order({ points: 1000, toPay: 41 });
    const { body: { paymentUrl } } = await pay(placed.id);
    expect(stripe.only.amount).toBe(4100);
    expect((await visit(paymentUrl)).text).toMatch(/Points used[\s\S]*−AUD 10\.00[\s\S]*AUD 41\.00/);
    stripe.pay("processing");
    expect((await complete(paymentUrl)).body.status).toBe("processing");
    expect(await look(placed.id)).toEqual(["AwaitingPayment", true]);
    expect((await visit(paymentUrl)).text).toContain("Please do not pay again");
    expect((await pay(placed.id)).body.paymentUrl).toBe(paymentUrl);
    expect(stripe.intents.size).toBe(1);
    expect(await client().send("POST", `/esims/orders/${placed.id}/cancellation`)).toMatchObject({ status: 409, body: { code: "payment_in_progress" } });
    now = later(60);
    await expireOrders(services());
    expect([await look(placed.id), await points()]).toEqual([["AwaitingPayment", true], 0]);
    stripe.pay("requires_payment_method");
    await expireOrders(services());
    expect([await look(placed.id), await points(), stripe.only.status]).toEqual([["Expired", false], 1000, "canceled"]);
    const page = await visit(paymentUrl);
    expect([page.status, page.text.includes("Nothing was charged")]).toEqual([410, true]);
    expect((await complete(paymentUrl)).body).toEqual({ status: "ended", location: new URL(paymentUrl).pathname });
  });

  it("lets a payment win over the end of its order, when the browser was closed", async () => {
    const placed = await order();
    await pay(placed.id);
    stripe.pay();
    now = later(31);
    await expireOrders(services());
    expect(await look(placed.id)).toEqual(["Paid", false]);
    const other = await order();
    await pay(other.id);
    stripe.pay();
    expect(await client().send("POST", `/esims/orders/${other.id}/cancellation`)).toMatchObject({ status: 409, body: { code: "order_not_cancellable" } });
    expect(await look(other.id)).toEqual(["Paid", false]);
  });

  it("ends the payment with the order, and never ends an order that could still be paid", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const placed = await order();
    await pay(placed.id);
    for (const change of [{ esimPayments: { ...stripe.settings, stripe: null } }, {}]) {
      stripe.failing = [{ path: /cancel/, status: 500 }, { path: /pi_/, status: null }];
      expect((await client("ann", change).send("POST", `/esims/orders/${placed.id}/cancellation`)).body.code).toBe("payment_in_progress");
    }
    stripe.failing = [];
    expect((await client().send("POST", `/esims/orders/${placed.id}/cancellation`)).body.status).toBe("Cancelled");
    expect(stripe.only.status).toBe("canceled");
    expect((await pay(placed.id)).body.code).toBe("order_not_payable");
    // One that is ended while Stripe is still making it.
    const other = await order();
    stripe.before = async (path) => { if (path === "/payment_intents") await client().send("POST", `/esims/orders/${other.id}/cancellation`); };
    expect((await pay(other.id)).body.code).toBe("order_not_payable");
    expect([await look(other.id), stripe.only.status]).toEqual([["Cancelled", false], "canceled"]);
  });

  it("keeps the supplier's money for an order while its payment can still go through", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const held = async (id: string) => (await database.db.one("select 1 from esim.fund_holds where order_id = $1 and outcome is null", [id])) !== undefined;
    /** Later, when what was known about the supplier has to be asked again. */
    const balance = (amount: number) => { now = new Date(now.getTime() + 6 * 60_000); supplier.organisationNow.balance = amount; };
    // Stripe has the money, or is waiting for the bank, and we have not heard yet.
    for (const [status, expected] of [["succeeded", ["Paid", false]], ["processing", ["AwaitingPayment", true]]] as const) {
      balance(100);
      const placed = await order();
      const { body: { paymentUrl } } = await pay(placed.id);
      stripe.pay(status);
      balance(0);
      expect((await pay(placed.id)).body.paymentUrl, status).toBe(paymentUrl);
      expect([await look(placed.id), await held(placed.id)], status).toEqual([expected, true]);
    }
    // Nobody knows what became of it.
    balance(100);
    const placed = await order();
    await pay(placed.id);
    balance(0);
    stripe.failing = [{ path: /cancel/, status: 500 }, { path: /pi_/, status: null }];
    expect((await pay(placed.id)).body.code).toBe("supply_unavailable");
    expect([await held(placed.id), stripe.only.status]).toEqual([true, "requires_payment_method"]);
    // It cannot be paid any more before its money is let go.
    stripe.failing = [];
    expect((await pay(placed.id)).body.code).toBe("supply_unavailable");
    expect([await held(placed.id), stripe.only.status, await look(placed.id)]).toEqual([false, "canceled", ["AwaitingPayment", false]]);
    balance(100);
    expect((await pay(placed.id)).status).toBe(200);
    expect([await held(placed.id), stripe.only.status]).toEqual([true, "requires_payment_method"]);
  });

  it("gets to every late order, however many still wait for their bank", async () => {
    const [stuck, other] = [await order(), await order()];
    await pay(stuck.id);
    stripe.pay("processing");
    now = later(31);
    await expireOrders(services(), 1);
    now = later(32);
    await expireOrders(services(), 1);
    expect([await look(stuck.id), await look(other.id)]).toEqual([["AwaitingPayment", true], ["Expired", false]]);
    // The one that waits has its turn again.
    stripe.pay("succeeded");
    now = later(33);
    await expireOrders(services(), 1);
    expect(await look(stuck.id)).toEqual(["Paid", false]);
  });

  it("believes no payment that is not for this order", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const placed = await order();
    const { body: { paymentUrl } } = await pay(placed.id);
    stripe.pay();
    const right = { ...stripe.only, metadata: { ...stripe.only.metadata } };
    for (const wrong of [{ amount: 1, amount_received: 1 }, { amount_received: 5099 }, { currency: "usd" }, { livemode: true }, { metadata: { payment: randomUUID() } }, { metadata: {} }, { status: "odd" }]) {
      Object.assign(stripe.only, right, wrong);
      expect((await complete(paymentUrl)).status, JSON.stringify(wrong)).toBe(503);
      expect((await visit(paymentUrl)).status).toBe(503);
    }
    expect(await look(placed.id)).toEqual(["AwaitingPayment", false]);
    expect(errors.mock.calls.join()).not.toMatch(/secret|rk_test/);
    Object.assign(stripe.only, right);
    expect((await complete(paymentUrl)).body.status).toBe("paid");
  });

  it("opens only for its own customer, while the eSIMs can be had and paid for", async () => {
    const placed = await order();
    expect(await pay(placed.id, "bo")).toMatchObject({ status: 404, body: { code: "order_not_found" } });
    expect(await pay(placed.id, "ann", {}, { returnTo: "https://evil.example" })).toMatchObject({ status: 400, body: { code: "return_target_invalid" } });
    expect((await pay(placed.id, "ann", {}, { returnTo: "app", amount: 1 })).status).toBe(400);
    expect((await pay(placed.id, "ann", { esimPayments: { ...stripe.settings, stripe: null } })).body.code).toBe("payment_unavailable");
    now = later(6);
    supplier.organisationNow.balance = 0;
    expect((await pay(placed.id)).body.code).toBe("supply_unavailable");
    supplier.organisationNow.balance = 100;
    now = later(30);
    expect((await pay(placed.id)).body.code).toBe("order_not_payable");
    expect(stripe.calls).toEqual([]);
    expect((await visit("http://localhost/pay/esims/0000")).status).toBe(404);
    expect((await complete("http://localhost/pay/esims/0000")).status).toBe(404);
  });

  it("speaks the language of the order", async () => {
    const placed = await order({ language: "pt-BR" });
    const page = await visit((await pay(placed.id)).body.paymentUrl);
    expect(page.text).toMatch(/<html lang="pt-BR"[\s\S]*data-locale="pt-BR"[\s\S]*Seus eSIMs[\s\S]*Vendido por/);
    const arabic = await visit((await pay((await order({ language: "ar" })).id)).body.paymentUrl);
    expect(arabic.text).toMatch(/dir="rtl"[\s\S]*data-locale="ar"/);
  });

  it("counts as Stripe does", async () => {
    expect([["AUD", 1999], ["JPY", 1500], ["KRW", 5000], ["HUF", 3990], ["IDR", 50000], ["COP", 20000], ["EUR", 1]].map(([currency, amount]) => stripeAmount(currency as string, amount as number)))
      .toEqual([1999, 1500, 5000, 399_000, 5_000_000, 2_000_000, 1]);
    for (const currency of ["HUF", "IDR", "COP", "JPY"]) expect([isPayable(currency), digitsOf(currency)]).toEqual([true, 0]);
    await database.db.run("insert into fx.rates (currency, per_eur, source, as_of, created_at) values ('AUD', 1.6, 'ECB', '2027-01-31', $1), ('HUF', 400, 'ECB', '2027-01-31', $1)", [start]);
    await pay((await order({ amount: 3990, currency: "HUF" })).id);
    expect(stripe.only).toMatchObject({ currency: "huf", amount: 798_000 });
  });

  it("uses no keys of the other mode", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const make = (secretKey: string | undefined, publishableKey: string | undefined, mode: "test" | "live" = "test") => createStripe(async () => new Response(), { secretKey, publishableKey, mode });
    expect([make(undefined, "pk_test_x"), make("sk_test_x", undefined), make("sk_live_x", "pk_test_x"), make("sk_test_x", "pk_live_x"), make("pk_test_x", "pk_test_x"), make("sk_test_x", "pk_test_x", "live")]).toEqual(Array(6).fill(null));
    expect([make("sk_test_x", "pk_test_x")?.isLive, make("rk_live_x", "pk_live_x", "live")?.isLive]).toEqual([false, true]);
  });

  it("is kept right by the database", async () => {
    const placed = await order();
    const event = (status: string, reason: string) => database.db.transaction(async (tx) => {
      await tx.run("update esim.orders set status = $2 where id = $1", [placed.id, status]);
      await tx.run("insert into esim.order_events (order_id, status, reason, created_by, created_at) values ($1, $2, $3, 'x', $4)", [placed.id, status, reason, now]);
    });
    await expect(event("Paid", "paid")).rejects.toThrow("does not agree with its payment");
    await pay(placed.id);
    await expect(event("Cancelled", "customer_cancelled")).rejects.toThrow("does not agree with its payment");
    await expect(event("Paid", "paid")).rejects.toThrow("does not agree with its payment");
    await expect(database.db.run("update esim.payments set status = 'Succeeded'")).rejects.toThrow("does not agree with its payment");
    await expect(database.db.run("update esim.payments set amount_minor = 1")).rejects.toThrow("does not change what is paid");
    await expect(database.db.run("update esim.payments set provider_id = 'pi_other'")).rejects.toThrow("does not change what is paid");
    await expect(database.db.run("delete from esim.payments")).rejects.toThrow();
  });
});
