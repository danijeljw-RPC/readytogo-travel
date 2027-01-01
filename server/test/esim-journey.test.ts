import { createHmac, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awardEsims } from "../src/esim/awards.ts";
import { deliverEsims } from "../src/esim/deliveries.ts";
import { checkBalance } from "../src/esim/funds.ts";
import { approveImport, checkPrices, findImport, previewKey, runImports, startImport, startUpload } from "../src/esim/imports.ts";
import { processPaymentEvents } from "../src/esim/payment-events.ts";
import { previewPrices, type Proposal, publishPrices } from "../src/esim/prices.ts";
import { refundByStaff, sendRefunds } from "../src/esim/refunds.ts";
import { stopSales } from "../src/esim/shop.ts";
import type { Services } from "../src/lib/api.ts";
import { balanceOf } from "../src/rewards/ledger.ts";
import { type Bundle, EsimGoServer } from "./esim-go-server.ts";
import { clearShop } from "./esim-shop.ts";
import { MemoryFiles } from "./files.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";
import { FakeStripe } from "./stripe-account.ts";

// From what the supplier lists to an eSIM on a phone and money back, through our own clients for eSIM Go and Stripe. Only what they answer is played.

const start = new Date("2027-02-01T00:00:00.000Z");
const secret = "whsec_test";
const france = { name: "France", region: "Europe", iso: "FR" };
const italy = { name: "Italy", region: "Europe", iso: "IT" };
const japan = { name: "Japan", region: "Asia", iso: "JP" };
const bundle = (name: string, countries: Bundle["countries"], change: Partial<Bundle> = {}): Bundle => ({ name, description: `eSIM ${name}`, countries, dataAmount: 3000, duration: 15, price: 5.2, profileName: "Profile 1", ...change });
const custom = "esim_3GB_15D_P1_ORG42_R2-00000000";

describe("an eSIM from the supplier's list to the customer's phone", () => {
  const database = useDatabase();
  let now: Date;
  let supplier: EsimGoServer;
  let stripe: FakeStripe;
  let ann: string;
  const files = new MemoryFiles();
  const settings = (): Partial<Services> => ({
    now: () => now, files, esims: supplier.settings, esimPayments: stripe.settings, webhooks: { isLive: false, liteApiSecrets: [], liteApiSigningSecrets: [], duffelSecret: null, stripeSecrets: [secret], esimGoKeys: [] },
  });
  const services = (): Services => ({ ...testServices(database.db), ...settings() });
  const send = async (method: string, path: string, body?: unknown, status = 200) => {
    const given = await testClient(database.db, settings()).as("ann").send(method, path, body, { "idempotency-key": randomUUID() });
    expect(given.status, `${method} ${path} ${JSON.stringify(given.body)}`).toBe(status);
    return given.body;
  };
  const later = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };

  const publishImport = async (made: { id: string } | string) => {
    if (typeof made === "string") throw new Error(made);
    const run = () => runImports(services(), async () => {});
    await run();
    expect(await approveImport(services(), "staff-2", made.id, { reason: "New stock", key: await previewKey(database.db, made.id) })).toBeNull();
    await run();
    later(1);
    return (await findImport(database.db, made.id))!;
  };
  const publish = async (proposal: Proposal) => {
    const preview = await previewPrices(services(), proposal);
    if (typeof preview === "string") throw new Error(preview);
    const done = await publishPrices(services(), "staff-2", proposal, { requestId: randomUUID(), key: preview.key, startsAt: null, reason: "Prices", acceptsRemovals: false, acceptsBreaches: false });
    if (typeof done === "string") throw new Error(done);
    later(1);
    return done.listId;
  };
  /** Staff upload a file, which makes a draft, and publish it. */
  const charge = async (prices: string[]) => {
    const file = new TextEncoder().encode(["sku,currency,amount", ...prices].join("\n"));
    const { id } = await publishImport(await startUpload(services(), "staff-1", { kind: "Retail", format: "csv", fileName: "prices.csv", currency: null, families: null, file }));
    const draft = await database.db.one<{ id: string }>("select id from esim.price_drafts where import_id = $1", [id]);
    return publish({ draftId: draft!.id, mode: "Replace", currencies: null, regions: null });
  };

  let firstList: number;
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    now = start;
    [supplier, stripe] = [new EsimGoServer(), new FakeStripe()];
    supplier.now = stripe.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, esim.payment_events, esim.payment_event_reads, booking.operational_cases, consumer.customers, fx.rates, rewards.award_checks cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await setUpProgramme(database.db);
    await database.db.run("insert into fx.rates (currency, per_eur, source, as_of, created_at) select v.*, 'ECB', $1::timestamptz::date, $1 from (values ('AUD', 1.6), ('USD', 1.25), ('JPY', 160)) v", [start]);
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
    ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);

    supplier.stock = [bundle("europe", [france, italy]), bundle("japan", [japan], { price: 2.5, dataAmount: 1000, duration: 30 }), bundle(custom, [japan], { price: 4 }), bundle("broken", [france], { duration: -1 })];
    expect(await checkPrices(services(), "staff-1", { sku: "europe", currency: "USD", expected: 5.2 })).toMatchObject({ unit: "Major" });
    expect(await checkBalance(services(), "staff-1", { currency: "USD", expected: 1000 })).toMatchObject({ unit: "Major" });
    expect(await publishImport(await startImport(services(), "staff-1", null))).toMatchObject({ status: "Published", added: 3, held: 1 });
    firstList = await charge(["europe,AUD,20.00", "europe,EUR,12.90", "japan,JPY,980", "japan,AUD,9.90", `${custom},JPY,1500`]);
  });

  const search = (currency: string, stops: object[], count = 1) => send("POST", "/esims/search", { currency, stops, travellers: [{ count }] });
  const order = async (currency: string, plan: { id: string; versionId: number }, { count = 1, points = 0, places = [] as string[] } = {}) => {
    const quote = await send("POST", "/esims/quotes", { currency, devices: [{ count, plans: [{ planId: plan.id, versionId: plan.versionId, places }] }] }, 201);
    return send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, ...(points ? { points, toPay: quote.total - points / 100 } : {}) }, 201);
  };
  /** The customer pays on Stripe's form, and Stripe tells us with a signature. */
  const pay = async (id: string) => {
    const { paymentUrl } = await send("POST", `/esims/orders/${id}/payment`, { returnTo: "app" });
    expect(new URL(paymentUrl).pathname).toMatch(/^\/pay\/esims\//);
    const intent = stripe.only;
    stripe.pay();
    const body = JSON.stringify({ id: `evt_${randomUUID().replaceAll("-", "")}`, object: "event", type: "payment_intent.succeeded", livemode: false, created: now.getTime() / 1000, data: { object: { object: "payment_intent", id: intent.id } } });
    const time = Math.floor(now.getTime() / 1000);
    const signature = `t=${time},v1=${createHmac("sha256", secret).update(`${time}.${body}`).digest("hex")}`;
    for (let sent = 0; sent < 2; sent++) expect((await testClient(database.db, settings()).send("POST", "/webhooks/stripe-esims", body, { "stripe-signature": signature })).status).toBe(200);
    await processPaymentEvents(services());
    return intent;
  };
  const work = async () => { await deliverEsims(services()); await sendRefunds(services()); await awardEsims(services()); };
  const deliveries = async (id: string): Promise<string[]> => (await send("GET", `/esims/orders/${id}`)).units.map(({ delivery }: { delivery: string }) => delivery);
  const planIn = (found: any, index = 0) => found.plans[index] as { id: string; versionId: number };

  it("is found, paid partly with points, installed by two travellers, and one of them gets the money back", async () => {
    await givePoints(database.db, ann, 1000);
    const found = await search("AUD", [{ place: "FR", from: "2027-02-03", to: "2027-02-05" }, { place: "ID", from: "2027-02-06", to: "2027-02-08" }], 2);
    expect(found.travellers).toMatchObject([{ count: 2, gaps: [{ place: "ID", firstDay: 4, lastDay: 6, reason: "no_plan" }] }]);
    expect(found.travellers[0].options[0]).toMatchObject({ coversTrip: false, amount: 20, totalAmount: 40 });

    const { id, units } = await order("AUD", planIn(found), { count: 2, points: 1000, places: ["FR"] });
    const intent = await pay(id);
    expect(intent).toMatchObject({ currency: "aud", amount: 3000 });
    await work();
    later(2);
    await work();
    expect(await deliveries(id)).toEqual(["Ready", "Ready"]);
    expect(supplier.sold).toMatchObject([{ item: "europe", price: 5.2 }, { item: "europe" }]);

    const { iccid } = await send("POST", `/esims/mine/${units[0].id}/installation`);
    supplier.installed.set(iccid, now);
    later(20);
    await send("GET", `/esims/mine/${units[0].id}`);
    const mine = (await send("GET", "/esims/mine")).esims;
    expect(mine.map(({ state }: { state: string }) => state).sort()).toEqual(["Active", "Ready"]);

    expect(await refundByStaff(services(), units[1].id, 2000, { id: randomUUID(), reason: "Not used", by: "staff-1" })).toBeNull();
    await work();
    later(5);
    await work();
    expect(stripe.refunds).toMatchObject([{ amount: 1500, payment_intent: intent.id }]);
    expect(await balanceOf(database.db, ann)).toMatchObject({ available: 500 });
    expect((await send("GET", "/esims/mine")).esims.map(({ state }: { state: string }) => state).sort()).toEqual(["Active", "Refunded"]);
  });

  it.each([["EUR", "FR", 12.9, 1290, "eur"], ["JPY", "JP", 980, 980, "jpy"]])("is sold in %s without changing the amount", async (currency, place, total, charged, name) => {
    const found = await search(currency, [{ place, from: "2027-02-03", to: "2027-02-05" }]);
    expect(found.travellers[0]).toMatchObject({ gaps: [], options: [{ coversTrip: true, amount: total }] });
    const made = await order(currency, planIn(found));
    expect(made).toMatchObject({ currency, total });
    expect(await pay(made.id)).toMatchObject({ currency: name, amount: charged });
    await work();
    expect(await deliveries(made.id)).toEqual(["Ready"]);
  });

  it("keeps its price when the prices change and go back again", async () => {
    const found = await search("AUD", [{ place: "FR", from: "2027-02-03", to: "2027-02-05" }]);
    const paid = await order("AUD", planIn(found));
    await pay(paid.id);
    const waiting = await send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count: 1, plans: [{ planId: planIn(found).id, versionId: planIn(found).versionId }] }] }, 201);
    await charge(["europe,AUD,30.00", "europe,EUR,15.90", "japan,JPY,1480", "japan,AUD,14.90", `${custom},JPY,1500`]);
    const price = async () => (await search("AUD", [{ place: "FR", from: "2027-02-03", to: "2027-02-05" }])).travellers[0].options[0].amount;
    expect(await price()).toBe(30);
    await publish({ listId: firstList });
    expect(await price()).toBe(20);
    expect(await send("POST", "/esims/orders", { quoteId: waiting.id, total: 20, devicesAreReady: true }, 201)).toMatchObject({ total: 20 });
    await work();
    expect(await send("GET", `/esims/orders/${paid.id}`)).toMatchObject({ total: 20, units: [{ delivery: "Ready" }] });
  });

  it("gives back only what the supplier could not deliver", async () => {
    const [europe, japanese] = [planIn(await search("AUD", [{ place: "FR", from: "2027-02-03", to: "2027-02-05" }])), planIn(await search("AUD", [{ place: "JP", from: "2027-02-06", to: "2027-02-08" }]))];
    const quote = await send("POST", "/esims/quotes", { currency: "AUD", devices: [europe, japanese].map(({ id, versionId }) => ({ count: 1, plans: [{ planId: id, versionId }] })) }, 201);
    const { id } = await send("POST", "/esims/orders", { quoteId: quote.id, total: 29.9, devicesAreReady: true }, 201);
    await pay(id);
    supplier.soldOut.add("japan");
    for (let minutes = 0; minutes < 120; minutes += 10) { await work(); later(10); }
    expect((await deliveries(id)).sort()).toEqual(["Failed", "Ready"]);
    expect(stripe.refunds).toMatchObject([{ amount: 990 }]);
    expect(supplier.sold.map(({ item }) => item)).toEqual(["europe"]);
  });

  it("sells what was made for us only once staff let it, and delivers what was paid after they stop", async () => {
    const trip = [{ place: "JP", from: "2027-02-03", to: "2027-02-05" }];
    const shown = async () => (await search("JPY", trip)).plans.length;
    expect(await shown()).toBe(1);
    const change = (isStopped: boolean) => stopSales(services(), "staff-1", "Custom", isStopped, "Agreed");
    expect(await change(true)).toBeNull();
    expect(await shown()).toBe(1);
    await change(false);
    later(1);
    const found = await search("JPY", trip);
    const mine = found.plans.find(({ name }: { name: string }) => name.includes(custom));
    const { id } = await order("JPY", mine);
    await pay(id);
    await change(true);
    later(1);
    expect(await shown()).toBe(1);
    await work();
    expect(await deliveries(id)).toEqual(["Ready"]);
    // With everything stopped nothing else is sold either.
    await stopSales(services(), "staff-1", "All", true, "A mistake");
    later(1);
    expect(await shown()).toBe(0);
  });
});
