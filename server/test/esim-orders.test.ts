import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { sweepRetention } from "../src/retention/sweep.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { clearShop, country, data, sell } from "./esim-shop.ts";
import { MemoryFiles } from "./files.ts";
import { testClient, useDatabase } from "./harness.ts";
import { described, expectSchema, schemas } from "./openapi.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

describe("eSIM quotes and orders", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  beforeEach(async () => {
    now = start;
    await database.db.run("truncate esim.orders, esim.quotes, booking.checkout_sessions, consumer.customers cascade");
    await clearShop(database.db);
    supplier = new FakeEsimGo();
    await trustSupplier(database.db, start);
    await database.db.run("truncate fx.rates");
    for (const subject of ["ann", "bo"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
    }
  });
  const client = (subject: string | null = "ann", change: object = {}) => testClient(database.db, { now: () => now, esims: supplier.settings, ...change }).as(subject);
  const rate = (currency: string, perEur: number) => database.db.run("insert into fx.rates (currency, per_eur, source, as_of, created_at) values ($1, $2, 'ECB', '2027-01-31', $3)", [currency, perEur, later(-60)]);
  type Sold = Awaited<ReturnType<typeof sell>>;
  const plan = ({ productId, versionId }: Sold, change: object = {}) => ({ planId: productId, versionId, ...change });
  const quote = (devices: object[], change: object = {}, key: string = randomUUID(), subject = "ann") => client(subject).send("POST", "/esims/quotes", { currency: "AUD", devices, ...change }, { "idempotency-key": key });
  const order = (quoteId: string, total: number, subject = "ann") => client(subject).send("POST", "/esims/orders", { quoteId, total, devicesAreReady: true });
  const count = async (table: string) => (await database.db.one<{ count: number }>(`select count(*) as count from ${table}`))!.count;

  it("have one unit for each plan on each device", async () => {
    const [france, italy] = [await sell(database.db, start, ["FR"], { prices: { AUD: 1250 } }), await sell(database.db, start, ["IT", "FR"], { prices: { AUD: 999 } })];
    const made = await quote([{ count: 2, plans: [plan(france, { places: ["FR"], from: "2027-03-01", to: "2027-03-03" }), plan(italy, { places: ["IT"] })] }, { count: 1, plans: [plan(italy)] }]);
    expect(made).toMatchObject({ status: 201, body: { currency: "AUD", total: 54.97, orderId: null, checkoutId: null, createdAt: start.toISOString(), expiresAt: later(15).toISOString() } });
    expect(made.body.units.map(({ number, device, planId, amount, places, from }: Record<string, unknown>) => [number, device, planId, amount, places, from])).toEqual([
      [1, 1, france.productId, 12.5, ["FR"], "2027-03-01"], [2, 1, italy.productId, 9.99, ["IT"], null], [3, 2, france.productId, 12.5, ["FR"], "2027-03-01"], [4, 2, italy.productId, 9.99, ["IT"], null],
      [5, 3, italy.productId, 9.99, [], null]]);
    expect((await client().send("GET", `/esims/quotes/${made.body.id}`)).body).toEqual(made.body);
    const placed = await order(made.body.id, 54.97);
    expect(placed).toMatchObject({ status: 201, body: { reference: expect.stringMatching(/^RTGE-[A-Z0-9]{8}$/), status: "AwaitingPayment", total: 54.97, payUntil: later(30).toISOString() } });
    expect(placed.body.units.map(({ number, money, pointsValue, points }: Record<string, unknown>) => [number, money, pointsValue, points])).toEqual([[1, 12.5, 0, 0], [2, 9.99, 0, 0], [3, 12.5, 0, 0], [4, 9.99, 0, 0], [5, 9.99, 0, 0]]);
    expect((await client().send("GET", `/esims/orders/${placed.body.id}`)).body).toEqual(placed.body);
    expect((await client().send("GET", "/esims/orders")).body).toEqual({ orders: [placed.body] });
    expect((await client().send("GET", `/esims/quotes/${made.body.id}`)).body.orderId).toBe(placed.body.id);
  });

  it("say where a plan only roams, as the search does", async () => {
    const roaming = { ...data, usedIn: "Roaming" as const };
    const mixed = await sell(database.db, start, ["FR"], { roaming: ["GB"], allowances: [data, roaming] });
    const abroad = await sell(database.db, start, ["IT"], { roaming: ["MT"], allowances: [roaming] });
    const made = await quote([{ count: 1, plans: [plan(mixed, { places: ["FR", "GB"] }), plan(abroad, { places: ["MT"] }), plan(mixed)] }]);
    expect(made.body.units.map(({ places, roamingPlaces }: Record<string, unknown>) => [places, roamingPlaces])).toEqual([[["FR", "GB"], ["GB"]], [["MT"], ["MT"]], [[], []]]);
    const found = (await client().send("GET", "/esims/plans?currency=AUD&place=GB")).body.plans.find(({ id }: { id: string }) => id === mixed.productId);
    expect(found.roamingPlaces).toEqual(["GB"]);
    expect((await order(made.body.id, made.body.total)).body.units.map(({ roamingPlaces }: Record<string, unknown>) => roamingPlaces)).toEqual([["GB"], ["MT"], []]);
  });

  it("keep what it cost us and the rates, and never tell customers", async () => {
    await rate("AUD", 1.6);
    await rate("USD", 1.2);
    const sold = await sell(database.db, start, ["FR"], { prices: { USD: 1000 } });
    const unknown = await sell(database.db, start, ["FR"], { prices: { USD: 500 } });
    await database.db.run("insert into esim.wholesale_prices (product_id, currency, amount, source, created_by, observed_at) values ($1, 'EUR', 3, 'Staff', 'x', $2)", [sold.productId, start]);
    const made = await quote([{ count: 1, plans: [plan(sold), plan(unknown)] }], { currency: "USD" });
    expect(made.status).toBe(201);
    // Afterwards it costs more and the rate is another.
    now = later(5);
    await database.db.run("insert into esim.wholesale_prices (product_id, currency, amount, source, created_by, observed_at) values ($1, 'EUR', 30, 'Staff', 'x', $2)", [sold.productId, now]);
    supplier.prices[sold.sku] = 10;
    const placed = await order(made.body.id, 15);
    expect(placed.status).toBe(201);
    expect(await database.db.query("select number, cost, cost_currency, cost_converted, cost_as_of from esim.quote_units order by number")).toEqual([
      { number: 1, cost: 3, cost_currency: "EUR", cost_converted: 3.6, cost_as_of: "2027-01-31" }, { number: 2, cost: null, cost_currency: null, cost_converted: null, cost_as_of: null }]);
    expect(await database.db.one("select round(aud_rate, 6) as rate, aud_rate_as_of, total_aud from esim.quotes")).toEqual({ rate: 1.333333, aud_rate_as_of: "2027-01-31", total_aud: 20 });
    expect(JSON.stringify([made.body, placed.body])).not.toMatch(/cost|margin|rate|aud|sku|list|p_\d/i);
  });

  it("are made once, however often they are asked for", async () => {
    const sold = await sell(database.db, start, ["FR"]);
    const key = randomUUID();
    const devices = [{ count: 1, plans: [plan(sold)] }];
    const quotes = await Promise.all([1, 2, 3].map(() => quote(devices, {}, key)));
    expect(new Set(quotes.map(({ body }) => body.id)).size).toBe(1);
    expect(quotes.map(({ status }) => status).sort()).toEqual([200, 200, 201]);
    // Another number of devices is another quote, which needs a key of its own.
    expect(await quote([{ count: 2, plans: [plan(sold)] }], {}, key)).toMatchObject({ status: 409, body: { code: "idempotency_conflict" } });
    expect((await quote([{ count: 2, plans: [plan(sold)] }])).body).toMatchObject({ total: 10 });
    expect((await quote(devices, {}, key, "bo")).body.id).not.toBe(quotes[0]!.body.id);
    const orders = await Promise.all([1, 2, 3].map(() => order(quotes[0]!.body.id, 5)));
    expect(new Set(orders.map(({ body }) => body.id)).size).toBe(1);
    expect(orders.map(({ status }) => status).sort()).toEqual([200, 200, 201]);
    now = later(100);
    expect((await order(quotes[0]!.body.id, 5)).status).toBe(200);
    expect([await count("esim.orders"), await count("esim.order_units")]).toEqual([1, 1]);
  });

  it("keep their price until they end, whatever the price lists say meanwhile", async () => {
    const sold = await sell(database.db, start, ["FR"]);
    const devices = [{ count: 1, plans: [plan(sold)] }];
    const [first, second] = [await quote(devices), await quote(devices)];
    now = later(5);
    const list = (await database.db.one<{ id: number }>("insert into esim.price_lists (request_id, mode, reason, created_by, created_at) values (gen_random_uuid(), 'Replace', 'x', 'x', $1) returning id", [now]))!.id;
    await database.db.run("insert into esim.price_list_items (list_id, product_id, currency, amount_minor) values ($1, $2, 'AUD', 700)", [list, sold.productId]);
    await database.db.run("insert into esim.price_list_activations (request_id, list_id, starts_at, reason, created_by, created_at) values (gen_random_uuid(), $1, $2, 'x', 'x', $2)", [list, now]);
    expect(await quote(devices)).toMatchObject({ status: 201, body: { total: 7 } });
    now = later(14);
    for (const total of [7, 4.99]) expect(await order(first.body.id, total)).toMatchObject({ status: 409, body: { code: "total_mismatch" } });
    expect(await order(first.body.id, 5)).toMatchObject({ status: 201, body: { total: 5 } });
    now = later(15);
    expect(await order(second.body.id, 5)).toMatchObject({ status: 409, body: { code: "quote_expired" } });
  });

  it("keep their price when a new price list leaves the plan out", async () => {
    const sold = await sell(database.db, start, ["FR"]);
    const other = await sell(database.db, start, ["IT"]);
    const devices = [{ count: 1, plans: [plan(sold)] }];
    const [first, second] = [await quote(devices), await quote(devices)];
    now = later(5);
    const list = (await database.db.one<{ id: number }>("insert into esim.price_lists (request_id, mode, reason, created_by, created_at) values (gen_random_uuid(), 'Replace', 'x', 'x', $1) returning id", [now]))!.id;
    await database.db.run("insert into esim.price_list_items (list_id, product_id, currency, amount_minor) values ($1, $2, 'AUD', 700)", [list, other.productId]);
    await database.db.run("insert into esim.price_list_activations (request_id, list_id, starts_at, reason, created_by, created_at) values (gen_random_uuid(), $1, $2, 'x', 'x', $2)", [list, now]);
    // It is not offered any more, but what was offered stands.
    expect(await quote(devices)).toMatchObject({ status: 409, body: { code: "plan_unavailable" } });
    expect(await order(first.body.id, 5)).toMatchObject({ status: 201, body: { total: 5 } });
    // Stopping it is something else.
    await database.db.run("insert into esim.sales_stops (product_id, is_stopped, reason, created_by, created_at) values ($1, true, 'x', 'x', $2)", [sold.productId, now]);
    expect(await order(second.body.id, 5)).toMatchObject({ status: 409, body: { code: "plan_unavailable" } });
  });

  it("are refused for what is not for sale, or is no longer what was seen", async () => {
    const [sold, other, yen] = [await sell(database.db, start, ["FR"]), await sell(database.db, start, ["IT"]), await sell(database.db, start, ["FR"], { prices: { JPY: 100 } })];
    const tiny = await sell(database.db, start, ["FR"], { prices: { AUD: 49 } });
    const code = async (answer: ReturnType<typeof quote>) => { const { status, body } = await answer; return [status, body.code]; };
    const one = (each: object) => [{ count: 1, plans: [each] }];
    expect(await code(quote(one(plan(yen))))).toEqual([409, "plan_unavailable"]);
    expect(await code(quote(one({ planId: randomUUID(), versionId: 1 })))).toEqual([409, "plan_unavailable"]);
    expect(await code(quote([{ count: 1, plans: [plan(sold), plan(yen)] }]))).toEqual([409, "plan_unavailable"]);
    expect(await code(quote(one({ ...plan(sold), versionId: other.versionId })))).toEqual([409, "plan_changed"]);
    expect(await code(quote(one(plan(sold, { places: ["FR", "IT"] }))))).toEqual([400, "place_not_covered"]);
    expect(await code(quote(one(plan(tiny))))).toEqual([409, "amount_not_payable"]);
    expect((await quote([{ count: 2, plans: [plan(tiny)] }])).status).toBe(201);
    for (const currency of ["XXX", "KWD"]) expect(await code(quote(one(plan(sold)), { currency }))).toEqual([400, "currency_invalid"]);
    // Without a rate nobody could say what it is in AUD.
    expect(await code(quote(one(plan(yen)), { currency: "JPY" }))).toEqual([409, "currency_unavailable"]);
    await rate("AUD", 1);
    await rate("JPY", 300);
    expect(await code(quote(one(plan(yen)), { currency: "JPY" }))).toEqual([409, "amount_not_payable"]);
    for (const wrong of [
      { devices: [] }, { devices: [{ count: 0, plans: [plan(sold)] }] }, { devices: [{ count: 51, plans: [plan(sold)] }] }, { devices: [{ count: 26, plans: [plan(sold), plan(sold)] }] }, { devices: one(plan(sold, { amount: 1 })) },
      { devices: one(plan(sold, { from: "2027-03-01" })) }, { devices: one(plan(sold, { from: "2027-03-02", to: "2027-03-01" })) }, { devices: one(plan(sold, { from: "2027-02-30", to: "2027-03-01" })) }, { devices: one(plan(sold)), total: 1 },
    ]) expect((await client().send("POST", "/esims/quotes", { currency: "AUD", ...wrong }, { "idempotency-key": "k" })).status, JSON.stringify(wrong)).toBe(400);
    expect(await client().send("POST", "/esims/quotes", { currency: "AUD", devices: one(plan(sold)) })).toMatchObject({ status: 400, body: { code: "idempotency_key_required" } });

    const waiting = await Promise.all([quote(one(plan(sold))), quote(one(plan(other)))]);
    now = later(1);
    await database.db.run("insert into esim.sales_stops (product_id, is_stopped, reason, created_by, created_at) values ($1, true, 'x', 'x', $2)", [sold.productId, now]);
    expect(await code(order(waiting[0].body.id, 5))).toEqual([409, "plan_unavailable"]);
    const { saveItems, publish } = await import("../src/esim/catalogue.ts");
    const account = (await database.db.one<{ id: number }>("select id from esim.supplier_accounts"))!.id;
    const changed = (await saveItems(database.db, account, [{
      sku: other.sku, name: "Changed", description: null, groups: [], family: null, tier: null, profile: null, validityDays: 3, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null,
      allowances: [data], countries: [country("IT")], hasRoaming: false, translations: [] }], { source: "Staff", createdBy: "x", at: now })).get(other.sku)!;
    await publish(database.db, [{ productId: other.productId, versionId: changed.versionId }], { startsAt: now, reason: "x", createdBy: "x", at: now });
    expect(await code(order(waiting[1].body.id, 5))).toEqual([409, "plan_changed"]);
    // The quote still says what was offered.
    expect((await client().send("GET", `/esims/quotes/${waiting[1].body.id}`)).body.units[0]).toMatchObject({ validityDays: 7 });
    expect(await count("esim.orders")).toBe(0);
  });

  it("belong to one customer, who has confirmed the devices", async () => {
    const sold = await sell(database.db, start, ["FR"]);
    const devices = [{ count: 1, plans: [plan(sold)] }];
    const made = await quote(devices);
    const placed = await order(made.body.id, 5);
    expect(await client("bo").send("GET", `/esims/quotes/${made.body.id}`)).toMatchObject({ status: 404, body: { code: "quote_not_found" } });
    expect(await order(made.body.id, 5, "bo")).toMatchObject({ status: 404, body: { code: "quote_not_found" } });
    expect(await client("bo").send("GET", `/esims/orders/${placed.body.id}`)).toMatchObject({ status: 404, body: { code: "order_not_found" } });
    expect((await client("bo").send("GET", "/esims/orders")).body).toEqual({ orders: [] });
    for (const devicesAreReady of [false, undefined]) expect((await client().send("POST", "/esims/orders", { quoteId: made.body.id, total: 5, devicesAreReady })).status).toBe(400);
    expect(await client("nobody").send("GET", "/esims/orders")).toMatchObject({ status: 409, body: { code: "profile_required" } });
    for (const path of ["orders", `orders/${placed.body.id}`, `quotes/${made.body.id}`]) {
      expect((await client(null).send("GET", `/esims/${path}`)).status, path).toBe(401);
      expect(await client("ann", { esimsEnabled: false }).send("GET", `/esims/${path}`), path).toMatchObject({ status: 404, body: { code: "esims_off" } });
    }

    const trip = randomUUID();
    await database.db.run(
      `insert into booking.checkout_sessions (id, customer_id, trip_id, status, customer_locale, notification_time_zone_id, created_at, updated_at, expires_at)
       select $1, id, $1, 'AwaitingAcceptance', 'en-AU', 'Australia/Sydney', $2, $2, $2 from consumer.customers where subject = 'ann'`, [trip, start]);
    await database.db.run("insert into consumer.trips (id, customer_id, title, status, created_at, updated_at) select $1, id, 'Paris', 'Planning', $2, $2 from consumer.customers where subject = 'ann'", [trip, start]);
    const ofTrip = await quote([{ count: 1, plans: [plan(sold, { places: ["FR"], from: "2027-03-01", to: "2027-03-02" })] }], { checkoutId: trip, tripId: trip });
    const orderOfTrip = await order(ofTrip.body.id, 5);
    expect(orderOfTrip.body.checkoutId).toBe(trip);
    expect(await quote(devices, { checkoutId: trip }, randomUUID(), "bo")).toMatchObject({ status: 404, body: { code: "checkout_not_found" } });

    const full = await sell(database.db, start, ["FR"], {
      roaming: ["GB"], family: "Plus", activation: "OnFirstUse", highSpeed: { megabytes: 1000, per: "24 hours" }, throttleKbps: 512, hotspot: true, technologies: ["4G"], allowances: [{ ...data, amount: null, isUnlimited: true }, { ...data, usedIn: "Roaming" }] });
    const away = await sell(database.db, start, ["FR"], { allowances: [{ ...data, usedIn: "Roaming", amount: null, isUnlimited: true }] });
    const bare = await sell(database.db, start, ["FR"], { validityDays: null, allowances: [] });
    const mixed = await quote([{ count: 1, plans: [plan(full, { places: ["GB"] }), plan(bare), plan(away)] }]);
    const quotes = [ofTrip, mixed, await client().send("GET", `/esims/quotes/${ofTrip.body.id}`)].map(({ body }) => body);
    // esim-top-ups.test.ts has real ones.
    const topUpOf = randomUUID();
    const week = { from: "2027-03-01", to: "2027-03-07" };
    const cruises = await Promise.all([{ line: "Line", ship: "Ship", ...week, calls: [{ port: "nice", ...week }] }, { calls: [{ place: "FR" }] }].map(async (cruise) => (await quote(devices, { cruise })).body.cruise));
    expectSchema(schemas.EsimQuote!, [...quotes, { ...ofTrip.body, topUpOf }, ...cruises.map((cruise) => ({ ...ofTrip.body, cruise }))], "quote");
    await order(mixed.body.id, 15);
    const list = (await client().send("GET", "/esims/orders")).body;
    expectSchema(described("GET", "/esims/orders").responses["200"]!.content!["application/json"]!.schema,
      // esim-deliveries.test.ts has paid ones.
      [list, ...cruises.map((cruise) => ({ ...list, orders: list.orders.map((one: any) => ({ ...one, topUpOf, cruise, units: one.units.map((unit: object) => ({ ...unit, delivery: "Ready", refund: { money: 1.5, points: 0, isComplete: false } })) })) }))], "orders");
  });

  it("cannot be changed afterwards, nor disagree with their quote", async () => {
    const sold = await sell(database.db, start, ["FR"]);
    const made = await quote([{ count: 2, plans: [plan(sold)] }]);
    const wrong = (sql: string, values: unknown[] = []) => expect(database.db.run(sql, values)).rejects.toThrow();
    const add = (units: string) => database.db.transaction(async (tx) => {
      await tx.run("insert into esim.orders (id, reference, quote_id, customer_id, locale, status, created_at, pay_until) select $1, 'X', id, customer_id, 'en-AU', 'AwaitingPayment', $2, $3 from esim.quotes", [made.body.id, start, later(1)]);
      await tx.run(`insert into esim.order_units (id, order_id, number, money_minor, points_minor, points) values ${units}`, [made.body.id]);
    });
    for (const units of ["(gen_random_uuid(), $1, 1, 500, 0, 0)", "(gen_random_uuid(), $1, 1, 500, 0, 0), (gen_random_uuid(), $1, 2, 400, 0, 0)", "(gen_random_uuid(), $1, 1, 500, 0, 0), (gen_random_uuid(), $1, 2, 400, 100, 0)"]) await expect(add(units)).rejects.toThrow();
    // Before the order too, a quote keeps all its units.
    await wrong("delete from esim.quote_units where number = 1");
    await wrong("insert into esim.quote_units select (jsonb_populate_record(u, '{\"number\": 3}')).* from esim.quote_units u where number = 1");
    await order(made.body.id, 10);
    await wrong("update esim.quotes set total_minor = 1");
    await wrong("update esim.quote_units set amount_minor = 1");
    const copy = (table: string, number: number) => `insert into esim.${table} select (jsonb_populate_record(u, jsonb_build_object('number', ${number}${table === "order_units" ? ", 'id', gen_random_uuid()" : ""}))).* from esim.${table} u where number = 1`;
    for (const table of ["quote_units", "order_units"]) await wrong(copy(table, 3));
    await wrong("update esim.orders set pay_until = pay_until + interval '1 day'");
    for (const table of ["orders", "order_units", "quotes", "quote_units"]) await wrong(`delete from esim.${table}`);
    await wrong("update esim.order_units set money_minor = 1");
  });

  it("go after 30 days when nothing was ordered", async () => {
    const sold = await sell(database.db, start, ["FR"]);
    const [kept] = [await quote([{ count: 1, plans: [plan(sold)] }]), await quote([{ count: 1, plans: [plan(sold)] }])];
    await order(kept.body.id, 5);
    const sweep = (days: number) => sweepRetention({ db: database.db, now: () => later(days * 24 * 60), files: new MemoryFiles() });
    await sweep(29);
    expect(await count("esim.quotes")).toBe(2);
    await sweep(31);
    expect(await database.db.query("select id from esim.quotes")).toEqual([{ id: kept.body.id }]);
    expect(await count("esim.quote_units")).toBe(1);
  });
});
