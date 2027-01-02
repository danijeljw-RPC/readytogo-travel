import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { publish, saveItems } from "../src/esim/catalogue.ts";
import type { Item } from "../src/esim/items.ts";
import { countUnmet, forgetUnmet, unmetIn } from "../src/esim/unmet.ts";
import { stopSales } from "../src/esim/shop.ts";
import { clearShop, country, data, sell } from "./esim-shop.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";

const start = new Date("2027-02-10T00:00:00.000Z");

describe("searches that no single plan covers", () => {
  const database = useDatabase();
  let now = start;
  beforeEach(async () => {
    vi.restoreAllMocks();
    now = start;
    await clearShop(database.db);
    await database.db.run("truncate esim.unmet_searches");
  });
  const search = async (places: string[], body: object = {}) => {
    const answer = await testClient(database.db, { now: () => now }).send("POST", "/esims/search", { currency: "AUD", stops: places.map((place) => ({ place })), from: "2027-03-01", to: "2027-03-07", travellers: [{}], ...body });
    expect(answer.status).toBe(200);
    return answer.body.travellers[0];
  };
  const counted = () => database.db.query("select month::text, kind, places, lacking, searches from esim.unmet_searches order by month, places, kind");
  const page = async (path = "", roles = ["esim-viewer"]) => {
    const app = createAdminApp({ ...testServices(database.db), now: () => now, authenticate: async () => ({ subject: "s", email: "s@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const answer = await app.request(`http://admin.example/staff/esims/unmet${path}`);
    return { status: answer.status, text: await answer.text() };
  };
  const plan = (base: string[], change: Parameters<typeof sell>[3] = {}) => sell(database.db, start, base, { activation: "OnFirstUse", validityDays: 30, ...change });

  it("are counted by combination and month, and say nothing of who searched", async () => {
    await plan(["JP"], { allowances: [{ ...data, amount: null, isUnlimited: true }] });
    await plan(["KR"]);
    await search(["KR", "JP"]);
    await search(["JP", "KR", "JP"], { travellers: [{ count: 3 }], from: "2027-04-01", to: "2027-04-02" });
    await search(["ID", "SG", "JP"]);
    await search(["JP", "KR"], { travellers: [{}, { data: { isUnlimited: true } }] });
    now = new Date("2027-03-01T00:00:00.000Z");
    await search(["JP", "KR"], { from: "2027-03-02" });
    expect(await counted()).toEqual([
      { month: "2027-02-01", kind: "NoPlan", places: ["ID", "JP", "SG"], lacking: ["ID", "SG"], searches: 1 },
      { month: "2027-02-01", kind: "NotEnough", places: ["JP", "KR"], lacking: ["KR"], searches: 1 },
      { month: "2027-02-01", kind: "SeveralPlans", places: ["JP", "KR"], lacking: [], searches: 2 },
      { month: "2027-03-01", kind: "SeveralPlans", places: ["JP", "KR"], lacking: [], searches: 1 },
    ]);
    expect((await database.db.query<{ name: string }>("select column_name as name from information_schema.columns where table_schema = 'esim' and table_name = 'unmet_searches'")).map(({ name }) => name).sort())
      .toEqual(["key", "kind", "lacking", "month", "places", "searches"]);
  });

  it("are not those that one plan covers, or that still need an answer", async () => {
    await plan(["JP", "KR"], { validityDays: 5 });
    await plan(["FR"], { activation: null });
    // The same plan twice.
    expect((await search(["JP", "KR"])).options[0]).toMatchObject({ coversTrip: true, bundleCount: 2 });
    await search(["FR"], { from: undefined, to: undefined, days: 3 });
    await search(["FR"], { from: undefined, to: undefined });
    expect(await counted()).toEqual([]);
    expect(unmetIn(["FR"], false, [{ gaps: [{ place: "FR", firstDay: 0, lastDay: 1, reason: "dates_needed" }], options: [], isCoveredByOne: () => false }])).toBeNull();
    expect(unmetIn(["FR"], true, [{ gaps: [{ place: "FR", firstDay: 0, lastDay: 1, reason: "activation_unknown" }], options: [], isCoveredByOne: () => false }])).toMatchObject({ kind: "NotEnough" });
  });

  it("are not those that one plan covers, however many cheaper ways there are with several", async () => {
    for (let pair = 1; pair <= 6; pair++) {
      for (const place of ["JP", "KR"]) await plan([place], { profile: `${pair}`, prices: { AUD: 100 + pair } });
    }
    const days = { from: "2027-03-01", to: "2027-03-03" };
    await plan(["JP", "KR"], { profile: "R", validityDays: 1, prices: { AUD: 9000 }, allowances: [{ ...data, amount: null, isUnlimited: true }] });
    const found = await search(["JP", "KR"], days);
    expect(found.options.every(({ bundles }: { bundles: { planId: string }[] }) => new Set(bundles.map(({ planId }) => planId)).size > 1)).toBe(true);
    expect(await counted()).toEqual([]);
  });

  it("are not counted when nobody can say whether one plan covers them", () => {
    const options = [{ bundles: ["a", "b"].map((productId) => ({ productId, firstDay: 0, lastDay: 1, places: ["FR"] })), amountMinor: 1, installations: 1, fastMegabytes: null, amountPerGigabyte: null, gaps: [] }];
    const answers = (...found: (boolean | null)[]) => unmetIn(["FR"], true, found.map((one) => ({ gaps: [], options, isCoveredByOne: () => one })));
    expect(answers(null)).toBeNull();
    expect(answers(true, null)).toBeNull();
    // One traveller that no single plan is enough for is enough to know.
    expect(answers(null, false)).toMatchObject({ kind: "SeveralPlans" });
  });

  it("do not keep the customer from an answer, and are forgotten after two years", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await countUnmet({ ...database.db, run: async () => { throw new Error("down"); } }, now, { kind: "NoPlan", places: ["JP"], lacking: ["JP"] });
    expect(console.error).toHaveBeenCalledOnce();
    await search(["JP"]);
    now = new Date("2029-02-28T00:00:00.000Z");
    await forgetUnmet({ db: database.db, now: () => now });
    expect(await counted()).toHaveLength(1);
    now = new Date("2029-03-01T00:00:00.000Z");
    await forgetUnmet({ db: database.db, now: () => now });
    expect(await counted()).toEqual([]);
  });

  it("are shown to staff with the most frequent first", async () => {
    await plan(["JP"]);
    for (const places of [["JP", "KR"], ["ID", "SG"], ["ID", "SG"]]) await search(places);
    const { text } = await page();
    expect(text.indexOf("Indonesia, Singapore")).toBeGreaterThan(0);
    expect(text.indexOf("Indonesia, Singapore")).toBeLessThan(text.indexOf("Japan, South Korea"));
    expect((await page("?place=jp")).text).not.toContain("Indonesia, Singapore");
    expect((await page("?kind=SeveralPlans")).text).toContain("No unmet searches.");
    expect((await page("/download")).text).toContain('ID SG,"Indonesia, Singapore",2,No plan,"Indonesia, Singapore",0');
    now = new Date("2027-05-01T00:00:00.000Z");
    expect((await page()).text).toContain("No unmet searches.");
    expect((await page("?months=12")).text).toContain("Indonesia, Singapore");
    expect((await page("", ["support-agent"])).status).toBe(403);
  });

  it("are also those in one country that take different plans", async () => {
    await plan(["FR"], { validityDays: 21, activation: "OnAssignment" });
    await plan(["FR"], { validityDays: 2 });
    const found = await search(["FR"], { from: "2027-02-10", to: "2027-03-11" });
    expect(found.gaps).toEqual([]);
    expect(found.options[0].coversTrip).toBe(true);
    expect(await counted()).toMatchObject([{ kind: "SeveralPlans", places: ["FR"], lacking: [], searches: 1 }]);
    await search(["FR"], { from: "2027-02-10", to: "2027-02-20" });
    expect(await counted()).toHaveLength(1);
  });

  it("count the plans that have data in all of the places", async () => {
    const roaming = { ...data, usedIn: "Roaming" as const };
    await plan(["JP"], { roaming: ["KR"] });
    await plan(["JP"], { roaming: ["KR"], allowances: [data, { ...roaming, amount: 0 }] });
    await plan(["JP"], { roaming: ["KR"], allowances: [data, { ...roaming, amount: null }] });
    await plan(["JP"], { roaming: ["KR"], allowances: [roaming] });
    await search(["JP", "KR"]);
    const counts = async () => (await page("/download")).text.trim().split("\r\n").slice(1).map((line) => line.split(",").at(-1));
    expect(await counts()).toEqual(["0"]);
    await plan(["JP"], { roaming: ["KR"], allowances: [data, roaming] });
    await plan(["JP", "KR"]);
    expect(await counts()).toEqual(["2"]);
  });

  it("end once a custom bundle has confirmed coverage, a price and a known start", async () => {
    const places = ["JP", "KR"];
    const standard = await plan(["JP"]);
    const account = (await database.db.one<{ id: number }>("select id from esim.supplier_accounts"))!.id;
    const list = (await database.db.one<{ id: number }>("select id from esim.price_lists"))!.id;
    const item: Item = {
      sku: "esim_5GB_30D_P1_ORG42_R2-A3F7E9C1", name: "Japan & South Korea", description: null, groups: [], family: null, tier: null, profile: "P1", validityDays: 30, activation: null, highSpeed: null, throttleKbps: null, hotspot: null,
      technologies: null, allowances: [data], countries: [country("JP")], hasRoaming: false, translations: [],
    };
    const save = async (change: Partial<Item>, isPublished = true) => {
      const made = (await saveItems(database.db, account, [{ ...item, ...change }], { source: "Staff", createdBy: "x", at: now })).get(item.sku)!;
      if (isPublished) await publish(database.db, [{ productId: made.productId, versionId: made.versionId }], { startsAt: now, reason: "x", createdBy: "x", at: now });
      return made.productId;
    };
    const reasons = async () => { const { gaps } = await search(places, { from: undefined, to: undefined, days: 7 }); return gaps.map(({ place, reason }: { place: string; reason: string }) => `${place} ${reason}`); };
    const korea = [country("JP"), country("KR")];
    // It is in the catalogue, but not published.
    const id = await save({ countries: korea }, false);
    expect(await reasons()).toEqual(["KR no_plan"]);
    // What its name promises does not count.
    await save({});
    expect(await reasons()).toEqual(["KR no_plan"]);
    await save({ countries: korea });
    expect(await reasons()).toEqual(["KR no_price"]);
    await database.db.run("insert into esim.price_list_items (list_id, product_id, currency, amount_minor) values ($1, $2, 'AUD', 2500)", [list, id]);
    expect(await reasons()).toEqual(["KR not_for_sale"]);
    expect(await stopSales({ db: database.db, now: () => now }, "staff-1", "Custom", false, "Agreed")).toBeNull();
    expect(await reasons()).toEqual(["KR activation_unknown"]);
    await save({ countries: korea, activation: "OnFirstUse" });
    const before = (await counted()).length;
    const found = await search(places);
    expect(found.gaps).toEqual([]);
    expect(found.options[found.ranking.fewestInstallations[0]].bundles).toMatchObject([{ planId: id, places }]);
    expect(await counted()).toHaveLength(before);
    expect(standard.productId).not.toBe(id);
    expect((await page()).text).toMatch(/Japan, South Korea<\/div>.*<div>1<\/div><\/td><\/tr>/);
  });
});
