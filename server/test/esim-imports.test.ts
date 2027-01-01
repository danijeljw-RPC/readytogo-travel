import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { costsAt, pricesAt, publish, publishedAt, saveItems, versionsOf } from "../src/esim/catalogue.ts";
import { createEsimGoClient, perPage, readBundle } from "../src/esim/esim-go.ts";
import { approveImport, checkPrices, discardImport, findImport, lastPriceCheck, listImports, missingFrom, previewKey, rowsOf, runImports, startImport } from "../src/esim/imports.ts";
import type { Db } from "../src/lib/db.ts";
import type { Services } from "../src/lib/api.ts";
import { testServices, useDatabase } from "./harness.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const start = new Date("2027-01-10T00:00:00.000Z");
const minute = 60_000;
type Bundle = Record<string, unknown> & { name: string; price: number | null };
const bundle = (name: string, change: Partial<Bundle> = {}): Bundle => ({
  name, description: `Plan ${name}`, groups: [], countries: [{ name: "Australia", region: "Oceania", iso: "AU" }], duration: 7, price: 2, unlimited: false, dataAmount: 1000, ...change,
});

describe("eSIM imports", () => {
  const database = useDatabase();
  let services: Services;
  let now: Date;
  let stock: Bundle[];
  let organisation: Record<string, unknown>;
  let calls: string[];
  /** Answers in place of the supplier when it returns something. */
  let instead: (path: string) => Response | undefined;
  const later = (minutes: number) => { now = new Date(now.getTime() + minutes * minute); };
  const answer = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  const client = createEsimGoClient(async (url) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace("/v2.5", "");
    calls.push(path + (searchParams.has("page") ? ` ${searchParams.get("page")}` : ""));
    const other = instead(calls.at(-1)!);
    if (other) return other;
    if (path === "/organisation") return answer(organisation);
    if (path === "/catalogue") return answer(stock.slice((Number(searchParams.get("page")) - 1) * perPage, Number(searchParams.get("page")) * perPage));
    const found = stock.find(({ name }) => name === decodeURIComponent(path.replace("/catalogue/bundle/", "")));
    return found ? answer(found) : answer({ message: "not found" }, 404);
  }, "test-key");

  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists cascade");
    now = start;
    stock = [bundle("a"), bundle("b"), bundle("c")];
    organisation = { name: "Example Travel", currency: "USD" };
    calls = [];
    instead = () => undefined;
    services = { ...testServices(database.db), now: () => now, esims: { client, account: { issuer: "eSIM Go", account: "main", environment: "Test" }, readEveryHours: 0, isBuyingOn: false } };
  });
  const check = (change: Partial<{ sku: string; currency: string; expected: number }> = {}) => checkPrices(services, "staff-1", { sku: "a", currency: "USD", expected: 2, ...change });
  const run = () => runImports(services, async () => {});
  const begin = async (sku: string | null = null) => {
    const started = await startImport(services, "staff-1", sku);
    if (typeof started === "string") throw new Error(started);
    return started.id;
  };
  const read = async (sku: string | null = null) => { const id = await begin(sku); await run(); return (await findImport(database.db, id))!; };
  const approve = async (id: string) => approveImport(services, "staff-2", id, { reason: "New stock", key: await previewKey(database.db, id) });
  const load = async (sku: string | null = null) => {
    const { id } = await read(sku);
    expect(await approve(id)).toBeNull();
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Published", failure: null });
    later(61);
    return id;
  };
  const shop = async () => {
    const published = await publishedAt(database.db, now);
    const versions = await versionsOf(database.db, published.map(({ versionId }) => versionId));
    return new Map([...versions.values()].map((version) => [version.sku, version]));
  };
  const skus = async () => [...(await shop()).keys()].sort();
  const costs = async () => {
    const products = new Map((await database.db.query<{ id: string; sku: string }>("select id, sku from esim.products")).map(({ id, sku }) => [id, sku]));
    return Object.fromEntries((await costsAt(database.db, [...products.keys()], now)).map(({ productId, amount }) => [products.get(productId), amount]));
  };

  it("finds the unit of the prices from a rate that staff know, and imports nothing before", async () => {
    expect(await startImport(services, "staff-1", null)).toBe("prices_unchecked");
    expect(await check()).toMatchObject({ unit: "Major", answered: 2, expected: 2, organisation: "Example Travel" });
    stock[0]!.price = 200;
    expect(await check()).toMatchObject({ unit: "Minor" });
    await load();
    expect(await costs()).toEqual({ a: 2, b: 0.02, c: 0.02 });
    // Each of these makes what was known uncertain again.
    for (const [change, answered] of [[{ expected: 3 }, 200], [{ currency: "AUD" }, 200], [{ sku: "b", expected: 20 }, 2]] as const) {
      expect(await check(change)).toMatchObject({ unit: null, answered });
      expect(await startImport(services, "staff-1", null)).toBe("prices_unchecked");
    }
    organisation = { currency: "USD" };
    expect(await check()).toMatchObject({ unit: null });
  });

  it("reads every page, shows what would change and publishes only after approval", async () => {
    stock = Array.from({ length: perPage * 2 + 5 }, (_, index) => bundle(index === 0 ? "a" : `sku_${String(index).padStart(3, "0")}`));
    await check();
    calls = [];
    const found = await read();
    expect(calls).toEqual(["/organisation", "/catalogue 1", "/catalogue 2", "/catalogue 3", "/catalogue 4"]);
    expect(found).toMatchObject({ status: "Ready", pagesRead: 3, isComplete: true, added: 105, changed: 0, same: 0, held: 0, createdBy: "staff-1", readAt: start });
    expect(await skus()).toEqual([]);
    expect(await approve(found.id)).toBeNull();
    await run();
    expect(await skus()).toHaveLength(105);
    expect(await findImport(database.db, found.id)).toMatchObject({ status: "Published", decidedBy: "staff-2", reason: "New stock" });
    expect(await approve(found.id)).toBe("import_not_ready");
  });

  it("publishes only what changed, and says what did", async () => {
    await check();
    await load();
    const before = await shop();
    stock = [bundle("a"), bundle("b", { duration: 30 }), bundle("c", { price: 2.5 }), bundle("d")];
    const { id, ...found } = await read();
    expect(found).toMatchObject({ added: 1, changed: 1, same: 2, recosted: 1, held: 0 });
    expect((await rowsOf(database.db, id, "changed", 0, 9)).map(({ sku }) => sku)).toEqual(["b"]);
    expect(await rowsOf(database.db, id, "costs", 0, 9)).toMatchObject([{ sku: "c", lastCost: 2, cost: 2.5 }]);
    expect(await costs()).toEqual({ a: 2, b: 2, c: 2 });
    await approve(id);
    await run();
    const after = await shop();
    expect([...after.keys()].filter((sku) => after.get(sku)!.versionId !== before.get(sku)?.versionId).sort()).toEqual(["b", "d"]);
    expect(await costs()).toEqual({ a: 2, b: 2, c: 2.5, d: 2 });
  });

  it("takes nothing out of the shop, and names what is missing only after a complete reading", async () => {
    await check();
    const first = await load();
    expect(await missingFrom(database.db, first, now)).toEqual([]);
    const single = await load("b");
    stock = [bundle("a")];
    const whole = await load();
    expect(await skus()).toEqual(["a", "b", "c"]);
    expect((await missingFrom(database.db, whole, now)).map(({ sku }) => sku)).toEqual(["b", "c"]);
    expect(await missingFrom(database.db, single, now)).toEqual([]);
    // One page fails for good.
    stock = Array.from({ length: perPage + 1 }, (_, index) => bundle(`x${index}`));
    instead = (path) => (path === "/catalogue 2" ? answer({ message: "bad" }, 400) : undefined);
    const broken = await read();
    expect(broken).toMatchObject({ status: "Failed", failure: "supplier_rejected", isComplete: false, pagesRead: 1 });
    expect(await missingFrom(database.db, broken.id, now)).toEqual([]);
    expect(await approve(broken.id)).toBe("import_not_ready");
    expect(await skus()).toEqual(["a", "b", "c"]);
  });

  it("reads one exact SKU and leaves the others", async () => {
    await check();
    await load();
    stock = stock.map((one) => ({ ...one, duration: 9 }));
    calls = [];
    await load("b");
    expect(calls).toEqual(["/organisation", "/catalogue/bundle/b"]);
    expect([...(await shop()).values()].map(({ sku, validityDays }) => [sku, validityDays]).sort()).toEqual([["a", 7], ["b", 9], ["c", 7]]);
    expect(await read("B")).toMatchObject({ status: "Failed", failure: "supplier_notfound" });
    instead = (path) => (path.startsWith("/catalogue/") ? answer(bundle("a")) : undefined);
    expect(await read("b")).toMatchObject({ status: "Failed", failure: "another_product_answered" });
  });

  it("keeps our details, our prices and what staff took out", async () => {
    await check();
    await load();
    const before = await shop();
    const [a, b] = [before.get("a")!, before.get("b")!];
    const { id: account } = (await database.db.one<{ id: number }>("select id from esim.supplier_accounts"))!;
    const ours = (await database.db.transaction((tx) => saveItems(tx, account, [{ ...readBundle(stock[0]).item!, family: "Lite", hotspot: true }], { source: "Staff", createdBy: "staff-1", at: now }))).get("a")!;
    await publish(database.db, [{ productId: a.productId, versionId: ours.versionId }, { productId: b.productId, versionId: null }], { startsAt: now, reason: "Test", createdBy: "staff-1", at: now });
    const { id: list } = (await database.db.one<{ id: number }>("insert into esim.price_lists (request_id, reason, created_by, created_at) values ($1, 'Test', 'staff-1', $2) returning id", [randomUUID(), now]))!;
    await database.db.run("insert into esim.price_list_items (list_id, product_id, currency, amount_minor) values ($1, $2, 'AUD', 900)", [list, a.productId]);
    await database.db.run("insert into esim.price_list_activations (request_id, list_id, starts_at, reason, created_by, created_at) values ($1, $2, $3, 'Test', 'staff-1', $3)", [randomUUID(), list, now]);
    stock = [bundle("a", { duration: 30, price: 1 }), bundle("b", { duration: 30 }), bundle("c")];
    await load();
    const after = await shop();
    expect([...after.keys()].sort()).toEqual(["a", "c"]);
    expect(after.get("a")).toMatchObject({ validityDays: 30, family: "Lite", hotspot: true });
    expect(await pricesAt(database.db, [a.productId], "AUD", now)).toMatchObject([{ amountMinor: 900 }]);
  });

  it("holds back what cannot be right and goes on with the rest", async () => {
    await check();
    await load();
    stock = [bundle("a", { price: 200 }), bundle("b", { price: null }), bundle("c", { duration: 30 }), bundle("d", { countries: [] }), bundle("e", { price: 0 }), { ...bundle("x"), name: "has space" }];
    const { id, held } = await read();
    expect(held).toBe(5);
    expect((await rowsOf(database.db, id, "held", 0, 9)).map(({ sku, problems }) => [sku, problems])).toEqual([
      ["a", ["cost_far_from_last"]], ["b", ["cost_missing"]], ["d", ["country_missing"]], ["e", ["cost_missing"]], [null, ["sku_invalid"]]]);
    await approve(id);
    await run();
    expect(await costs()).toEqual({ a: 2, b: 2, c: 2 });
    expect((await shop()).get("c")!.validityDays).toBe(30);
  });

  it("waits as long as it is told after too many requests, and goes on with the page it was at", async () => {
    stock = Array.from({ length: perPage + 1 }, (_, index) => bundle(index === 0 ? "a" : `sku_${100 + index}`));
    await check();
    instead = (path) => (path === "/catalogue 2" ? answer({ message: "Rate limit exceeded" }, 429, { "retry-after": "600" }) : undefined);
    const { id, ...stopped } = await read();
    expect(stopped).toMatchObject({ status: "Reading", failure: "supplier_unavailable", pagesRead: 1 });
    instead = () => undefined;
    calls = [];
    later(9);
    await run();
    expect(calls).toEqual([]);
    later(2);
    await run();
    expect(calls).toEqual(["/organisation", "/catalogue 2", "/catalogue 3"]);
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", isComplete: true, added: perPage + 1, failure: null });
  });

  it("gives up after failing many times in a row", async () => {
    await check();
    instead = () => answer({}, 500);
    const { id } = await read();
    let tries = 1;
    for (; tries < 20 && (await findImport(database.db, id))!.status === "Reading"; tries += 1) { later(61); await run(); }
    expect(tries).toBe(8);
    expect(await findImport(database.db, id)).toMatchObject({ status: "Failed", failure: "supplier_unavailable" });
  });

  it("stops at an answer that cannot be a catalogue", async () => {
    const full = Array.from({ length: perPage }, (_, index) => bundle(index === 0 ? "a" : `s${index}`));
    stock = full;
    await check();
    for (const [other, failure] of [
      [(path: string) => (path.startsWith("/catalogue ") ? answer(full) : undefined), "pages_repeat"], [(path: string) => (path === "/catalogue 1" ? answer([]) : undefined), "catalogue_empty"],
      [(path: string) => (path === "/catalogue 1" ? answer({ message: "hello" }) : undefined), "answer_not_a_list"], [(path: string) => (path === "/organisation" ? answer({ name: "Other", currency: "USD" }) : undefined), "organisation_changed"],
      [(path: string) => (path === "/organisation" ? answer({ name: "Example Travel", currency: "AUD" }) : undefined), "organisation_changed"], [(path: string) => (path === "/catalogue 1" ? answer({}, 403) : undefined), "supplier_unauthorised"],
    ] as const) {
      instead = other;
      expect(await read(), failure).toMatchObject({ status: "Failed", failure });
    }
  });

  it("is not complete when products moved between its pages", async () => {
    stock = Array.from({ length: perPage }, (_, index) => bundle(index === 0 ? "a" : `s${index}`));
    await check();
    instead = (path) => (path === "/catalogue 2" ? answer([stock.at(-1), { ...stock[1]!, duration: 9 }, bundle("new")]) : undefined);
    const { id, ...found } = await read();
    expect(found).toMatchObject({ status: "Ready", isComplete: false, added: perPage, held: 2 });
    expect((await rowsOf(database.db, id, "held", 0, 9)).map(({ sku, problems }) => [sku, problems])).toEqual([["s1", ["sku_repeated"]], ["s1", ["sku_repeated"]]]);
  });

  it("does not ask twice for the same", async () => {
    await check();
    const [one, ...others] = await Promise.all(Array.from({ length: 8 }, () => begin()));
    expect(new Set([one, ...others]).size).toBe(1);
    calls = [];
    await Promise.all([run(), run(), run()]);
    expect(calls).toEqual(["/organisation", "/catalogue 1", "/catalogue 2"]);
    expect(await startImport(services, "staff-1", null)).toBe("read_recently");
    expect(await begin("a")).not.toBe(one);
    later(61);
    expect(await begin()).not.toBe(one);
  });

  it("takes over from a run that was cut off, whose late writes then count for nothing", async () => {
    await check();
    const id = await begin();
    let release = () => {};
    const stuck = new Promise<void>((done) => { release = done; });
    const cutOff = runImports(services, () => stuck);
    await vi.waitFor(async () => expect(await database.db.one("select 1 from esim.imports where lease is not null")).toBeDefined(), { timeout: 10_000 });
    await vi.waitFor(() => expect(calls.filter((path) => path === "/organisation")).toHaveLength(2), { timeout: 10_000 });
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Reading", pagesRead: 0 });
    later(6);
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", added: 3 });
    release();
    await cutOff;
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", added: 3, failure: null });
  });

  it("shows it again when the catalogue changed after staff looked", async () => {
    await check();
    await load();
    stock = [bundle("a", { duration: 30 }), bundle("b"), bundle("c")];
    const { id } = await read();
    const key = await previewKey(database.db, id);
    // Another import of the same product is published first.
    stock = [bundle("a", { duration: 20 })];
    await load("a");
    expect(await approveImport(services, "staff-2", id, { reason: "Late", key })).toBeNull();
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", failure: null, decidedBy: null, changed: 1 });
    expect((await shop()).get("a")!.validityDays).toBe(20);
    expect(await approveImport(services, "staff-2", id, { reason: "Late", key })).toBe("import_changed");
    expect(await approve(id)).toBeNull();
    await run();
    expect((await shop()).get("a")!.validityDays).toBe(30);
  });

  it("holds back a product with text that cannot be stored, and takes the others", async () => {
    await check();
    stock = [bundle("a"), bundle("b", { description: "a\0b" }), bundle("c", { countries: [{ name: "Aus\ud800tralia", iso: "AU" }] }), bundle("d", { description: "\\u0000 is only text" })];
    const { id } = await read();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", added: 2, held: 2 });
    expect((await rowsOf(database.db, id, "held", 0, 9)).map(({ sku, item, problems }) => [sku, item, problems.length > 0])).toEqual([["b", null, true], ["c", null, true]]);
  });

  it("holds back a SKU that cannot be stored, and still sees pages that repeat", async () => {
    await check();
    stock = [bundle("a"), bundle("b\0"), bundle("c d")];
    expect(await read().then(({ id }) => findImport(database.db, id))).toMatchObject({ status: "Ready", added: 1, held: 2 });
  });

  it.each([["one product", "a"], ["the catalogue", undefined]])("goes on where a run was cut off at the very end of reading %s", async (_, sku) => {
    await check();
    stock = [bundle("a"), ...(sku ? [] : [bundle("b"), bundle("b")])];
    const id = await begin(sku);
    let isDead = false;
    const dying = new Proxy(database.db, { get: (target, name: keyof Db) => name !== "transaction" ? target[name] : (work: (tx: Db) => Promise<unknown>) => target.transaction((tx) => work({ ...tx, run: async (sql, values) => {
      if (isDead || (sql.includes("lease = null") && values?.includes("Comparing"))) { isDead = true; throw new Error("cut off"); }
      return tx.run(sql, values);
    } })) });
    await runImports({ ...services, db: dying }, async () => {}).catch(() => {});
    expect(isDead).toBe(true);
    now = new Date(now.getTime() + 3_600_000);
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", isComplete: false, added: sku ? 1 : 2, held: 0 });
  });

  it("shows it again when only the cost changed after staff looked", async () => {
    await check();
    await load();
    const cheaper = async (price: number) => { stock = [bundle("a", { price })]; return (await read("a")).id; };
    const [dear, cheap] = [await cheaper(8), await cheaper(0.5)];
    for (const id of [cheap, dear]) { expect(await approve(id)).toBeNull(); await run(); }
    // From 0.50 to 8 is further than a price moves by itself.
    expect(await findImport(database.db, dear)).toMatchObject({ status: "Ready", held: 1, decidedBy: null });
    expect((await costs()).a).toBe(0.5);
  });

  it("can be discarded until it is approved", async () => {
    await check();
    const { id } = await read();
    expect(await discardImport(services, "staff-1", id, "Not now")).toBeNull();
    expect([await approve(id), await discardImport(services, "staff-1", id, "Again")]).toEqual(["import_not_ready", "import_not_ready"]);
    await run();
    expect(await skus()).toEqual([]);
  });

  it("publishes all of it or nothing", async () => {
    stock = Array.from({ length: 150 }, (_, index) => bundle(index === 0 ? "a" : `s${String(index).padStart(3, "0")}`));
    await check();
    const { id } = await read();
    await approve(id);
    // The last row cannot be saved.
    await database.db.run("update esim.import_rows set item = jsonb_set(item, '{name}', '\"\"') where import_id = $1 and number = 150", [id]);
    await run();
    expect([await skus(), await costs(), (await findImport(database.db, id))!.status]).toEqual([[], {}, "Approved"]);
  });

  it("starts by itself only at the pace that is set", async () => {
    await check();
    await run();
    expect(await listImports(database.db, 0, 9)).toEqual([]);
    services.esims.readEveryHours = 24;
    await run();
    later(23 * 60);
    await run();
    expect(await listImports(database.db, 0, 9)).toMatchObject([{ createdBy: null, scope: "Catalogue", status: "Ready" }]);
    later(61);
    await run();
    expect(await listImports(database.db, 0, 9)).toHaveLength(2);
  });

  it("does nothing without a key", async () => {
    services.esims.client = null;
    await run();
    expect([await check(), await startImport(services, "staff-1", null)]).toEqual(["not_connected", "not_connected"]);
    expect(calls).toEqual([]);
  });

  it("keeps every answer about the unit", async () => {
    await check();
    await check({ expected: 5 });
    const { accountId } = (await database.db.one<{ accountId: number }>(`select id as "accountId" from esim.supplier_accounts`))!;
    expect(await lastPriceCheck(database.db, accountId)).toMatchObject({ unit: null, expected: 5 });
    await expect(database.db.run("update esim.price_checks set unit = 'Major'")).rejects.toThrow("append-only");
  });
});
