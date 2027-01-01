import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { accountIdOf, pricesAt, saveCosts, saveItems } from "../src/esim/catalogue.ts";
import type { Item } from "../src/esim/items.ts";
import { cancelPrices, listPeriods, priceChanges, priceListAt, previewPrices, type PricePreview, type Proposal, proposalProblem, publishPrices, type Publishing } from "../src/esim/prices.ts";
import type { Services } from "../src/lib/api.ts";
import { useDatabase } from "./harness.ts";

describe("eSIM price lists", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  const after = (hours: number) => new Date(start.getTime() + hours * 3_600_000);
  let now: Date;
  let services: Pick<Services, "db" | "now">;
  let ids: Record<string, string>;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists, esim.price_drafts cascade");
    now = start;
    services = { db: database.db, now: () => now };
    const account = await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Test" }, start);
    const item = (sku: string, ...places: [code: string, region: string | null][]): Item => ({
      sku, name: sku, description: null, groups: [], family: null, tier: null, profile: null, validityDays: null, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null, allowances: [], hasRoaming: false, translations: [],
      countries: places.map(([code, region]) => ({ code, kind: "Base", name: code, region, networks: null })),
    });
    const saved = await database.db.transaction((tx) => saveItems(tx, account, [item("au", ["AU", "Oceania"]), item("fr", ["FR", "Europe"]), item("world", ["AU", "Oceania"], ["FR", "Europe"]), item("plain", ["MT", null])], { source: "SupplierApi", createdBy: null, at: start }));
    ids = Object.fromEntries([...saved].map(([sku, { productId }]) => [sku, productId]));
  });

  type Prices = Record<string, number>;
  /** Written as "au AUD": 900. */
  const draft = async (prices: Prices) => {
    const id = randomUUID();
    await database.db.run("insert into esim.price_drafts (id, name, created_by, created_at) values ($1, 'Draft', 'staff-1', $2)", [id, now]);
    for (const [name, amount] of Object.entries(prices)) await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) values ($1, $2, $3, $4)", [id, ids[name.split(" ")[0]!], name.split(" ")[1], amount]);
    return id;
  };
  const from = async (prices: Prices, change: Partial<Extract<Proposal, { draftId: string }>> = {}): Promise<Proposal> => ({ draftId: await draft(prices), mode: "Replace", currencies: null, regions: null, ...change });
  const look = async (proposal: Proposal) => { const found = await previewPrices(services, proposal); if (typeof found === "string") throw new Error(found); return found; };
  const send = (proposal: Proposal, { key }: PricePreview, change: Partial<Publishing> = {}) =>
    publishPrices(services, "staff-2", proposal, { requestId: randomUUID(), key, startsAt: null, reason: "Test", acceptsRemovals: true, acceptsBreaches: true, ...change });
  const put = async (proposal: Proposal, change: Partial<Publishing> = {}) => {
    const done = await send(proposal, await look(proposal), change);
    if (typeof done === "string") throw new Error(done);
    return done;
  };
  const current = async (at = now): Promise<Prices> => Object.fromEntries((await database.db.query<{ sku: string; currency: string; amount: number }>(
    "select p.sku, i.currency, i.amount_minor as amount from esim.prices_at($1) i join esim.products p on p.id = i.product_id order by 1, 2", [at])).map(({ sku, currency, amount }) => [`${sku} ${currency}`, amount]));
  const first = { "au AUD": 900, "au JPY": 880, "fr AUD": 1100, "world AUD": 3000 };

  it.each([
    ["Replace", {}, { "au AUD": 950, "plain AUD": 500 }, { added: 1, removed: 3, changed: 1, unchanged: 0, leftOut: 0, total: 2 }],
    ["Merge", {}, { ...first, "au AUD": 950, "plain AUD": 500 }, { added: 1, removed: 0, changed: 1, unchanged: 3, leftOut: 0, total: 5 }],
    ["InsertOnly", {}, { ...first, "plain AUD": 500 }, { added: 1, removed: 0, changed: 0, unchanged: 4, leftOut: 1, total: 5 }],
    ["Scope", { currencies: ["AUD"] }, { "au AUD": 950, "au JPY": 880, "plain AUD": 500 }, { added: 1, removed: 2, changed: 1, unchanged: 1, leftOut: 0, total: 3 }],
    // A price for the world and one without a region are in no region.
    ["Scope", { regions: ["Oceania"] }, { "au AUD": 950, "fr AUD": 1100, "world AUD": 3000 }, { added: 0, removed: 1, changed: 1, unchanged: 2, leftOut: 1, total: 3 }],
    ["Scope", { regions: ["Europe"], currencies: ["AUD"] }, { "au AUD": 900, "au JPY": 880, "world AUD": 3000 }, { added: 0, removed: 1, changed: 0, unchanged: 3, leftOut: 2, total: 3 }],
  ] as const)("keep what a draft does not reach: %s %j", async (mode, scope, expected, counts) => {
    await put(await from(first));
    const proposal = await from({ "au AUD": 950, "plain AUD": 500 }, { mode, ...scope as object });
    expect(await look(proposal)).toMatchObject(counts);
    expect(await current()).toEqual(first);
    now = after(1);
    await put(proposal);
    expect(await current()).toEqual(expected);
    expect(await current(start)).toEqual(first);
  });

  it("show each difference, and need a yes to what goes away and to what earns nothing", async () => {
    await put(await from(first));
    await saveCosts(database.db, [{ productId: ids.au!, currency: "AUD", amount: 9.5 }, { productId: ids.au!, currency: "JPY", amount: 870 }, { productId: ids.fr!, currency: "USD", amount: 50 }], { source: "Staff", createdBy: "staff-1", at: now });
    const proposal = await from({ "au AUD": 950, "au JPY": 871, "fr AUD": 1100 });
    const preview = await look(proposal);
    // Sold at what it costs. The cost in USD says nothing about a price in AUD.
    expect(preview).toMatchObject({ breaches: 1, uncompared: 1, removed: 1, changed: 2 });
    expect(await priceChanges(database.db, preview, proposal, "breaches", 0, 9)).toMatchObject([{ sku: "au", currency: "AUD", before: 900, after: 950, cost: 9.5 }]);
    expect(await priceChanges(database.db, preview, proposal, "removed", 0, 9)).toMatchObject([{ sku: "world", before: 3000, after: null }]);
    expect(await send(proposal, preview, { acceptsRemovals: false })).toBe("removals_not_accepted");
    expect(await send(proposal, preview, { acceptsBreaches: false })).toBe("breaches_not_accepted");
    expect(await send(proposal, preview, { reason: " " })).toBe("reason_invalid");
    expect(await current()).toEqual(first);
    await send(proposal, preview);
    expect((await listPeriods(database.db, 0, 9))[0]).toMatchObject({ removed: 1, breaches: 1, source: "Draft", createdBy: "staff-2", reason: "Test", prices: 3, endsAt: null });
  });

  it("stop when anything changed after the preview", async () => {
    await put(await from(first));
    const proposal = await from({ "au AUD": 950 }, { mode: "Merge" });
    const preview = await look(proposal);
    await saveCosts(database.db, [{ productId: ids.au!, currency: "AUD", amount: 20 }], { source: "Staff", createdBy: "staff-1", at: now });
    expect(await send(proposal, preview)).toBe("prices_changed");
    const again = await look(proposal);
    await put(await from({ "fr AUD": 1 }, { mode: "Merge" }));
    expect(await send(proposal, again)).toBe("prices_changed");
  });

  it("let one of many at the same moment win, and take the same request once", async () => {
    await put(await from(first));
    const proposals = await Promise.all([1, 2, 3, 4, 5].map((amount) => from({ "au AUD": amount }, { mode: "Merge" })));
    const previews = await Promise.all(proposals.map(look));
    const done = await Promise.all(proposals.map((proposal, index) => send(proposal, previews[index]!)));
    expect(done.filter((one) => typeof one !== "string")).toHaveLength(1);
    expect(done.filter((one) => one === "prices_changed")).toHaveLength(4);
    const proposal = await from({ "au AUD": 77 }, { mode: "Merge" });
    const [preview, requestId] = [await look(proposal), randomUUID()];
    const same = await Promise.all([1, 2, 3].map(() => send(proposal, preview, { requestId })));
    expect(new Set(same.map((one) => JSON.stringify(one))).size).toBe(1);
    expect(await listPeriods(database.db, 0, 9)).toHaveLength(3);
  });

  it("leave nothing behind when publishing fails", async () => {
    await put(await from(first));
    const proposal = await from({ "au AUD": 950 });
    const preview = await look(proposal);
    const broken = { ...services, db: { ...database.db, transaction: (work: any) => database.db.transaction((tx) => work({ ...tx, one: (sql: string, values: unknown[]) => {
      if (sql.includes("insert into esim.price_list_activations")) throw new Error("connection lost");
      return tx.one(sql, values);
    } })) } } as typeof services;
    await expect(publishPrices(broken, "staff-2", proposal, { requestId: randomUUID(), key: preview.key, startsAt: null, reason: "x", acceptsRemovals: true, acceptsBreaches: true })).rejects.toThrow("connection lost");
    expect(await current()).toEqual(first);
    expect(await database.db.one("select count(*) as count from esim.price_lists")).toEqual({ count: 1 });
  });

  it("start later, one at a time, unless cancelled before", async () => {
    await put(await from(first));
    const next = await from({ "au AUD": 950 });
    expect(await send(next, await look(next), { startsAt: now })).toBe("start_passed");
    const planned = await put(next, { startsAt: after(5) });
    const other = await from({ "au AUD": 1 });
    expect(await send(other, await look(other))).toBe("prices_scheduled");
    expect(await current()).toEqual(first);
    expect([await current(after(4.99)), await current(after(5))]).toEqual([first, { "au AUD": 950 }]);
    expect(await cancelPrices(services, "staff-3", planned.id, "")).toBe("reason_invalid");
    expect(await cancelPrices(services, "staff-3", planned.id, "Not yet")).toBeNull();
    expect(await cancelPrices(services, "staff-3", planned.id, "Not yet")).toBe("prices_not_scheduled");
    expect(await current(after(5))).toEqual(first);
    const again = await put(next, { startsAt: after(6) });
    now = after(6);
    expect(await cancelPrices(services, "staff-3", again.id, "Too late")).toBe("prices_not_scheduled");
    expect(await current()).toEqual({ "au AUD": 950 });
    expect((await listPeriods(database.db, 0, 9)).map(({ isCancelled, startsAt, endsAt }) => [isCancelled, startsAt, endsAt])).toEqual([[false, after(6), null], [true, after(5), null], [false, start, after(6)]]);
  });

  it("go back to an older list, with a period for each time that it counted", async () => {
    const old = await put(await from(first));
    now = after(1);
    await put(await from({ "au AUD": 950, "plain AUD": 1 }));
    now = after(2);
    expect(await look({ listId: old.listId })).toMatchObject({ added: 3, removed: 1, changed: 1 });
    expect(await send({ listId: old.listId }, await look({ listId: old.listId }), { acceptsRemovals: false })).toBe("removals_not_accepted");
    expect(await put({ listId: old.listId })).toMatchObject({ listId: old.listId });
    expect([await current(after(0.5)), await current(after(1.5)), await current(after(3))]).toEqual([first, { "au AUD": 950, "plain AUD": 1 }, first]);
    expect((await listPeriods(database.db, 0, 9)).filter(({ listId }) => listId === old.listId).map(({ startsAt, endsAt }) => [startsAt, endsAt])).toEqual([[after(2), null], [start, after(1)]]);
    expect(await send({ listId: old.listId }, await look({ listId: old.listId }))).toBe("prices_same");
    expect(await previewPrices(services, { listId: 999_999 })).toBe("prices_not_found");
  });

  it("count in order even when they are made in the same instant", async () => {
    await put(await from(first));
    await put(await from({ "au AUD": 1 }));
    await put(await from({ "au AUD": 2 }));
    expect(await current(after(1))).toEqual({ "au AUD": 2 });
    expect((await listPeriods(database.db, 0, 9)).every(({ startsAt, endsAt }) => endsAt === null || endsAt > startsAt)).toBe(true);
  });

  it("have no price in a currency that was not given one, whatever a cost does", async () => {
    await put(await from(first));
    expect(await pricesAt(database.db, [ids.fr!], "JPY", now)).toEqual([]);
    await saveCosts(database.db, [{ productId: ids.fr!, currency: "AUD", amount: 99 }, { productId: ids.fr!, currency: "JPY", amount: 1 }], { source: "SupplierApi", createdBy: null, at: now });
    expect(await current(after(1))).toEqual(first);
    expect(await priceListAt(database.db, after(-1))).toBeNull();
  });

  it("refuse a scope that makes no sense, and a list without prices", async () => {
    const of = (change: object) => proposalProblem({ draftId: "x", mode: "Scope", currencies: null, regions: null, ...change } as Proposal);
    expect([of({}), of({ currencies: [] }), of({ currencies: ["XXQ"] }), of({ currencies: ["AUD"] }), of({ mode: "Merge", regions: ["Europe"] }), of({ mode: "Merge" })]).toEqual(["scope_required", "scope_required", "scope_invalid", null, "scope_not_needed", null]);
    const nothing = await from({});
    expect(await send(nothing, await look(nothing))).toBe("prices_none");
  });

  it("publish 50,000 prices in a few seconds", async () => {
    await put(await from(first));
    const id = await draft({});
    await database.db.run(`insert into esim.products (id, account_id, sku, created_at) select gen_random_uuid(), (select min(id) from esim.supplier_accounts), 'many' || n, $1 from generate_series(1, 5000) n`, [start]);
    await database.db.run(`insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) select $1, p.id, c, 500 from esim.products p, unnest(array['AUD','USD','EUR','GBP','JPY','NZD','CAD','SGD','CHF','SEK']) c where p.sku like 'many%'`, [id]);
    await database.db.run("insert into esim.wholesale_prices (product_id, currency, amount, source, observed_at) select id, 'USD', 1, 'Staff', $1 from esim.products", [start]);
    await database.db.run("insert into fx.rates (currency, per_eur, source, as_of, created_at) select code, 2, 'ECB', $1::timestamptz::date, $1 from fx.currencies where code in ('AUD','USD','GBP','JPY','NZD','CAD','SGD','CHF','SEK')", [start]);
    await put({ draftId: id, mode: "Merge", currencies: null, regions: null });
    expect(Object.keys(await current(after(1)))).toHaveLength(50_004);
  }, 30_000);

  it("are refused when the cost that staff saw has changed, also when it was above the price before", async () => {
    const cost = (amount: number) => saveCosts(database.db, [{ productId: ids.au!, currency: "AUD", amount }], { source: "Staff", createdBy: "x", at: now });
    await cost(11);
    const proposal = await from({ "au AUD": 1000 });
    const seen = await look(proposal);
    now = after(1);
    await cost(20);
    expect(await send(proposal, seen)).toBe("prices_changed");
    expect(await send(proposal, await look(proposal))).toMatchObject({ id: expect.any(Number) });
  });

  it("wait for an import that is changing products, and then compare again", async () => {
    await put(await from(first));
    const proposal = await from({ "au AUD": 950 }, { mode: "Scope", regions: ["Europe"] });
    await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) values ($1, $2, 'AUD', 1200)", [(proposal as { draftId: string }).draftId, ids.fr]);
    const seen = await look(proposal);
    const order: string[] = [];
    let isHeld: () => void;
    const held = new Promise<void>((resolve) => { isHeld = resolve; });
    const importing = database.db.transaction(async (tx) => {
      const { id } = (await tx.one<{ id: number }>("select id from esim.supplier_accounts for no key update"))!;
      isHeld();
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Now only Europe has it, so the draft would take its price away.
      const item = { sku: "world", name: "world", description: null, groups: [], family: null, tier: null, profile: null, validityDays: null, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null, allowances: [], hasRoaming: false, translations: [], countries: [{ code: "FR", kind: "Base" as const, name: "FR", region: "Europe", networks: null }] };
      await saveItems(tx, id, [item], { source: "Staff", createdBy: "x", at: now });
      order.push("imported");
    });
    await held;
    const done = send(proposal, seen, { acceptsRemovals: false }).then((result) => { order.push("published"); return result; });
    expect(await done).toBe("prices_changed");
    await importing;
    expect(order).toEqual(["imported", "published"]);
    expect(await current()).toEqual(first);
  });
});
