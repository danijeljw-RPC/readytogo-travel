import { createHmac, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { deliverEsims } from "../src/esim/deliveries.ts";
import { sendUsageAlerts } from "../src/esim/usage.ts";
import { refundByStaff } from "../src/esim/refunds.ts";
import { clearShop, data, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { schemas } from "./openapi.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const minute = 60_000;
const hour = 60 * minute;
const key = "esim-go-key";

describe("top-ups", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    [now, supplier] = [start, new FakeEsimGo()];
    supplier.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, esim.usage_reports, booking.operational_cases, booking.notification_outbox, consumer.customers cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    for (const subject of ["ann", "ben"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
      const id = await customerIdOf(database.db, subject);
      await joinProgramme(database.db, id);
      await givePoints(database.db, id, 50_000);
    }
  });
  const settings = (change: object = {}) => ({ now: () => now, esims: supplier.settings, webhooks: { ...testServices(database.db).webhooks, esimGoKeys: [key] }, ...change });
  const services = () => ({ ...testServices(database.db), ...settings() });
  const as = (subject: string | null, change: object = {}) => testClient(database.db, settings(change)).as(subject);
  const later = (ms: number) => { now = new Date(now.getTime() + ms); };
  type Plan = Awaited<ReturnType<typeof sell>>;
  const plan = (change: Parameters<typeof sell>[3] = {}, places = ["FR"]) => sell(database.db, now, places, { prices: { AUD: 3000 }, ...change });
  const ask = ({ productId, versionId }: Plan, change: object = {}, who = "ann", idempotencyKey = randomUUID()) =>
    as(who).send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count: 1, plans: [{ planId: productId, versionId }] }], ...change }, { "idempotency-key": idempotencyKey });
  const pay = (quote: { id: string; total: number }, change: object = {}, who = "ann") => as(who).send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, points: quote.total * 100, toPay: 0, ...change });
  const esim = async (from: Plan, who = "ann") => {
    const { body } = await pay((await ask(from, {}, who)).body, { devicesAreReady: true }, who);
    await deliverEsims(services());
    return body.units[0].id as string;
  };
  const topUp = async (unit: string, with_: Plan) => {
    const quote = await ask(with_, { topUpOf: unit });
    expect(quote.status).toBe(201);
    const order = await pay(quote.body);
    expect(order.status).toBe(201);
    return order.body;
  };
  const options = (unit: string, who = "ann", currency = "AUD") => as(who).send("GET", `/esims/mine/${unit}/top-ups?currency=${currency}`);
  const list = async () => (await as("ann").send("GET", "/esims/mine")).body.esims as any[];
  const iccidOf = async (unit: string) => (await database.db.one<{ iccid: string }>("select iccid from esim.delivered_esims where unit_id = $1", [unit]))!.iccid;
  const reasonOf = async (unit: string) => (await database.db.one<{ status: string; reason: string | null }>("select status, reason from esim.fulfilments where id = $1", [unit]))!;
  const report = async (iccid: string, name: string, reference: string, left: number, bundle: object = {}) => {
    const body = JSON.stringify({ iccid, alertType: "Utilisation", bundle: { id: "1", name, initialQuantity: 5e9, remainingQuantity: left, startTime: start.toISOString(), endTime: new Date(start.getTime() + 240 * hour).toISOString(), reference, unlimited: false, ...bundle } });
    expect((await as(null).send("POST", "/webhooks/esim-go", body, { "x-webhook-id": randomUUID(), "x-signature-sha256": createHmac("sha256", key).update(body).digest("base64") })).status).toBe(200);
  };

  it("shows the plans on sale that the supplier would put on this eSIM", async () => {
    const [first, dearer, unfit] = [await plan({ profile: "A" }, ["FR", "DE"]), await plan({ prices: { AUD: 4000 } }, ["FR", "DE"]), await plan({}, ["FR", "DE"])];
    const [oneCountry] = [await plan({ prices: { AUD: 1000 } }), await plan({ profile: "B" }), await plan({}, ["JP"]), await plan({ prices: { USD: 1000 } })];
    const unit = await esim(first);
    supplier.incompatible.add(unfit.sku);
    const found = await options(unit);
    expect(found.status).toBe(200);
    expect(found.body.plans.map(({ id }: { id: string }) => id)).toEqual([first.productId, dearer.productId, oneCountry.productId]);
    // One that is for another profile, country or currency is not even asked about.
    expect(supplier.checked).toHaveLength(4);
    expect(found.body.plans[0]).toMatchObject({ amount: 30, validityDays: 7, activation: null, data: { megabytes: 1000, isUnlimited: false } });
    expect(Object.keys(found.body).sort()).toEqual(Object.keys(schemas.EsimTopUpsResponse!.properties!).sort());
    expect(JSON.stringify(found.body)).not.toMatch(/eSIM Go|p_\d/);
    supplier.isCompatibilityDown = true;
    expect(await options(unit)).toMatchObject({ status: 409, body: { code: "supply_unavailable" } });
  });

  it("shows more plans a page at a time, also when the first ones do not fit", async () => {
    const plans: Plan[] = [];
    for (let count = 0; count < 14; count++) plans.push(await plan({ prices: { AUD: 1000 + count } }));
    const unit = await esim(plans[0]!);
    for (const { sku } of plans.slice(0, 12)) supplier.incompatible.add(sku);
    expect((await options(unit)).body).toEqual({ currency: "AUD", plans: [], hasMore: true });
    expect(supplier.checked).toHaveLength(12);
    const more = (page: string) => as("ann").send("GET", `/esims/mine/${unit}/top-ups?currency=AUD&page=${page}`);
    const second = (await more("2")).body;
    expect([second.plans.map(({ id }: { id: string }) => id), second.hasMore]).toEqual([plans.slice(12).map(({ productId }) => productId), false]);
    expect((await more("3")).body).toEqual({ currency: "AUD", plans: [], hasMore: false });
    for (const page of ["0", "x", "1.5"]) expect((await more(page)).status).toBe(400);
  });

  it("says so when it cannot tell for every plan", async () => {
    const [first, second] = [await plan(), await plan({ prices: { AUD: 4000 } })];
    const unit = await esim(first);
    supplier.incompatible.add(first.sku);
    const ids = async () => (await options(unit)).body.plans?.map(({ id }: { id: string }) => id);
    // One lost answer is asked for again. After two, the customer can try again.
    supplier.uncertain = { [second.sku]: [1, "Unavailable"] };
    expect(await ids()).toEqual([second.productId]);
    supplier.uncertain = { [second.sku]: [2, "Unavailable"] };
    expect(await options(unit)).toMatchObject({ status: 409, body: { code: "supply_unavailable" } });
    expect(await ids()).toEqual([second.productId]);
    // One that the supplier does not know keeps none of the others back.
    supplier.uncertain = { [first.sku]: [9, "NotFound"] };
    expect(await ids()).toEqual([second.productId]);
  });

  it("is only for an eSIM of the customer that works and is from the account that we buy from", async () => {
    const product = await plan();
    const unit = await esim(product);
    const refusal = async (code: string, status = 409, who = "ann", of = unit) => {
      expect(await options(of, who)).toMatchObject({ status, body: { code } });
      expect(await ask(product, { topUpOf: of }, who)).toMatchObject({ status, body: { code } });
    };
    await refusal("esim_not_found", 404, "ben");
    await refusal("esim_not_found", 404, "ann", randomUUID());
    // A top-up is no eSIM.
    const { units: [added] } = await topUp(unit, product);
    await refusal("esim_not_found", 404, "ann", added.id);
    const { body: waiting } = await pay((await ask(product)).body, { devicesAreReady: true });
    await refusal("esim_not_ready", 409, "ann", waiting.units[0].id);
    const elsewhere = { esims: { ...supplier.settings, account: { issuer: "eSIM Go", account: "other", environment: "Test" } } };
    expect(await as("ann", elsewhere).send("GET", `/esims/mine/${unit}/top-ups?currency=AUD`)).toMatchObject({ status: 409, body: { code: "top_up_unavailable" } });
    await database.db.run("insert into esim.esim_states (unit_id, profile, read_at) values ($1, 'Deactivated', $2) on conflict (unit_id) do update set profile = excluded.profile", [unit, now]);
    await refusal("top_up_unavailable");
    expect((await ask(product, { topUpOf: unit, devices: [{ count: 2, plans: [{ planId: product.productId, versionId: product.versionId }] }] })).status).toBe(400);
  });

  it("is an order of its own, and only counts once it is on the eSIM", async () => {
    const [product, more] = [await plan(), await plan({ prices: { AUD: 2000 } })];
    const unit = await esim(product);
    const iccid = await iccidOf(unit);
    const quote = await ask(more, { topUpOf: unit });
    expect(quote.body).toMatchObject({ topUpOf: unit, total: 20, orderId: null });
    const [order, again] = [await pay(quote.body), await pay(quote.body)];
    expect([order.status, again.status, again.body.id]).toEqual([201, 200, order.body.id]);
    // The supplier was asked about this eSIM, and nothing is bought yet.
    expect(supplier.asked.at(-1)).toEqual([{ sku: more.sku, quantity: 1, iccid }]);
    expect(supplier.made).toHaveLength(1);
    const [{ id: added }] = order.body.units;
    supplier.isTopUpHidden = true;
    await deliverEsims(services());
    expect(supplier.made.map(({ lines }) => lines[0]!.esims[0]!.iccid)).toEqual([iccid, iccid]);
    expect(await reasonOf(added)).toMatchObject({ reason: "esim_not_ready" });
    expect((await list())[0]).toMatchObject({ unit: { id: unit }, state: "Ready", topUps: [{ order: { id: order.body.id }, unit: { id: added }, state: "Preparing", usage: null }] });
    supplier.isTopUpHidden = false;
    later(2 * minute);
    await deliverEsims(services());
    expect(supplier.made).toHaveLength(2);
    expect(await reasonOf(added)).toEqual({ status: "Delivered", reason: null });
    const staff = createAdminApp({ ...services(), authenticate: async () => ({ subject: "s", email: "s@example.com", roles: ["esim-viewer"], needsTwoStep: false }) }, {} as StaffSignIn);
    const page = await (await staff.request(`/staff/esims/deliveries/${added}`)).text();
    expect(page).toContain(`Top-up for <a href="/staff/esims/deliveries/${unit}">`);
    const esims = await list();
    expect(esims).toHaveLength(1);
    expect(Object.keys(esims[0].topUps[0]).sort()).toEqual([...schemas.EsimTopUp!.required!].sort());
    expect(esims[0].topUps).toMatchObject([{ unit: { id: added }, state: "Ready" }]);
    expect((await as("ann").send("GET", `/esims/orders/${order.body.id}`)).body).toMatchObject({ topUpOf: unit, units: [{ id: added, delivery: "Ready" }] });
    // It is no eSIM to open or to give away.
    expect((await as("ann").send("GET", `/esims/mine/${added}`)).status).toBe(404);
  });

  it("is not sold when it no longer fits, and is given back when that shows after it was paid", async () => {
    const product = await plan();
    const unit = await esim(product);
    const quote = await ask(product, { topUpOf: unit });
    supplier.incompatible.add(product.sku);
    expect(await ask(product, { topUpOf: unit })).toMatchObject({ status: 409, body: { code: "top_up_incompatible" } });
    expect(await pay(quote.body)).toMatchObject({ status: 409, body: { code: "top_up_incompatible" } });
    supplier.incompatible.clear();
    const { body: { units: [{ id }] } } = await pay(quote.body);
    // Nobody can say, so it waits.
    supplier.isCompatibilityDown = true;
    await deliverEsims(services());
    expect(await reasonOf(id)).toMatchObject({ reason: "supplier_unavailable" });
    supplier.isCompatibilityDown = false;
    supplier.incompatible.add(product.sku);
    later(hour);
    await deliverEsims(services());
    expect(await reasonOf(id)).toEqual({ status: "Failed", reason: "top_up_incompatible" });
    expect(supplier.made).toHaveLength(1);
    expect(await database.db.query("select kind from rewards.entries where esim_unit_id = $1 order by kind", [id])).toEqual([{ kind: "Released" }, { kind: "Reserved" }]);
    expect((await list())[0].topUps).toMatchObject([{ state: "Failed" }]);
  });

  it("can be off while other eSIMs are sold, and what was paid for still comes", async () => {
    const product = await plan();
    const unit = await esim(product);
    const waiting = (await ask(product, { topUpOf: unit })).body;
    const { units: [added] } = await topUp(unit, product);
    const off = as("ann", { esimTopUpsEnabled: false });
    const no = { status: 409, body: { code: "top_up_unavailable" } };
    const wanted = { currency: "AUD", devices: [{ count: 1, plans: [{ planId: product.productId, versionId: product.versionId }] }] };
    const buy = (change: object) => off.send("POST", "/esims/quotes", { ...wanted, ...change }, { "idempotency-key": randomUUID() });
    expect(await off.send("GET", `/esims/mine/${unit}/top-ups?currency=AUD`)).toMatchObject(no);
    expect(await buy({ topUpOf: unit })).toMatchObject(no);
    expect(await off.send("POST", "/esims/orders", { quoteId: waiting.id, total: waiting.total, points: waiting.total * 100, toPay: 0 })).toMatchObject(no);
    expect((await buy({})).status).toBe(201);
    await deliverEsims(services());
    expect((await reasonOf(added.id)).status).toBe("Delivered");
  });

  it("is not on sale without its plan", async () => {
    const product = await plan();
    const unit = await esim(product);
    await database.db.run("insert into esim.sales_stops (product_id, is_stopped, reason, created_by, created_at) values ($1, true, 'x', 'x', $2)", [product.productId, now]);
    expect((await options(unit)).body).toEqual({ currency: "AUD", plans: [], hasMore: false });
    expect(await ask(product, { topUpOf: unit })).toMatchObject({ status: 409, body: { code: "plan_unavailable" } });
  });

  it("finds a top-up whose answer was lost, and never buys it twice", async () => {
    const product = await plan();
    const unit = await esim(product);
    const { units: [{ id }] } = await topUp(unit, product);
    supplier.next = ["lost_after"];
    await deliverEsims(services());
    expect(await reasonOf(id)).toMatchObject({ reason: "order_unclear" });
    // The same plan on a new eSIM of somebody else is not it.
    supplier.add(product.sku);
    later(5 * minute);
    await deliverEsims(services());
    expect(await reasonOf(id)).toEqual({ status: "Delivered", reason: null });
    expect(supplier.made).toHaveLength(3);
    expect(await database.db.one("select assignment from esim.delivered_top_ups where unit_id = $1", [id])).toEqual({ assignment: "go-2-0" });
  });

  it("is not taken for another one of the same plan", async () => {
    const product = await plan();
    const unit = await esim(product);
    const { units: [{ id }] } = await topUp(unit, product);
    supplier.isTopUpHidden = true;
    await deliverEsims(services());
    // Only another order shows on the eSIM, one that staff made in the portal.
    const iccid = await iccidOf(unit);
    const own = supplier.added[iccid]!;
    later(2 * minute);
    supplier.added[iccid] = [];
    supplier.add(product.sku, now, iccid);
    supplier.isTopUpHidden = false;
    await deliverEsims(services());
    expect(await reasonOf(id)).toMatchObject({ reason: "esim_not_ready" });
    supplier.added[iccid]!.push(...own);
    later(2 * minute);
    await deliverEsims(services());
    expect(await reasonOf(id)).toEqual({ status: "Delivered", reason: null });
    expect(await database.db.one("select assignment from esim.delivered_top_ups where unit_id = $1", [id])).toEqual({ assignment: "go-2-0" });
  });

  it("is active while one of its plans is, and keeps what was known of one that the supplier leaves out", async () => {
    const product = await plan();
    const unit = await esim(product);
    const iccid = await iccidOf(unit);
    const look = async () => { later(hour); return (await as("ann").send("GET", `/esims/mine/${unit}`)).body; };
    supplier.plans[iccid] = { state: "queued", initialBytes: 5e9, remainingBytes: 5e9 };
    expect(await look()).toMatchObject({ state: "Ready", usage: { leftMegabytes: 5000 } });
    const { units: [{ id }] } = await topUp(unit, product);
    const answer = supplier.plansOn.bind(supplier);
    vi.spyOn(supplier, "plansOn").mockImplementation(async (of) => (await answer(of)).filter(({ assignment }) => assignment !== `a-${iccid}`));
    await deliverEsims(services());
    expect(await reasonOf(id)).toEqual({ status: "Delivered", reason: null });
    supplier.added[iccid]![0] = { ...supplier.added[iccid]![0]!, state: "active", initialBytes: 5e9, remainingBytes: 4e8 };
    // The first plan waits, such as for another country, and the second one is in use.
    expect(await look()).toMatchObject({ state: "Active", usage: { leftMegabytes: 5000 }, topUps: [{ state: "Active", usage: { leftMegabytes: 400 } }] });
    expect(await database.db.query("select assignment from esim.esim_states order by assignment")).toEqual([{ assignment: `a-${iccid}` }, { assignment: "go-2-0" }]);
  });

  it.each([["has no data in", [], 0], ["has data in", [{ ...data, usedIn: "Roaming" as const }], 1]])("leaves out of it what the plan in use %s", async (_, more, emails) => {
    const product = await sell(database.db, now, ["FR"], { roaming: ["DE"], prices: { AUD: 3000 }, allowances: [data, ...more] });
    const unit = await esim(product);
    await as("ann").send("PUT", `/esims/mine/${unit}/alerts`, { lowData: true, ending: false });
    await topUp(unit, await plan());
    await deliverEsims(services());
    await report(await iccidOf(unit), product.sku, `a-${await iccidOf(unit)}`, 5e8);
    await sendUsageAlerts(services());
    expect(await database.db.query("select 1 from booking.notification_outbox where template = 'esim-low-data-v1'")).toHaveLength(emails);
  });

  it("is counted on for reminders under another code for the same place", async () => {
    await database.db.run("insert into esim.place_codes (supplier_code, place_code) values ('CYN', 'NCY')");
    const product = await plan({}, ["CYN"]);
    const unit = await esim(product);
    await as("ann").send("PUT", `/esims/mine/${unit}/alerts`, { lowData: true, ending: false });
    await topUp(unit, await plan({}, ["NCY"]));
    await deliverEsims(services());
    await report(await iccidOf(unit), product.sku, `a-${await iccidOf(unit)}`, 5e8);
    await sendUsageAlerts(services());
    expect(await database.db.query("select 1 from booking.notification_outbox where template = 'esim-low-data-v1'")).toHaveLength(0);
  });

  it("is not counted on for reminders when it only names the country", async () => {
    const product = await plan();
    const unit = await esim(product);
    await as("ann").send("PUT", `/esims/mine/${unit}/alerts`, { lowData: true, ending: false });
    await topUp(unit, await sell(database.db, now, ["DE"], { roaming: ["FR"], prices: { AUD: 3000 } }));
    await deliverEsims(services());
    await report(await iccidOf(unit), product.sku, `a-${await iccidOf(unit)}`, 5e8);
    await sendUsageAlerts(services());
    expect(await database.db.query("select 1 from booking.notification_outbox where template = 'esim-low-data-v1'")).toHaveLength(1);
  });

  it.each([["the same countries and more", ["FR", "DE"], false, 0], ["another country", ["DE"], false, 1], ["the same country, but was refunded", ["FR"], true, 1]])(
    "is counted on for reminders when it covers %s", async (_, places, isRefunded, emails) => {
      const product = await plan();
      const unit = await esim(product);
      await as("ann").send("PUT", `/esims/mine/${unit}/alerts`, { lowData: true, ending: false });
      const { units: [{ id }] } = await topUp(unit, await plan({}, places));
      await deliverEsims(services());
      expect(await reasonOf(id)).toEqual({ status: "Delivered", reason: null });
      if (isRefunded) expect(await refundByStaff(services(), id, 3000, { id: randomUUID(), reason: "x", by: "staff-1" })).toBeNull();
      await report(await iccidOf(unit), product.sku, `a-${await iccidOf(unit)}`, 5e8);
      await sendUsageAlerts(services());
      expect(await database.db.query("select 1 from booking.notification_outbox where template = 'esim-low-data-v1'")).toHaveLength(emails);
    });

  it("leaves a top-up that went to another eSIM to staff", async () => {
    const product = await plan();
    const unit = await esim(product);
    const { units: [{ id }] } = await topUp(unit, product);
    vi.spyOn(supplier, "buy").mockImplementation(async (sku) => supplier.add(sku));
    await deliverEsims(services());
    expect(await reasonOf(id)).toEqual({ status: "Held", reason: "esim_topped_up_elsewhere" });
  });

  it("keeps the use of each plan apart, also when they are the same", async () => {
    const product = await plan();
    const unit = await esim(product);
    const iccid = await iccidOf(unit);
    expect((await as("ann").send("PUT", `/esims/mine/${unit}/alerts`, { lowData: true, ending: false })).status).toBeLessThan(300);
    const { units: [{ id: added }] } = await topUp(unit, product);
    await deliverEsims(services());
    await report(iccid, product.sku, `a-${iccid}`, 5e8);
    let [one] = await list();
    expect(one).toMatchObject({ state: "Active", usage: { leftMegabytes: 500 }, topUps: [{ state: "Ready" }], alerts: { lowData: true, ending: false } });
    // The next plan is there already, so nobody is told that this one is running out.
    await sendUsageAlerts(services());
    expect(await database.db.query("select 1 from booking.notification_outbox")).toHaveLength(0);
    await report(iccid, product.sku, `a-${iccid}`, 0);
    await report(iccid, product.sku, "go-2-0", 9e8);
    [one] = await list();
    expect(one).toMatchObject({ state: "Active", usage: { leftMegabytes: 0 }, topUps: [{ unit: { id: added }, state: "Active", usage: { leftMegabytes: 900 } }] });
    await sendUsageAlerts(services());
    expect(await database.db.query("select unit_id as id from esim.usage_alerts where sent_at is not null and unit_id = $1", [added])).toEqual([{ id: added }]);
    // Somebody looks: both are read at once.
    supplier.plans[iccid] = { state: "depleted", initialBytes: 5e9, remainingBytes: 0 };
    supplier.added[iccid]![0] = { ...supplier.added[iccid]![0]!, state: "active", initialBytes: 5e9, remainingBytes: 4e8 };
    later(hour);
    expect((await as("ann").send("GET", `/esims/mine/${unit}`)).body).toMatchObject({ state: "Active", usage: { leftMegabytes: 0 }, topUps: [{ state: "Active", usage: { leftMegabytes: 400 } }] });
  });
});
