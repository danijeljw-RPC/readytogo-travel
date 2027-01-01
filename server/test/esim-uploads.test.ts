import { beforeEach, describe, expect, it, vi } from "vitest";
import { costsAt, pricesAt, publishedAt, versionsOf } from "../src/esim/catalogue.ts";
import { approveImport, discardImport, findImport, missingFrom, previewKey, rowsOf, runImports, startUpload, type Upload } from "../src/esim/imports.ts";
import type { Item } from "../src/esim/items.ts";
import { fillingFrom, readRateSheets } from "../src/esim/rate-sheets.ts";
import { exactUnits, readUpload, type Staged, templates, type UploadKind } from "../src/esim/uploads.ts";
import { allCurrencies } from "../src/lib/currencies.ts";
import type { Services } from "../src/lib/api.ts";
import { csv } from "../src/lib/csv.ts";
import { MemoryFiles } from "./files.ts";
import { excel } from "./excel.ts";
import { testServices, useDatabase } from "./harness.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});
const bytes = (text: string) => new TextEncoder().encode(text);
const template = (kind: UploadKind) => csv(templates[kind].headings, templates[kind].rows);

const readAll = async (kind: UploadKind, format: "csv" | "json", text: string): Promise<Staged[]> => {
  const rows: Staged[] = [];
  for await (const row of readUpload(kind, format, new Blob([bytes(text)]).stream())) rows.push(row);
  return rows;
};
const problemsIn = async (kind: UploadKind, format: "csv" | "json", text: string) => (await readAll(kind, format, text)).map(({ problems }) => problems);
const codeOf = async (work: Promise<unknown>) => ((await work.catch((error: unknown) => error)) as { code?: string }).code;

describe("amounts", () => {
  it("are exact in the smallest unit, and never rounded", () => {
    expect([exactUnits("4.90", 2), exactUnits("4.9", 2), exactUnits("480", 0), exactUnits("480.0", 0), exactUnits("1.235", 3), exactUnits("0.29", 2), exactUnits("90071992547409.91", 2)]).toEqual([490, 490, 480, 480, 1235, 29, 9007199254740991]);
    for (const typed of ["4.901", "", "-1", "1,000", "1e3", ".5", "5.", "$5", "90071992547409.92"]) expect(exactUnits(typed, 2), typed).toBeNull();
  });
});

describe("files with products or prices", () => {
  it("can be made from the templates", async () => {
    for (const kind of ["Items", "Costs", "Retail"] as const) expect((await problemsIn(kind, "csv", template(kind))).flat(), kind).toEqual([]);
    const [product, ...others] = await readAll("Items", "csv", template("Items"));
    expect(others).toEqual([]);
    expect(product).toMatchObject({
      sku: "example_1GB_7D", line: 2, cost: 1.5, currency: "USD", item: {
        family: "Fixed", validityDays: 7, hotspot: true, hasRoaming: true, highSpeed: null, tier: null, technologies: ["4G", "5G"], allowances: [{ service: "Data", usedIn: "Standard", amount: 1000, isUnlimited: false }],
        countries: [{ code: "AU", networks: [{ name: "Example Mobile", mccMnc: ["505-001", "505-01"], tadig: "AUSEX" }] }, { code: "NZ", kind: "Roaming", networks: null }], translations: [{ locale: "de", name: "Beispiel 1 GB" }],
      },
    });
    expect(await readAll("Retail", "csv", template("Retail"))).toMatchObject([{ amountMinor: 490, currency: "AUD", cost: null }, { amountMinor: 480, currency: "JPY" }]);
  });

  it("mean the same in JSON", async () => {
    const [{ item, sku }] = await readAll("Items", "csv", template("Items")) as [Staged];
    const [same] = await readAll("Items", "json", JSON.stringify([{ ...item, cost: { currency: "USD", amount: "1.50" } }]));
    expect(same).toMatchObject({ sku, item, cost: 1.5, currency: "USD", problems: [], line: 1 });
    expect(await readAll("Items", "json", JSON.stringify([{ sku: "a", name: "A", countries: [{ code: "AU", kind: "Base", name: "Australia" }] }]))).toMatchObject([{ problems: [], cost: null, item: { hotspot: null, countries: [{ networks: null }] } }]);
    expect(await readAll("Costs", "json", '[{"sku":"a","currency":"usd","amount":1.25}]')).toMatchObject([{ cost: 1.25, currency: "USD", problems: [] }]);
  });

  it("name what is wrong in each line, and go on", async () => {
    expect(await problemsIn("Retail", "csv", "sku,currency,amount\na,AUD,1.005\na b,AUD,1\nc,XXQ,1\nd,AUD,\ne,AUD,0\nf,JPY,1.5\ng,AUD,-1\nh,AUD,5\n"))
      .toEqual([["amount_too_precise"], ["sku_invalid"], ["currency_invalid"], ["amount_missing"], ["amount_invalid"], ["amount_too_precise"], ["amount_invalid"], []]);
    const head = "row,sku,name,country_code,country_kind,family,hotspot,mcc_mnc,certainty,cost,cost_currency\n";
    const good = "product,a,A,,\ncountry,a,Australia,AU,Base\n";
    const lines = `${head}country,z,No product,AU,Base\n${good}network,a,N,NZ,Base,,,,Confirmed\nproduct,b,B,,,Basic,maybe\ncountry,c,Other,AU,Base\nproduct,d,D,,,,,,,1,\n${good.replaceAll(",a,", ",e,")}`;
    expect((await readAll("Items", "csv", lines)).map(({ sku, line, problems }) => [sku, line, problems])).toEqual([
      ["z", 2, ["row_without_product"]], ["a", 3, ["network_country_unknown"]], ["c", 7, ["row_without_product"]], ["b", 6, ["family_invalid", "hotspot_invalid", "country_missing"]],
      ["d", 8, ["country_missing", "currency_invalid"]], ["e", 9, []]]);
    expect(await problemsIn("Items", "json", '[{"sku":"a"},5,{"sku":"b","name":"B","countries":[],"extra":1}]')).toEqual([["name_invalid", "countries_invalid"], ["entry_invalid"], ["field_unknown"]]);
  });

  it.each([
    ["Costs", "csv", "", "file_empty"], ["Costs", "csv", "sku,currency,amount\n", "file_empty"], ["Costs", "csv", "sku,amount\na,1", "file_columns_missing"], ["Costs", "csv", "sku,currency,amount,note\n", "file_columns_unknown"],
    ["Costs", "csv", "sku,currency,amount\na,USD,1,2", "file_row_too_long"], ["Costs", "csv", "sku,sku,currency,amount\n", "file_columns_unknown"], ["Costs", "json", "{", "file_not_json"], ["Costs", "json", "{}", "file_not_a_list"], ["Costs", "json", "[]", "file_empty"],
  ] as const)("are refused as a whole when they cannot be read: %s %s %j", async (kind, format, text, code) => {
    expect(await codeOf(readAll(kind, format, text))).toBe(code);
  });
});

describe("rate sheets", () => {
  // Invented ones. Plans in the headings, one line for each country.
  const standard = {
    Standard: [["Rates December"], [], ["Country", "ISO", "1GB 7 Days Price (USD)", "1GB 7 Days Code", "Unlimited Lite 5 Days Price", "Unlimited Lite 5 Days Code"],
      ["Australia", "AU", 1.1000000000000001, "esim_1GB_7D_AU", 5, "esim_UL_5D_AU"], ["Malta", "MT", "NA", "n/a", "", null], ["Japan", "JP", 2, "esim_1GB_7D_JP", "-", "-"]],
    Regions: [["Region", "Country"], ["Asia", "Japan"], ["Asia", "Korea"], ["Oceania", "Australia"]],
    Networks: [["Country", "Country Code", "Network", "TADIG", "MCC", "MNC", "Speeds"], ["Australia", "AU", "Example Mobile", "ausex", "505", "01", "4G/5G"], ["Korea", "KR", "Korea One", "", "", "", ""]],
  };

  it("find each plan by its price and code headings", async () => {
    const { rows, warnings } = await readRateSheets(excel(standard), "USD");
    expect(warnings).toEqual([]);
    expect(rows.map(({ sku, line, cost, currency, problems, item }) => [sku, line, cost, currency, problems, item!.family, item!.validityDays, item!.allowances.map(({ amount, isUnlimited }) => amount ?? isUnlimited)])).toEqual([
      ["esim_1GB_7D_AU", 4, 1.1, "USD", [], null, 7, [1000]], ["esim_UL_5D_AU", 4, 5, "USD", [], "Lite", 5, [true]], ["esim_1GB_7D_JP", 6, 2, "USD", [], null, 7, [1000]]]);
    expect(rows[0]!.item!.countries).toEqual([{ code: "AU", kind: "Base", name: "Australia", region: null, networks: [{ name: "Example Mobile", brand: null, tadig: "AUSEX", mccMnc: ["505-01"], technologies: ["4G", "5G"], certainty: "Confirmed" }] }]);
    // No networks are listed for Japan, which is not the same as none.
    expect(rows[2]!.item!.countries[0]!.networks).toBeNull();
    expect(rows[2]!.item).toMatchObject({ hotspot: null, activation: null, throttleKbps: null, hasRoaming: false });
  });

  it("read plans that stand above their columns, and regions with the countries in them", async () => {
    const { rows, warnings } = await readRateSheets(excel({
      "Premium Regions": [["Region", "1GB 7 Days", null, "10GB 30 Days", null], ["", "Price", "SKU", "Price", "SKU"], ["Asia", 3, "p_1", 9, "p_10"], ["Europe", 4, "p_eu", null, null]].map((row, index) => (index === 1 ? ["Region", ...row.slice(1)] : row)),
      Regions: standard.Regions, Networks: standard.Networks, Standard: standard.Standard,
    }), "USD");
    expect(warnings).toEqual([]);
    expect(rows.filter(({ sheet }) => sheet === "Premium Regions").map(({ sku, item, problems }) => [sku, item!.family, item!.validityDays, item!.countries.map(({ code }) => code), problems])).toEqual([
      ["p_1", "Premium", 7, ["JP", "KR"], []], ["p_10", "Premium", 30, ["JP", "KR"], []], ["p_eu", "Premium", 7, [], ["country_code_unknown"]]]);
  });

  it("read the headings of places from the row above, as cells joined over two rows give them", async () => {
    const of = async (...header: unknown[][]) => (await readRateSheets(excel({ A: [...header, ["Australia", "AU", 1, "a", 2, "b"]] as never }), "USD")).rows.map(({ sku, problems, item }) => [sku, problems, item!.name, item!.countries.map(({ code }) => code)]);
    expect(await of(["Country", "ISO", "1GB 7 Days", null, "3GB 30 Days", null], [null, null, "Price", "Code", "Price", "Code"])).toEqual([["a", [], "Australia 1gb 7 days", ["AU"]], ["b", [], "Australia 3gb 30 days", ["AU"]]]);
    // A place is never taken for a plan.
    expect((await of(["Country", "ISO"], [null, null, "Price", "Code"])).slice(0, 1)).toEqual([["a", [], "Australia", ["AU"]]]);
  });

  it("join the lines of one plan, and keep two prices for it apart", async () => {
    const { rows } = await readRateSheets(excel({ A: [["Country", "ISO", "Price", "Code"], ["Australia", "AU", 1, "both"], ["Japan", "JP", 1, "both"], ["Malta", "MT", 1, "two"], ["Malta", "MT", 2, "two"]] }), "USD");
    expect(rows.map(({ sku, cost, item }) => [sku, cost, item!.countries.map(({ code }) => code)])).toEqual([["both", 1, ["AU", "JP"]], ["two", 1, ["MT"]], ["two", 2, ["MT"]]]);
  });

  it("use networks by profile only when the profile is known", async () => {
    const networks = [["ISO", "Network", "Profile"], ["MT", "One", "Profile 1"], ["MT", "Two", "Profile 2"]];
    const of = async (profile: string[]) => (await readRateSheets(excel({ A: [["Country", "ISO", "Price", "Code", ...(profile.length ? ["Profile"] : [])], ["Malta", "MT", 1, "a", ...profile]], Networks: networks }), "USD")).rows[0]!.item!.countries[0]!.networks;
    expect((await of(["Profile 2"]))!.map(({ name }) => name)).toEqual(["Two"]);
    expect(await of([])).toBeNull();
  });

  it("say what they do not understand", async () => {
    const { rows, warnings } = await readRateSheets(excel({
      New: [["Country", "ISO", "1GB Price", "1GB Code", "2GB Price", "3GB Code", "Discount"], ["Australia", "AU", 1, null, 2, "c", 5], ["Japan", "JP", null, "only_code", 1, "x", 0], ["Nowhere", "", 1, "no_iso", 1, "x", 0]], Cover: [["Hello"]],
    }), "USD");
    expect(warnings).toEqual(["column_unknown: New: Discount", "sheet_unknown: Cover", "price_without_code: New: 2GB Price", "code_without_price: New: 3GB Code"]);
    expect(rows.map(({ sku, problems }) => [sku, problems])).toEqual([[null, ["sku_missing"]], ["only_code", ["cost_missing", "currency_invalid"].slice(0, 1)], ["no_iso", ["country_code_unknown"]]]);
    expect((await readRateSheets(excel({ A: [["Country", "ISO", "Price EUR", "Code"], ["Malta", "MT", 1, "a"]] }), "USD")).rows[0]!.problems).toEqual(["currency_differs"]);
    expect(await codeOf(readRateSheets(excel({ A: [["Country", "1GB"], ["Malta", 1]] }), "USD"))).toBe("file_no_prices");
  });

  it("refuse more products than a file may have", async () => {
    const plans = Array.from({ length: 101 }, (_, plan) => [`${plan + 1}GB Price`, `${plan + 1}GB Code`]).flat();
    const lines = Array.from({ length: 1000 }, (_, line) => ["Australia", "AU", ...Array.from({ length: 101 }, (__, plan) => [1, `p_${line}_${plan}`]).flat()]);
    expect(await codeOf(readRateSheets(excel({ A: [["Country", "ISO", ...plans], ...lines] }), "USD"))).toBe("file_too_many_rows");
  }, 30_000);

  it("leave what they do not say as it was", async () => {
    const [sheet] = (await readRateSheets(excel(standard), "USD")).rows;
    const last = { ...sheet!.item!, name: "Ours", hotspot: true, profile: "Profile 1", family: "Fixed" as const, allowances: [{ service: "Data" as const, usedIn: "Standard" as const, amount: 1000, isUnlimited: false, description: "Data" }],
      countries: [{ ...sheet!.item!.countries[0]!, region: "Oceania" }, { code: "NZ", kind: "Roaming" as const, name: "New Zealand", region: null, networks: null }], hasRoaming: true };
    expect(fillingFrom(sheet!.item!, last)).toEqual(last);
    const calls = { service: "Voice" as const, usedIn: null, amount: 100, isUnlimited: false, description: null };
    expect(fillingFrom({ ...sheet!.item!, allowances: [{ ...last.allowances[0]!, amount: 2000 }] }, { ...last, allowances: [...last.allowances, calls] }).allowances).toMatchObject([{ service: "Data", amount: 2000 }, calls]);
    const [home, abroad] = [last.allowances[0]!, { ...last.allowances[0]!, usedIn: "Roaming" as const, amount: 100 }];
    const more = { ...sheet!.item!, allowances: [{ service: "Data" as const, usedIn: null, amount: 2000, isUnlimited: false, description: null }] };
    const merged = (allowances: Item["allowances"]) => fillingFrom(more, { ...last, allowances }).allowances.map(({ service, usedIn, amount }) => [service, usedIn, amount]);
    expect(merged([home, abroad, calls])).toEqual([["Data", "Standard", 2000], ["Data", "Roaming", 100], ["Voice", null, 100]]);
    expect([merged([abroad]), merged([]), merged([{ ...home, usedIn: null }, abroad])]).toEqual([[["Data", "Roaming", 2000]], [["Data", null, 2000]], [["Data", null, 2000], ["Data", "Roaming", 100]]]);
    expect(fillingFrom(sheet!.item!, { ...last, allowances: [home, abroad] }).allowances).toEqual([home, abroad]);
    expect(fillingFrom({ ...sheet!.item!, validityDays: 30, allowances: [] }, last)).toEqual({ ...last, validityDays: 30 });
  });
});

describe("eSIM uploads", () => {
  const database = useDatabase();
  let services: Services;
  let files: MemoryFiles;
  let now: Date;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists cascade");
    now = new Date("2027-01-10T00:00:00.000Z");
    files = new MemoryFiles();
    services = { ...testServices(database.db), now: () => now, files };
  });
  const run = () => runImports(services, async () => {});
  /** A run stops after 25 seconds and the next one goes on, so a large file on a slow computer takes several. */
  const runAll = async (id: string) => {
    for (let times = 0; times < 10; times += 1) {
      await run();
      const { status, failure } = (await findImport(database.db, id))!;
      if (failure || !["Reading", "Comparing", "Approved"].includes(status)) return;
    }
  };
  const send = async (kind: UploadKind, file: string | Uint8Array, change: Partial<Upload> = {}) =>
    startUpload(services, "staff-1", { kind, format: typeof file === "string" ? "csv" : "xlsx", fileName: "test", currency: typeof file === "string" ? null : "USD", families: null, file: typeof file === "string" ? bytes(file) : file, ...change });
  const upload = async (...sent: Parameters<typeof send>) => {
    const started = await send(...sent);
    if (typeof started === "string") throw new Error(started);
    await runAll(started.id);
    return (await findImport(database.db, started.id))!;
  };
  const load = async (...sent: Parameters<typeof send>) => {
    const { id } = await upload(...sent);
    expect(await approveImport(services, "staff-2", id, { reason: "Test", key: await previewKey(database.db, id) })).toBeNull();
    await runAll(id);
    now = new Date(now.getTime() + 60_000);
    return (await findImport(database.db, id))!;
  };
  const items = (...skus: string[]) => `row,sku,name,country_code,country_kind,family\n${skus.map((sku) => { const [code, family = ""] = sku.split(":"); return `product,${code},Plan ${code},,,${family}\ncountry,${code},Australia,AU,Base,\n`; }).join("")}`;
  const shop = async () => {
    const published = await publishedAt(database.db, now);
    return new Map([...(await versionsOf(database.db, published.map(({ versionId }) => versionId))).values()].map((version) => [version.sku, version]));
  };

  it("bring in products without a supplier key, and keep no file", async () => {
    expect(await load("Items", template("Items"))).toMatchObject({ status: "Published", added: 1, rows: 1, source: "Upload", kind: "Items", fileName: "test" });
    const product = (await shop()).get("example_1GB_7D")!;
    expect(product).toMatchObject({ family: "Fixed", hotspot: true });
    expect(await costsAt(database.db, [product.productId], now)).toMatchObject([{ currency: "USD", amount: 1.5 }]);
    expect(files.kept.size).toBe(0);
  });

  it("change nothing until they are approved, and hold back only the lines that are wrong", async () => {
    await load("Items", items("a", "b"));
    const costs = await upload("Costs", "sku,currency,amount\na,USD,1.5\nb,USD,x\nzz,USD,1\na,EUR,2\na,EUR,3\n");
    expect(costs).toMatchObject({ status: "Ready", added: 1, held: 4, rows: 5 });
    expect((await rowsOf(database.db, costs.id, "held", 0, 9)).map(({ page, sku, problems }) => [page, sku, problems])).toEqual([[3, "b", ["amount_invalid"]], [4, "zz", ["sku_unknown"]], [5, "a", ["sku_repeated"]], [6, "a", ["sku_repeated"]]]);
    const ids = [...(await shop()).values()].map(({ productId }) => productId);
    expect(await costsAt(database.db, ids, now)).toEqual([]);
    await approveImport(services, "staff-2", costs.id, { reason: "Test", key: await previewKey(database.db, costs.id) });
    await run();
    expect(await costsAt(database.db, ids, now)).toMatchObject([{ currency: "USD", amount: 1.5 }]);
    expect(await upload("Costs", "sku,currency,amount\na,USD,150\n")).toMatchObject({ held: 1 });
    expect(await upload("Costs", "sku,currency,amount\na,USD,1.50\n")).toMatchObject({ same: 1, added: 0 });
  });

  it("hold back text that cannot be stored, and take the others", async () => {
    const of = (sku: string, name: string) => ({ sku, name, countries: [{ code: "AU", kind: "Base", name: "Australia" }] });
    const done = await upload("Items", "", { format: "json", file: bytes(JSON.stringify([of("a", "A"), of("b", "a\0b"), of("c", "\ud800"), of("d\0", "D")])) });
    expect(done).toMatchObject({ status: "Ready", added: 1, held: 3 });
    const text = await upload("Items", "row,sku,name,country_code,country_kind\nproduct,a\0,A\0,,\ncountry,a\0,Australia\0,AU,Base\n");
    expect(["Ready", "Failed"]).toContain(text.status);
  });

  it("hold back a product that is there twice, also with costs in two currencies", async () => {
    const head = "row,sku,name,country_code,country_kind,cost,cost_currency\n";
    const of = (sku: string, cost: string) => `product,${sku},Plan,,,${cost}\ncountry,${sku},Australia,AU,Base,,\n`;
    expect(await load("Items", head + of("a", "1,USD") + of("a", "1,EUR") + of("b", "1,USD") + of("b", ",") + of("c", "1,USD"))).toMatchObject({ status: "Published", added: 1, held: 4 });
    expect([...(await shop()).keys()]).toEqual(["c"]);
  });

  it("compare a rate sheet again from what it said, when a product changed after staff looked", async () => {
    const nz = { code: "NZ", kind: "Roaming", name: "New Zealand" };
    const product = (change: object) => ({ sku: "a", name: "Ours", hasRoaming: true, countries: [{ code: "AU", kind: "Base", name: "Australia" }, nz], allowances: [{ service: "Data", usedIn: "Standard", amount: 1000, isUnlimited: false }, { service: "Data", usedIn: "Roaming", amount: 100, isUnlimited: false }], ...change });
    const save = (change: object) => load("Items", "", { format: "json", file: bytes(JSON.stringify([product(change)])) });
    await save({});
    const sheet = await upload("Items", excel({ A: [["Country", "ISO", "2GB 7 Days Price", "2GB 7 Days Code"], ["Australia", "AU", 1, "a"]] }));
    await save({ name: "Newer", countries: [{ code: "AU", kind: "Base", name: "Australia" }, nz, { code: "FJ", kind: "Roaming", name: "Fiji" }] });
    for (const status of ["Ready", "Published"]) {
      expect(await approveImport(services, "staff-2", sheet.id, { reason: "x", key: await previewKey(database.db, sheet.id) })).toBeNull();
      await run();
      expect(await findImport(database.db, sheet.id)).toMatchObject({ status });
    }
    now = new Date(now.getTime() + 60_000);
    const saved = (await shop()).get("a")!;
    expect(saved).toMatchObject({ name: "Newer", validityDays: 7 });
    expect(saved.countries.map(({ code }) => code)).toEqual(["AU", "FJ", "NZ"]);
    expect(saved.allowances.map(({ usedIn, amount }) => [usedIn, amount])).toEqual([["Roaming", 100], ["Standard", 2000]]);
  });

  it("show costs again when they changed after staff looked", async () => {
    await load("Items", items("a"));
    await load("Costs", "sku,currency,amount\na,USD,2\n");
    const [dear, cheap] = [await upload("Costs", "sku,currency,amount\na,USD,8\n"), await upload("Costs", "sku,currency,amount\na,USD,0.5\n")];
    for (const { id } of [cheap, dear]) { await approveImport(services, "staff-2", id, { reason: "x", key: await previewKey(database.db, id) }); await run(); now = new Date(now.getTime() + 60_000); }
    expect(await findImport(database.db, dear.id)).toMatchObject({ status: "Ready", held: 1 });
    expect(await costsAt(database.db, [(await shop()).get("a")!.productId], now)).toMatchObject([{ amount: 0.5 }]);
  });

  it("make selling prices a draft that nobody is charged", async () => {
    await load("Items", items("a"));
    const done = await load("Retail", "sku,currency,amount\na,AUD,4.90\na,JPY,480\n", { fileName: "Prices.csv" });
    expect(done).toMatchObject({ status: "Published", added: 2 });
    const { productId } = (await shop()).get("a")!;
    expect(await pricesAt(database.db, [productId], "AUD", now)).toEqual([]);
    expect(await database.db.query(`select d.name, d.created_by as by, i.currency, i.amount_minor as amount from esim.price_drafts d join esim.price_draft_items i on i.draft_id = d.id where d.import_id = $1 order by 3`, [done.id]))
      .toEqual([{ name: "Prices.csv", by: "staff-2", currency: "AUD", amount: 490 }, { name: "Prices.csv", by: "staff-2", currency: "JPY", amount: 480 }]);
  });

  it("show what a complete list no longer has, for its own families only", async () => {
    await load("Items", items("fixed:Fixed", "long:Long Duration", "premium:Premium", "unknown"));
    const sheet = excel({ "Standard Fixed": [["Country", "ISO", "Price", "Code"], ["Australia", "AU", 1, "fixed"]] });
    const replacement = await load("Items", sheet, { families: ["Fixed", "Long Duration"] });
    expect((await missingFrom(database.db, replacement.id, now)).map(({ sku }) => sku)).toEqual(["long"]);
    expect([...(await shop()).keys()].sort()).toEqual(["fixed", "long", "premium", "unknown"]);
    // The same file without saying what it is a list of.
    const plain = await upload("Items", sheet);
    expect(plain.id).not.toBe(replacement.id);
    expect(await missingFrom(database.db, plain.id, now)).toEqual([]);
  });

  it("do not take the same file twice, unless the first came to nothing", async () => {
    const [one, two] = await Promise.all([send("Items", items("a")), send("Items", items("a"))]) as [{ id: string }, { id: string }];
    expect(two.id).toBe(one.id);
    expect(files.kept.size).toBe(1);
    await run();
    expect(await send("Items", items("a"))).toEqual(one);
    expect(await discardImport(services, "staff-1", one.id, "No")).toBeNull();
    const again = await send("Items", items("a")) as { id: string };
    expect(again.id).not.toBe(one.id);
    expect(await discardImport(services, "staff-1", again.id, "No")).toBeNull();
    expect(files.kept.size).toBe(0);
  });

  it("fail as a whole when the file cannot be read, and leave everything as it was", async () => {
    await load("Items", items("a"));
    // After enough good lines that some were saved.
    const broken = await upload("Costs", `sku,currency,amount\n${"a,USD,1\n".repeat(1500)}"a`);
    expect(broken).toMatchObject({ status: "Failed", failure: "file_quotes_invalid" });
    expect(await approveImport(services, "staff-2", broken.id, { reason: "x", key: await previewKey(database.db, broken.id) })).toBe("import_not_ready");
    expect(await upload("Items", new Uint8Array([1, 2, 3]))).toMatchObject({ status: "Failed", failure: "file_not_excel" });
    expect(files.kept.size).toBe(0);
    expect([...(await shop()).keys()]).toEqual(["a"]);
  });

  it("start again when a run was cut off", async () => {
    const { id } = await send("Items", items("a", "b")) as { id: string };
    await database.db.run("insert into esim.import_rows (import_id, number, page, checksum, problems) values ($1, 1, 1, repeat('a', 64), '{}')", [id]);
    await database.db.run("update esim.imports set lease = gen_random_uuid(), leased_until = $2 where id = $1", [id, new Date(now.getTime() + 1000)]);
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Reading" });
    now = new Date(now.getTime() + 2000);
    await run();
    expect(await findImport(database.db, id)).toMatchObject({ status: "Ready", rows: 2, added: 2 });
  });

  it("are refused when they make no sense", async () => {
    expect(await send("Costs", "")).toBe("upload_empty");
    expect(await send("Costs", new Uint8Array([1]))).toBe("upload_invalid");
    expect(await send("Costs", "a", { currency: "USD" })).toBe("upload_invalid");
    expect(await send("Costs", "a", { families: ["Fixed"] })).toBe("upload_invalid");
    expect(await send("Items", new Uint8Array([1]), { currency: null })).toBe("upload_currency_required");
    expect(await send("Items", new Uint8Array(10_000_001))).toBe("upload_too_large");
  });

  it("take 50,000 prices, and publish them together", async () => {
    await load("Items", items(...Array.from({ length: 1000 }, (_, index) => `s${index}`)));
    const currencies = allCurrencies.slice(0, 50);
    const text = `sku,currency,amount\n${currencies.flatMap((currency) => Array.from({ length: 1000 }, (_, index) => `s${index},${currency},${index + 1}\n`)).join("")}`;
    expect(await load("Retail", text)).toMatchObject({ status: "Published", rows: 50_000, added: 50_000, held: 0 });
    expect(await database.db.one("select count(*) as count from esim.price_draft_items")).toEqual({ count: 50_000 });
  }, 60_000);

  it("take 50,000 lines of products", async () => {
    const started = Date.now();
    const done = await load("Items", items(...Array.from({ length: 25_000 }, (_, index) => `p${index}`)));
    expect(done).toMatchObject({ status: "Published", rows: 25_000, added: 25_000 });
    expect((await publishedAt(database.db, now)).length).toBe(25_000);
    console.log(`50,000 lines of products took ${Date.now() - started} ms`);
  }, 110_000);
});
