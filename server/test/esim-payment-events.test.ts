import { createHmac, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { expireOrders } from "../src/esim/orders.ts";
import { eventTypes, isSignedByStripe, processPaymentEvents, readPaymentEvents } from "../src/esim/payment-events.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { FakeStripe } from "./stripe-account.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
const secret = "whsec_now";

describe("what Stripe tells us about eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let stripe = new FakeStripe();
  beforeEach(async () => {
    vi.restoreAllMocks();
    now = start;
    [supplier, stripe] = [new FakeEsimGo(), new FakeStripe()];
    await database.db.run("truncate esim.orders, esim.quotes, esim.payment_events, esim.payment_event_reads, booking.operational_cases, consumer.customers, fx.rates cascade");
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
  });
  const settings = (change: object = {}) => ({
    now: () => now, esims: supplier.settings, esimPayments: stripe.settings, webhooks: { isLive: false, liteApiSecrets: [], liteApiSigningSecrets: [], duffelSecret: null, stripeSecrets: [secret, "whsec_before"], esimGoKeys: [] }, ...change,
  });
  const services = (change: object = {}) => ({ ...testServices(database.db), ...settings(change) });
  const client = () => testClient(database.db, settings()).as("ann");
  /** An order of two eSIMs with its payment page open. */
  const opened = async () => {
    const sold = await sell(database.db, now, ["FR"], { prices: { AUD: 2000 } });
    const quote = await client().send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count: 2, plans: [{ planId: sold.productId, versionId: sold.versionId }] }] }, { "idempotency-key": randomUUID() });
    const placed = await client().send("POST", "/esims/orders", { quoteId: quote.body.id, total: 40, devicesAreReady: true });
    expect((await client().send("POST", `/esims/orders/${placed.body.id}/payment`, { returnTo: "app" })).status).toBe(200);
    return { id: placed.body.id as string, reference: placed.body.reference as string, intent: stripe.only };
  };
  let number = 0;
  const event = (intent: { id: string }, type: string = "payment_intent.succeeded", change: object = {}) => ({
    id: `evt_${++number}`, object: "event", type, livemode: false, created: now.getTime() / 1000,
    data: { object: type.startsWith("payment_intent") ? { object: "payment_intent", id: intent.id, receipt_email: "ann@example.com" } : { object: type.split(".").at(-2), id: "x_1", payment_intent: intent.id } }, ...change,
  });
  const sign = (body: string, key = secret, time = Math.floor(now.getTime() / 1000)) => `t=${time},v1=${createHmac("sha256", key).update(`${time}.${body}`).digest("hex")},v0=zzz`;
  const send = (told: object, { signature, change = {} }: { signature?: string; change?: object } = {}) => {
    const body = JSON.stringify(told);
    return testClient(database.db, settings(change)).send("POST", "/webhooks/stripe-esims", body, { "stripe-signature": signature ?? sign(body) });
  };
  const work = () => processPaymentEvents(services());
  const statusOf = async (id: string) => (await database.db.one<{ status: string }>("select status from esim.orders where id = $1", [id]))!.status;
  const events = () => database.db.query<{ id: string; status: string; error_code: string | null; attempts: number; source: string }>("select id, status, error_code, attempts, source from esim.payment_events order by received_at, id");
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases order by created_at, reason")).map(({ reason }) => reason);
  const queued = async () => (await database.db.one<{ count: number }>("select count(*)::int as count from esim.fulfilments"))!.count;

  it("believes only what Stripe signed, just now and for this mode", async () => {
    const { intent } = await opened();
    const told = event(intent);
    const body = JSON.stringify(told);
    for (const signature of ["", "t=1", sign(body, "whsec_other"), sign(`${body} `), sign(body, secret, now.getTime() / 1000 - 301), sign(body, secret, now.getTime() / 1000 + 301), sign(body).replace("v1=", "v0="), `t=x,${sign(body)}`]) {
      expect((await send(told, { signature })).status, signature).toBe(401);
    }
    expect((await send({ ...told, livemode: true })).body.code).toBe("webhook_environment_mismatch");
    expect((await send({ id: "x" })).body.code).toBe("webhook_envelope_invalid");
    for (const change of [{ webhooks: { isLive: false, liteApiSecrets: [], liteApiSigningSecrets: [], duffelSecret: null, stripeSecrets: [], esimGoKeys: [] } }, { esimPayments: { ...stripe.settings, stripe: null } }]) expect((await send(told, { change })).status).toBe(404);
    expect(await events()).toEqual([]);
    // Both secrets count while one is changed, and Stripe may sign with each.
    expect((await send(told, { signature: sign(body, "whsec_before") })).status).toBe(200);
    expect((await send(event(intent), {})).status).toBe(200);
    const two = `${sign(body, "whsec_gone")},${sign(body).split(",")[1]}`;
    expect(isSignedByStripe(two, Buffer.from(body), [secret], now)).toBe(true);
  });

  it("keeps nothing but IDs, and nothing that is not about a payment", async () => {
    const { intent } = await opened();
    await send(event(intent));
    await send(event(intent, "customer.created"));
    await send(event(intent, "payment_intent.succeeded", { account: "acct_other" }));
    await send(event(intent, "refund.created", { data: { object: { object: "refund", id: "re_1" } } }));
    expect(await events()).toHaveLength(1);
    expect(JSON.stringify(await database.db.query("select * from esim.payment_events"))).not.toContain("ann@example.com");
    await send(event({ id: "pi_stranger" }));
    await work();
    expect((await events()).map(({ status, error_code }) => [status, error_code])).toEqual([["Completed", null], ["Completed", "unknown_payment"]]);
    expect(await cases()).toEqual([]);
  });

  it("pays an order once, and queues each of its eSIMs once", async () => {
    const { id, intent } = await opened();
    stripe.pay();
    const told = event(intent);
    // Twice the same, one of its own, and one that came too late.
    await Promise.all([send(told), send(told), send(event(intent)), send(event(intent, "payment_intent.processing"))]);
    expect([await statusOf(id), await queued()]).toEqual(["AwaitingPayment", 0]);
    await Promise.all([work(), work(), work()]);
    expect([await statusOf(id), await queued()]).toEqual(["Paid", 2]);
    expect((await events()).map(({ status }) => status)).toEqual(["Completed", "Completed", "Completed"]);
    expect(await database.db.query("select reason from esim.order_events where status = 'Paid'")).toEqual([{ reason: "paid" }]);
    await database.db.run("update esim.orders set status = status");
    expect(await queued()).toBe(2);
  });

  it("goes by how the payment stands, not by what the event says", async () => {
    const { id, intent } = await opened();
    await send(event(intent));
    await work();
    expect(await statusOf(id)).toBe("AwaitingPayment");
    stripe.pay("processing");
    await send(event(intent, "payment_intent.processing"));
    await work();
    expect((await client().send("GET", `/esims/orders/${id}`)).body.isPaymentProcessing).toBe(true);
    // The order's time is over when the bank says yes.
    now = later(45);
    await expireOrders(services());
    stripe.pay();
    now = later(90);
    await send(event(intent));
    await work();
    expect([await statusOf(id), await queued()]).toEqual(["Paid", 2]);
  });

  it("goes on after a crash and after Stripe was away, and tells staff when it gives up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { id, intent } = await opened();
    stripe.pay();
    await send(event(intent));
    // A worker took it and died.
    await database.db.run("update esim.payment_events set status = 'Processing', attempts = 1, lease_expires_at = $1", [later(2)]);
    await work();
    expect(await statusOf(id)).toBe("AwaitingPayment");
    now = later(3);
    stripe.failing = [{ path: /pi_/, status: 500 }];
    await work();
    expect(await events()).toMatchObject([{ status: "Retrying", error_code: "unanswered", attempts: 2 }]);
    now = later(20);
    await work();
    expect(await statusOf(id)).toBe("Paid");
    await send(event(intent, "refund.created"));
    await database.db.run("update esim.payment_events set attempts = 7 where status = 'Pending'");
    stripe.failing = [{ path: /pi_/, status: null }];
    await work();
    expect((await events()).map(({ status }) => status)).toEqual(["Completed", "Failed"]);
    expect(await cases()).toEqual(["esim_payment_not_checked"]);
  });

  it("tells staff of money that went back or is asked back, and of answers that do not fit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { intent } = await opened();
    stripe.pay();
    await send(event(intent));
    await work();
    intent.latest_charge = { amount_refunded: 1000, disputed: false };
    for (const _ of [1, 2]) { await send(event(intent, "refund.created")); await work(); }
    expect(await cases()).toEqual(["esim_payment_refunded_at_stripe"]);
    intent.latest_charge!.amount_refunded = 0;
    stripe.dispute("needs_response", intent);
    for (const type of ["refund.failed", "charge.dispute.created", "charge.dispute.closed"]) { await send(event(intent, type)); await work(); }
    expect((await cases()).sort()).toEqual(["esim_payment_disputed", "esim_payment_refund_failed", "esim_payment_refunded_at_stripe"]);
    expect(await database.db.query("select status, provider_refunded, is_disputed from esim.payments")).toEqual([{ status: "Succeeded", provider_refunded: 0, is_disputed: true }]);
    const other = await opened();
    stripe.pay();
    other.intent.currency = "usd";
    await send(event(other.intent));
    await work();
    expect([await statusOf(other.id), (await cases()).includes("esim_payment_does_not_fit")]).toEqual(["AwaitingPayment", true]);
    expect((await events()).at(-1)).toMatchObject({ status: "Completed", error_code: "wrong_answer" });
  });

  it("does not let an answer that took long undo a newer one", async () => {
    const { intent } = await opened();
    stripe.pay();
    await send(event(intent));
    // While the first answer is on its way, the customer gets money back, and that is read.
    stripe.after = async () => {
      stripe.after = async () => {};
      intent.latest_charge = { amount_refunded: 1000, disputed: false };
      await send(event(intent, "refund.created"));
      await work();
    };
    await work();
    expect(await database.db.query("select status, provider_refunded from esim.payments")).toEqual([{ status: "Succeeded", provider_refunded: 1000 }]);
    expect(await cases()).toEqual(["esim_payment_refunded_at_stripe"]);
    // A refund that fails afterwards still counts.
    intent.latest_charge = { amount_refunded: 0, disputed: false };
    await send(event(intent, "refund.failed"));
    await work();
    expect((await cases()).sort()).toEqual(["esim_payment_refund_failed", "esim_payment_refunded_at_stripe"]);
  });

  it("tells staff of a refund that failed before it was ever seen to go through", async () => {
    const { intent } = await opened();
    stripe.pay();
    await send(event(intent));
    await work();
    intent.latest_charge = { amount_refunded: 0, disputed: false };
    for (const type of ["refund.created", "refund.failed"]) await send(event(intent, type));
    await work();
    expect(await cases()).toEqual(["esim_payment_refund_failed"]);
    // Another one is on the same list until somebody has dealt with it.
    await send(event(intent, "refund.failed"));
    await work();
    expect(await cases()).toEqual(["esim_payment_refund_failed"]);
    await database.db.run("update booking.operational_cases set resolved_at = now()");
    await send(event(intent, "refund.failed"));
    await work();
    expect(await cases()).toEqual(["esim_payment_refund_failed", "esim_payment_refund_failed"]);
  });

  it("reads Stripe's own list for events that never arrived", async () => {
    const { id, intent } = await opened();
    const read = () => readPaymentEvents(services());
    await read();
    stripe.pay();
    stripe.pageOf = 2;
    now = later(10);
    stripe.events = [
      event(intent, "payment_intent.processing"), event(intent), event(intent, "payment_intent.succeeded", { livemode: true }), event({ id: "pi_stranger" }), event(intent, "payment_intent.succeeded", { created: start.getTime() / 1000 - 3600 }),
    ];
    vi.spyOn(console, "error").mockImplementation(() => {});
    stripe.failing = [{ path: /starting_after/, status: 500 }];
    await read();
    await read();
    expect(stripe.calls.filter(({ path }) => path.startsWith("/events"))).toHaveLength(3);
    now = later(16);
    await read();
    expect((await events()).map(({ source }) => source)).toEqual(["Read", "Read", "Read"]);
    await work();
    expect(await statusOf(id)).toBe("Paid");
    expect(await database.db.query("select read_to from esim.payment_event_reads")).toEqual([{ read_to: now }]);
    const asked = new URL(stripe.calls.findLast(({ path }) => path.startsWith("/events"))!.path, "https://x").searchParams;
    expect(asked.getAll("types[]")).toEqual([...eventTypes]);
    now = new Date(start.getTime() + 91 * 24 * 60 * 60_000);
    await read();
    expect(await events()).toEqual([]);
  });

  describe("for staff", () => {
    const origin = "https://admin.example.test";
    const area = "/staff/esims/payments";
    const staff = async (method: "GET" | "POST", path: string, form: Record<string, string> = {}, role = "esim-publisher") => {
      const app = createAdminApp({ ...services(), authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: [role], needsTwoStep: false }) }, {} as StaffSignIn);
      const answer = await app.request(origin + path, method === "GET" ? {} : { method, body: new URLSearchParams(form), headers: { origin } });
      return { status: answer.status, text: await answer.text() };
    };
    it("says which order a problem is about", async () => {
      const { reference, intent } = await opened();
      stripe.pay();
      intent.latest_charge = { amount_refunded: 1000, disputed: false };
      await send(event(intent));
      await work();
      const { id } = (await database.db.one<{ id: string }>("select id from booking.operational_cases"))!;
      for (const path of ["/staff/problem-cases", `/staff/problem-cases/${id}`]) {
        const { text } = await staff("GET", path, {}, "support-agent");
        expect(text, path).toContain(`eSIM order ${reference}`);
        expect(text).not.toMatch(/Not linked|\/staff\/esims\/payments/);
      }
    });

    it("shows payments, and lets publishers have them looked at again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { id, reference, intent } = await opened();
      stripe.pay();
      const page = await staff("GET", `${area}?order=${reference.toLowerCase()}`);
      for (const text of [reference, "AUD 40.00", intent.id, "Read again"]) expect(page.text).toContain(text);
      expect(page.text).not.toContain("secret");
      const form = /name="form" value="([^"]+)"/.exec(page.text)![1]!;
      const payment = (await database.db.one<{ id: string }>("select id from esim.payments"))!.id;
      stripe.failing = [{ path: /pi_/, status: 500 }];
      expect(await staff("POST", `${area}/${payment}/check`, { form })).toMatchObject({ status: 409, text: expect.stringContaining("Stripe did not answer") });
      expect((await staff("POST", `${area}/${payment}/check`, { form })).status).toBe(303);
      expect(await statusOf(id)).toBe("Paid");
      intent.latest_charge!.amount_refunded = 4000;
      stripe.dispute("needs_response", intent);
      await staff("POST", `${area}/${payment}/check`, { form: randomUUID() });
      const attention = await staff("GET", `${area}?show=attention`);
      for (const text of ["Refunded", "Disputed", "Checked by hand", "staff-1"]) expect(attention.text).toContain(text);
      expect((await staff("GET", `${area}?order=RTGE-NONE`)).text).toContain("No payments.");
      // Events are read again, also those that were given up.
      await send(event(intent));
      await database.db.run("update esim.payment_events set status = 'Failed', next_attempt_at = null, completed_at = received_at");
      expect((await staff("GET", area)).text).toContain("Events that could not be checked");
      for (const wrong of [{ since: "2026-12-01" }, { since: "2027-02-03" }, { since: "x" }, { reason: "" }]) expect((await staff("POST", `${area}/events`, { form, since: "2027-02-01", reason: "Webhook was off", ...wrong })).status).toBe(400);
      for (const _ of [1, 2]) expect((await staff("POST", `${area}/events`, { form, since: "2027-02-01", reason: "Webhook was off" })).status).toBe(303);
      expect(await events()).toMatchObject([{ status: "Pending", attempts: 0 }]);
      expect(await database.db.query("select count(*)::int as count from esim.payment_replays where events_since is not null")).toEqual([{ count: 1 }]);
      for (const [path, input] of [["events", { form, since: "2027-02-01", reason: "x" }], [`${payment}/check`, { form }]] as const) expect((await staff("POST", `${area}/${path}`, input, "esim-viewer")).status).toBe(403);
      const look = await staff("GET", area, {}, "esim-viewer");
      expect([look.status, /Read again|\/check"/.test(look.text)]).toEqual([200, false]);
      expect((await staff("GET", area, {}, "support-agent")).status).toBe(403);
      expect((await staff("POST", `${area}/${randomUUID()}/check`, { form })).status).toBe(404);
    });
  });
});
