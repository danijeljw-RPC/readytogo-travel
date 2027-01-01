import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { accountIdOf, costsAt, pricesAt, publish, publishedAt, publishedIn, saveCosts, saveItems, versionsOf } from "../src/esim/catalogue.ts";
import { families, type Item, itemChecksum, type Network, normalised, problemsOf } from "../src/esim/items.ts";
import type { Db } from "../src/lib/db.ts";
import { lockWaits } from "./database.ts";
import { useDatabase } from "./harness.ts";

const network = (change: Partial<Network> = {}): Network =>
  ({ name: "Example Mobile", brand: "Example", tadig: "AUSEX", mccMnc: ["505-01", "505-001"], technologies: ["4G", "5G"], certainty: "Confirmed", ...change });
/** An invented product. */
const item = (change: Partial<Item> = {}): Item => ({
  sku: "esim_1GB_7D_AU_V2", name: "Australia 1 GB", description: "1 GB for 7 days", groups: ["Standard Fixed"], family: "Fixed", tier: "Standard", profile: "Profile 1", validityDays: 7,
  activation: "OnFirstUse", highSpeed: null, throttleKbps: null, hotspot: null, technologies: ["4G", "5G"],
  allowances: [{ service: "Data", usedIn: "Standard", amount: 1000, isUnlimited: false, description: null }],
  countries: [{ code: "AU", kind: "Base", name: "Australia", region: "Oceania", networks: [network(), network({ name: "Other", tadig: null, mccMnc: [], technologies: null, certainty: "Possible" })] }],
  hasRoaming: false, translations: [{ locale: "de", name: "Australien 1 GB", description: null }], ...change,
});
const country = (code: string, change: Partial<Item["countries"][number]> = {}): Item["countries"][number] => ({ code, kind: "Base", name: `Country ${code}`, region: null, networks: null, ...change });

describe("an eSIM item", () => {
  it("has no problems when it is right, also with everything unknown", () => {
    expect(problemsOf(item())).toEqual([]);
    expect(problemsOf(item({
      description: null, groups: [], family: null, tier: null, profile: null, validityDays: null, activation: null, technologies: null, allowances: [], countries: [country("AU")], translations: [],
    }))).toEqual([]);
    for (const family of families) expect(problemsOf(item({ family })), family).toEqual([]);
  });

  it.each([
    [{ sku: "" }, "sku_invalid"], [{ sku: "a b" }, "sku_invalid"], [{ sku: "x".repeat(201) }, "sku_invalid"], [{ name: " " }, "name_invalid"], [{ name: "a\0" }, "name_invalid"],
    [{ family: "Basic" as never }, "family_unknown"], [{ validityDays: 0 }, "validity_invalid"], [{ validityDays: 1.5 }, "validity_invalid"], [{ activation: "Later" as never }, "activation_unknown"],
    [{ highSpeed: { megabytes: 0, per: "Plan" } }, "high_speed_invalid"], [{ throttleKbps: -1 }, "throttle_invalid"], [{ countries: [] }, "country_missing"],
    [{ countries: [country("AU"), country("AU")] }, "country_repeated"], [{ countries: [country("au")] }, "country_invalid"], [{ countries: [country("AU", { kind: "Roaming" })] }, "roaming_invalid"],
    [{ countries: [country("AU", { networks: [network({ mccMnc: ["505-1"] })] })] }, "mcc_mnc_invalid"], [{ countries: [country("AU", { networks: [network({ tadig: "aus" })] })] }, "tadig_invalid"],
    [{ allowances: [{ service: "Data", usedIn: null, amount: 5, isUnlimited: true, description: null }] }, "allowance_invalid"],
    [{ allowances: [{ service: "Data", usedIn: null, amount: 0.0001, isUnlimited: null, description: null }] }, "allowance_invalid"],
    [{ translations: [{ locale: "de", name: "a", description: null }, { locale: "de", name: "b", description: null }] }, "translation_repeated"],
  ] as [Partial<Item>, string][])("says what is wrong: %j", (change, problem) => {
    expect(problemsOf(item(change))).toEqual([problem]);
  });

  it("is the same in any order, and another with any other content", () => {
    const first = item({ countries: [country("NZ"), ...item().countries], groups: ["B", "A"] });
    const second = item({ countries: [{ ...item().countries[0]!, networks: [...item().countries[0]!.networks!].reverse() }, country("NZ")], groups: ["A", "B"], technologies: ["5G", "4G"] });
    expect(itemChecksum(normalised(second))).toBe(itemChecksum(normalised(first)));
    const all = [
      item(), item({ hotspot: false }), item({ hotspot: true }), item({ validityDays: null }), item({ highSpeed: { megabytes: 1000, per: "24 hours" } }), item({ highSpeed: { megabytes: 1000, per: "Plan" } }),
      item({ hasRoaming: true }), item({ countries: [country("AU")] }), item({ countries: [country("AU", { networks: [] })] }), item({ technologies: null }), item({ technologies: [] }),
      item({ countries: [country("AU", { networks: [network({ certainty: "Possible" })] })] }), item({ countries: [country("AU", { networks: [network()] })] }), item({ translations: [] }),
    ];
    expect(new Set(all.map((one) => itemChecksum(normalised(one)))).size).toBe(all.length);
  });
});

describe("the eSIM catalogue", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  const after = (hours: number) => new Date(start.getTime() + hours * 3_600_000);
  let account: number;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists cascade");
    account = await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Test" }, start);
  });
  const save = (items: Item[], at = start, to = account) => database.db.transaction((tx) => saveItems(tx, to, items, { source: "SupplierApi", createdBy: null, at }));
  const saveOne = async (change: Partial<Item> = {}, at = start) => { const one = item(change); return (await save([one], at)).get(one.sku)!; };
  const put = (productId: string, versionId: number | null, startsAt: Date, at = startsAt) =>
    publish(database.db, [{ productId, versionId }], { startsAt, reason: "Test", createdBy: "staff-1", at });
  const count = async (table: string) => (await database.db.one<{ count: number }>(`select count(*) as count from esim.${table}`))!.count;

  it("gives back what was saved, and what is unknown as unknown", async () => {
    const full = item({
      highSpeed: { megabytes: 2000, per: "24 hours" }, throttleKbps: 512, hotspot: true, hasRoaming: true, family: "Essential",
      allowances: [{ service: "Data", usedIn: "Roaming", amount: null, isUnlimited: true, description: "Fair use" }, { service: "Voice", usedIn: "Standard", amount: 100.5, isUnlimited: null, description: null }],
      countries: [...item().countries, country("AU", { kind: "Roaming", networks: [] }), country("CYP-N"), country("MT", { kind: "Roaming" })],
    });
    const unknown = item({ sku: "bare", description: null, groups: [], family: null, tier: null, profile: null, validityDays: null, activation: null, technologies: null, allowances: [], countries: [country("AU")], translations: [] });
    const saved = await save([full, unknown]);
    const versions = await versionsOf(database.db, [...saved.values()].map(({ versionId }) => versionId));
    for (const given of [full, unknown]) {
      const { productId, versionId } = saved.get(given.sku)!;
      expect(versions.get(versionId)).toEqual({ ...normalised(given), productId, versionId, number: 1, createdAt: start });
    }
  });

  it("makes a version only of what changed, also when it changes back", async () => {
    const first = await saveOne();
    expect(first.isNew).toBe(true);
    expect(await saveOne({}, after(1))).toEqual({ ...first, isNew: false });
    const wider = { countries: [...item().countries, country("NZ")] };
    const second = await saveOne(wider, after(2));
    const third = await saveOne({}, after(3));
    expect([second, third].map(({ productId, isNew }) => [productId, isNew])).toEqual([[first.productId, true], [first.productId, true]]);
    const versions = await versionsOf(database.db, [first, second, third].map(({ versionId }) => versionId));
    expect([first, second, third].map(({ versionId }) => { const { number, countries } = versions.get(versionId)!; return [number, countries.map(({ code }) => code)]; }))
      .toEqual([[1, ["AU"]], [2, ["AU", "NZ"]], [3, ["AU"]]]);
    // The first coverage is used again.
    expect(await count("coverages")).toBe(2);
  });

  it("tells products apart by their exact SKU and account, and never by their name", async () => {
    const live = await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Production" }, start);
    expect(await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Production" }, start)).toBe(live);
    const here = await save([item({ sku: "esim_A" }), item({ sku: "esim_a" })]);
    const there = await save([item({ sku: "esim_A" })], start, live);
    expect(new Set([...here.values(), ...there.values()].map(({ productId }) => productId)).size).toBe(3);
    // A label that now belongs to something else.
    const renamed = await save([item({ sku: "esim_A", name: "Old name" }), item({ sku: "esim_a", validityDays: 30 })], after(1));
    expect([...renamed.values()].map(({ productId }) => productId)).toEqual([...here.values()].map(({ productId }) => productId));
  });

  it("saves nothing of a batch with a problem or a repeated SKU", async () => {
    await expect(save([item(), item({ sku: "other", validityDays: 0 })])).rejects.toThrow("has problems");
    await expect(save([item(), item()])).rejects.toThrow("given twice");
    expect(await save([])).toEqual(new Map());
    expect(await count("products")).toBe(0);
  });

  it("makes one version when two imports say the same at once, and blocks neither", async () => {
    const items = Array.from({ length: 40 }, (_, index) => item({ sku: `sku_${index}`, countries: [country("AU"), country(`A${index}`)] }));
    const all = await Promise.all([items, [...items].reverse(), items].map((some) => save(some)));
    expect([await count("products"), await count("product_versions"), await count("coverages")]).toEqual([40, 40, 40]);
    for (const { sku } of items) expect(new Set(all.map((saved) => saved.get(sku)!.versionId)).size).toBe(1);
  });

  it("knows what was published at every moment", async () => {
    const first = await saveOne();
    const second = await saveOne({ countries: [country("NZ")] });
    const { productId } = first;
    expect(await publishedAt(database.db, after(0))).toEqual([]);
    await put(productId, first.versionId, after(1));
    await put(productId, second.versionId, after(10), after(2));
    await put(productId, null, after(20), after(2));
    const at = async (hours: number) => (await publishedAt(database.db, after(hours))).map(({ versionId }) => versionId);
    expect(await Promise.all([0.9, 1, 9.9, 10, 19.9, 20, 1000].map(at))).toEqual([[], [first.versionId], [first.versionId], [second.versionId], [second.versionId], [], []]);
    // Put back later: what was true before stays true.
    await put(productId, first.versionId, after(30));
    expect(await Promise.all([10, 20, 30].map(at))).toEqual([[second.versionId], [], [first.versionId]]);
    await expect(put(productId, first.versionId, after(5), after(6))).rejects.toMatchObject({ constraint: "publications_start_check" });
  });

  it("finds what works in a country by its coverage at that moment, and not by a region", async () => {
    const saved = await save([
      item({ sku: "local" }), item({ sku: "region", hasRoaming: true, countries: [country("NZ", { region: "Oceania" }), country("AU", { kind: "Roaming", region: "Oceania" })] }),
      item({ sku: "elsewhere", name: "Oceania", groups: ["Oceania"], countries: [country("NZ", { region: "Oceania" })] }),
    ]);
    for (const { productId, versionId } of saved.values()) await put(productId, versionId, after(1));
    const skus = async (hours: number, kind: "Base" | null = null) => {
      const found = await publishedIn(database.db, after(hours), "AU", kind);
      const versions = await versionsOf(database.db, found.map(({ versionId }) => versionId));
      return found.map(({ versionId }) => versions.get(versionId)!.sku).sort();
    };
    expect([await skus(0), await skus(1), await skus(1, "Base")]).toEqual([[], ["local", "region"], ["local"]]);
    const moved = (await save([item({ sku: "local", countries: [country("NZ")] })], after(2))).get("local")!;
    await put(moved.productId, moved.versionId, after(3));
    expect([await skus(2), await skus(3)]).toEqual([["local", "region"], ["region"]]);
  });

  it("keeps what a product cost, apart from its versions", async () => {
    const { productId } = await saveOne();
    const cost = (amount: number, currency: string, hours: number) => saveCosts(database.db, [{ productId, currency, amount }], { source: "SupplierApi", createdBy: null, at: after(hours) });
    expect([await cost(1.23, "USD", 1), await cost(1.23, "USD", 2), await cost(1.9, "AUD", 2), await cost(1.234567, "USD", 3), await cost(1.23, "USD", 4)]).toEqual([1, 1, 1, 1, 1]);
    const at = async (hours: number) => (await costsAt(database.db, [productId], after(hours))).map(({ currency, amount }) => [currency, amount]);
    expect(await Promise.all([0, 1, 2, 3, 4].map(at))).toEqual([[], [["USD", 1.23]], [["AUD", 1.9], ["USD", 1.23]], [["AUD", 1.9], ["USD", 1.234567]], [["AUD", 1.9], ["USD", 1.23]]]);
    expect(await count("product_versions")).toBe(1);
  });

  it("keeps a cost that changes back while another import has not ended", async () => {
    const { productId } = await saveOne();
    const save = (tx: Db, amount: number, hours: number) => saveCosts(tx, [{ productId, currency: "USD", amount }], { source: "SupplierApi", createdBy: null, at: after(hours) });
    await database.db.transaction((tx) => save(tx, 1, 1));
    let second: Promise<number> | undefined;
    await database.db.transaction(async (tx) => {
      await save(tx, 2, 2);
      second = database.db.transaction((other) => save(other, 1, 3));
      // Long enough for it to have read the older cost, if it does not wait.
      for (let tries = 0; tries < 40 && (await lockWaits(tx)).length === 0; tries += 1) await new Promise((done) => setTimeout(done, 25));
    });
    expect(await second).toBe(1);
    expect((await costsAt(database.db, [productId], after(3))).map(({ amount }) => amount)).toEqual([1]);
  });

  it("keeps costs that arrive in another order than they were seen", async () => {
    const { productId } = await saveOne();
    const save = (amount: number, hours: number) => saveCosts(database.db, [{ productId, currency: "USD", amount }], { source: "SupplierApi", createdBy: null, at: after(hours) });
    for (const [amount, hours] of [[1, 0], [2, 4], [2, 2], [1, 6], [3, 5]] as const) await save(amount, hours);
    const at = async (hours: number) => (await costsAt(database.db, [productId], after(hours))).map(({ amount }) => amount);
    expect(await Promise.all([0, 1, 2, 3, 4, 5, 6].map(at))).toEqual([[1], [1], [2], [2], [2], [3], [1]]);
  });

  const addList = async (db: Db, rows: [productId: string, currency: string, amount: number][], startsAt: Date) => {
    const { id } = (await db.one<{ id: number }>("insert into esim.price_lists (request_id, reason, created_by, created_at) values ($1, 'Test', 'staff-1', $2) returning id", [randomUUID(), start]))!;
    for (const row of rows) await db.run("insert into esim.price_list_items (list_id, product_id, currency, amount_minor) values ($1, $2, $3, $4)", [id, ...row]);
    await db.run("insert into esim.price_list_activations (request_id, list_id, starts_at, reason, created_by, created_at) values ($1, $2, $3, 'Test', 'staff-1', $4)", [randomUUID(), id, startsAt, start]);
    return id;
  };
  it("has many prices for one product, one in each currency and list, and none that is made up", async () => {
    const { productId } = await saveOne();
    const first = await addList(database.db, [[productId, "AUD", 900], [productId, "JPY", 880], [productId, "KWD", 1850]], after(1));
    const second = await addList(database.db, [[productId, "AUD", 1000]], after(5));
    const at = async (currency: string, hours: number) => (await pricesAt(database.db, [productId], currency, after(hours))).map(({ amountMinor, listId }) => [amountMinor, listId]);
    expect(await Promise.all([at("AUD", 0), at("AUD", 1), at("JPY", 1), at("KWD", 1), at("USD", 1), at("AUD", 5), at("JPY", 5)]))
      .toEqual([[], [[900, first]], [[880, first]], [[1850, first]], [], [[1000, second]], []]);
    // A cheaper supplier changes nothing.
    await saveCosts(database.db, [{ productId, currency: "AUD", amount: 0.01 }], { source: "Upload", createdBy: "staff-1", at: after(6) });
    expect(await at("AUD", 7)).toEqual([[1000, second]]);
  });

  it("never changes or deletes a row, so an order keeps what it was sold", async () => {
    const [first, other] = [await saveOne(), await saveOne({ sku: "other" })];
    await put(first.productId, first.versionId, after(1));
    await saveCosts(database.db, [{ productId: first.productId, currency: "USD", amount: 1 }], { source: "Staff", createdBy: "staff-1", at: start });
    await addList(database.db, [[first.productId, "AUD", 900]], after(1));
    const tables = ["supplier_accounts", "products", "coverages", "coverage_countries", "coverage_networks", "product_versions", "version_allowances", "version_translations", "publications",
      "wholesale_prices", "price_lists", "price_list_items", "price_list_activations"];
    for (const table of tables) {
      expect(await count(table), table).toBeGreaterThan(0);
      const { column } = (await database.db.one<{ column: string }>("select attname as column from pg_attribute where attrelid = $1::regclass and attnum > 0 and attidentity = '' order by attnum limit 1", [`esim.${table}`]))!;
      await expect(database.db.run(`update esim.${table} set ${column} = ${column}`), table).rejects.toThrow("append-only");
      await expect(database.db.run(`delete from esim.${table}`), table).rejects.toThrow("append-only");
    }
    await expect(put(first.productId, other.versionId, after(2))).rejects.toMatchObject({ code: "23503" });
  });

  it("reads through its indexes", async () => {
    const plan = await database.db.transaction(async (tx) => {
      await tx.run("set local enable_seqscan = off");
      const read = async (sql: string) => JSON.stringify(await tx.query(`explain ${sql}`));
      return [await read("select * from esim.products_at(now())"), await read("select * from esim.coverage_countries where code = 'AU'"), await read("select esim.price_list_at(now())"),
        await read("select * from esim.price_list_activations where starts_at <= now() order by starts_at desc, id desc limit 1")];
    });
    expect([plan[0], plan[1], plan[3]].map((text, index) => text!.includes(["publications_product_idx", "coverage_countries_code_idx", "price_list_activations_start_idx"][index]!))).toEqual([true, true, true]);
  });

  it("can be taken back while nothing is sold, and made again", async () => {
    // With everything that was built on it since.
    const names = readdirSync(join(import.meta.dirname, "../db/reversals")).sort();
    const read = (folder: string) => (folder === "reversals" ? [...names].reverse() : names).map((name) => readFileSync(join(import.meta.dirname, "../db", folder, name), "utf8")).join("\n");
    await saveOne();
    const undone = new Error("undone");
    const exists = (tx: Db) => tx.one("select 1 from pg_namespace where nspname = 'esim'");
    await expect(database.db.transaction(async (tx) => {
      await tx.run(read("reversals"));
      expect([await exists(tx), await tx.one("select 1 from public.schema_migrations where name like '%esim%'")]).toEqual([undefined, undefined]);
      await tx.run(read("migrations"));
      expect(await exists(tx)).toBeDefined();
      throw undone;
    })).rejects.toBe(undone);
    // An order that points at the catalogue stops it.
    await expect(database.db.transaction(async (tx) => {
      await tx.run("create table public.sold (version_id bigint references esim.product_versions (id))");
      await tx.run(read("reversals"));
    })).rejects.toMatchObject({ code: "2BP01" });
    expect(await count("products")).toBe(1);
  });
});
