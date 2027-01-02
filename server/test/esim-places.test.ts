import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { locales } from "../src/consumer/rules.ts";
import { listGroups, listPlaces, placeName, plansInGroups, saveCode, unknownCodes } from "../src/esim/places.ts";
import { clearShop, country, data, sell as sellPlan } from "./esim-shop.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";

for (const name of ["info", "warn", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {});
const origin = "https://admin.example.test";
const now = new Date("2027-02-01T00:00:00.000Z");
const requested = ["Europe & UK", "Balkans", "Asia Pacific", "Caribbean", "Central Asia", "North America", "South America", "Middle East", "South East Asia", "Africa", "Europe", "Oceania", "Central America", "Nordic countries", "Gulf states", "Pacific islands", "Global"];

describe("where eSIMs can be bought for", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await clearShop(database.db);
  });
  const sell = (base: string[], change: Parameters<typeof sellPlan>[3] = {}) => sellPlan(database.db, now, base, change);
  const get = async (query = "?currency=AUD", headers: Record<string, string> = {}, change: object = {}) => testClient(database.db, { now: () => now, ...change }).send("GET", `/esims/places${query}`, undefined, headers);
  type Body = { countries: { code: string; name: string; aliases: string[]; isAvailable: boolean; fromAmount: number | null }[]; regions: { key: string; name: string; countries: string[] }[] };
  const seen = async () => (await get()).body as unknown as Body;

  it("has every region that was asked for, each found with one country for sale and hidden with none", async () => {
    const groups = await listGroups(database.db);
    expect(groups.filter(({ kind }) => kind === "Region").map(({ names }) => names["en-AU"]).sort()).toEqual([...requested].sort());
    expect((await seen()).regions).toEqual([]);
    for (const group of groups) {
      expect(Object.keys(group.names).sort(), group.key).toEqual(locales.map(({ code }) => code).sort());
      await clearShop(database.db);
      const [first, ...others] = group.places;
      await sell([first!]);
      const { countries, regions } = await seen();
      expect(regions.find(({ key }) => key === group.key)?.countries, group.key).toEqual(group.places);
      // The others are there, and are not for sale.
      expect(countries.filter(({ code }) => others.includes(code)).every(({ isAvailable, fromAmount }) => !isAvailable && fromAmount === null), group.key).toBe(true);
      expect(countries.find(({ code }) => code === first)).toMatchObject({ isAvailable: true, fromAmount: 5 });
      for (const other of groups) expect(regions.some(({ key }) => key === other.key), `${group.key} ${other.key}`).toBe(other.places.includes(first!));
    }
  });

  it("leads from what people type to the right country, in every language", async () => {
    const { countries } = await seen();
    const of = (alias: string) => countries.filter(({ aliases }) => aliases.includes(alias)).map(({ code }) => code);
    expect(["Bali", "Phuket", "Dubai", "巴厘岛", "دبي"].map(of)).toEqual([["ID"], ["TH"], ["AE"], ["ID"], ["AE"]]);
    const nameOf = (code: string) => countries.find((one) => one.code === code)?.name;
    expect(["MA", "MT", "CY", "NCY", "HK", "GB"].map(nameOf)).toEqual(["Morocco", "Malta", "Cyprus", "Northern Cyprus", "Hong Kong", "United Kingdom"]);
    const german = (await get("?currency=AUD", { "accept-language": "de" })).body as unknown as Body;
    expect(["MA", "NCY"].map((code) => german.countries.find((one) => one.code === code)?.name)).toEqual(["Marokko", "Nordzypern"]);
    for (const { code, names, aliases } of await listPlaces(database.db)) {
      for (const locale of locales) expect(placeName(code, names, locale.code), `${code} ${locale.code}`).not.toBe(code);
      expect(aliases.every((alias) => of(alias).length === 1), code).toBe(true);
    }
  });

  it("trusts coverage alone, and counts a plan once in every region of its countries", async () => {
    await sell(["MT"], { prices: { AUD: 400 }, countries: [{ ...country("MT"), region: "Africa" }] });
    await sell(["GB", "FR", "DE"]);
    const { countries, regions } = await seen();
    expect(countries.filter(({ isAvailable }) => isAvailable).map(({ code }) => code)).toEqual(["DE", "FR", "GB", "MT"]);
    expect(regions.map(({ key }) => key)).toEqual(["europe-uk", "europe", "global"]);
    expect(Object.fromEntries(await plansInGroups(database.db, now, "AUD"))).toEqual({ "europe-uk": 2, europe: 2, global: 2 });
  });

  it("counts roaming only with data for it, and keeps the lowest price", async () => {
    await sell(["AU"], { roaming: ["NZ"], allowances: [{ ...data, usedIn: "Standard" }] });
    expect((await seen()).countries.filter(({ isAvailable }) => isAvailable).map(({ code }) => code)).toEqual(["AU"]);
    // Data that nobody has said the place of is for home.
    await sell(["AU"], { roaming: ["TO"], allowances: [data] });
    await sell(["AU"], { roaming: ["NZ", "FJ"], prices: { AUD: 900 }, allowances: [{ ...data, usedIn: "Standard" }, { ...data, usedIn: "Roaming", amount: 100 }] });
    await sell(["FJ"], { allowances: [{ ...data, amount: 0 }] });
    await sell(["TO"], { allowances: [{ ...data, service: "Voice" }] });
    await sell(["WS"], { allowances: [{ ...data, amount: null, isUnlimited: null }] });
    expect((await seen()).countries.filter(({ isAvailable }) => isAvailable).map(({ code, fromAmount }) => [code, fromAmount])).toEqual([["AU", 5], ["FJ", 9], ["NZ", 9]]);
  });

  it("never sells a supplier's own code as somewhere else until staff say what it is", async () => {
    await sell(["CYN"]);
    expect((await seen()).countries.filter(({ isAvailable }) => isAvailable)).toEqual([]);
    expect(await unknownCodes(database.db, now)).toEqual([{ code: "CYN", name: "CYN", products: 1 }]);
    const services = { ...testServices(database.db), now: () => now };
    expect(await saveCode(services, "staff-1", "CYN", "XX")).toBe("place_unknown");
    expect(await saveCode(services, "staff-1", "MT", "MA")).toBe("code_used");
    expect(await saveCode(services, "staff-1", "CYN", "NCY")).toBeNull();
    expect((await seen()).countries.filter(({ isAvailable }) => isAvailable).map(({ code }) => code)).toEqual(["NCY"]);
    expect(await unknownCodes(database.db, now)).toEqual([]);
  });

  it("answers as described, and only while eSIMs are on", async () => {
    await sell(["AU"]);
    const answer = await get();
    expect(answer.status).toBe(200);
    expectSchema(described("GET", "/esims/places").responses["200"]!.content!["application/json"]!.schema, [answer.body], "places");
    for (const query of ["", "?currency=aud", "?currency=XXQ"]) expect(await get(query), query).toMatchObject({ status: 400, body: { code: "currency_invalid" } });
    expect(await get(undefined, {}, { esimsEnabled: false })).toMatchObject({ status: 404, body: { code: "esims_off" } });
  });

  describe("for staff", () => {
    const site = (role: string) => {
      const app = createAdminApp({ ...testServices(database.db), now: () => now, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: [role], needsTwoStep: false }) }, {} as StaffSignIn);
      const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
      return {
        get: async (path: string) => read(await app.request(`${origin}/staff/esims/places${path}`)),
        post: async (path: string, form: Record<string, string>) => read(await app.request(`${origin}/staff/esims/places${path}`, { method: "POST", body: new URLSearchParams(form), headers: { origin } })),
      };
    };
    const [editor, viewer] = [() => site("esim-editor"), () => site("esim-viewer")];
    const form = { seen: "0", kind: "Collection", sort: "500", shown: "yes", places: "jp, kr", "name-en-AU": "Japan & Korea", "name-de": "Japan und Korea", aliases: "Tokyo and Seoul\n\nFar East", assetKey: "fallback.collection" };

    it("makes, changes and hides a collection, and keeps who did it", async () => {
      await sell(["KR"]);
      expect(await editor().post("/groups/new", { ...form, key: "japan-korea" })).toMatchObject({ status: 303, location: "/staff/esims/places/groups/japan-korea?done=saved" });
      expect((await seen()).regions.at(-1)).toEqual({ key: "japan-korea", kind: "Collection", name: "Japan & Korea", aliases: ["Tokyo and Seoul", "Far East"], assetKey: "fallback.collection", countries: ["JP", "KR"] });
      expect(await editor().post("/groups/japan-korea", { ...form, sort: "1" })).toMatchObject({ status: 409, html: expect.stringContaining("Somebody else changed it") });
      const seenNow = /name="seen" value="(\d+)"/.exec((await editor().get("/groups/japan-korea")).html)![1]!;
      expect((await editor().post("/groups/japan-korea", { ...form, seen: seenNow, shown: "no", places: "KR" })).status).toBe(303);
      expect((await seen()).regions.some(({ key }) => key === "japan-korea")).toBe(false);
      expect((await viewer().get("/groups/japan-korea")).html).toMatch(/Changes[\s\S]*(Is shown, Places|Places, Is shown)[\s\S]*staff-1[\s\S]*Added/);
      expect((await viewer().get("")).html).toMatch(/Japan &amp; Korea[\s\S]*Hidden/);
    });

    it("refuses what cannot be right, and gives back what was typed", async () => {
      for (const [change, text] of [[{ key: "Japan" }, "small letters"], [{ key: "new" }, "already used"], [{ key: "europe" }, "already used"], [{ places: "JP ZZ" }, "codes of countries"], [{ places: "" }, "codes of countries"], [{ "name-en-AU": "" }, "English name"], [{ sort: "x" }, "whole number"], [{ assetKey: "https://x.test/a.png" }, "Choose a picture"], [{ assetKey: "../a" }, "Choose a picture"], [{ assetKey: "region.atlantis" }, "Choose a picture"], [{ assetKey: "constructor" }, "Choose a picture"]] as const) {
        expect(await editor().post("/groups/new", { ...form, key: "a-b", ...change }), JSON.stringify(change)).toMatchObject({ status: 400, html: expect.stringMatching(new RegExp(`${text}[\\s\\S]*Japan und Korea`)) });
      }
      expect((await viewer().post("/groups/new", { ...form, key: "a-b" })).status).toBe(403);
      // Those who may only look see everything that is saved, without a form.
      const shown = (await viewer().get("/groups/japan-korea")).html;
      expect(shown).toMatch(/Kind[\s\S]*Collection[\s\S]*Shown to customers[\s\S]*No[\s\S]*countries\/KR[\s\S]*Name, [\s\S]*Japan &amp; Korea[\s\S]*Other names[\s\S]*Picture/);
      expect(shown).not.toContain("<form class=\"panel\"");
      expect((await viewer().get("/countries/GB")).html).toMatch(/Other names[\s\S]*UK[\s\S]*Picture[\s\S]*flag\.gb/);
      for (const path of ["/groups/new", "/countries/new"]) expect((await viewer().get(path)).status).toBe(403);
      for (const path of ["/groups/none", "/countries/QQ"]) expect((await viewer().get(path)).status).toBe(404);
    });

    it("changes a country, and adds one of our own", async () => {
      const place = { seen: "0", "name-en-AU": "", aliases: "Bali\nUbud", assetKey: "flag.id" };
      expect((await editor().post("/countries/ID", place)).status).toBe(303);
      expect((await seen()).countries.find(({ code }) => code === "ID")).toMatchObject({ name: "Indonesia", aliases: ["Bali", "Ubud"] });
      expect(await editor().post("/countries/new", { ...place, code: "ic" })).toMatchObject({ status: 303 });
      expect(await editor().post("/countries/new", { ...place, code: "X-CRUISE" })).toMatchObject({ status: 400, html: expect.stringContaining("English name") });
      expect(await editor().post("/countries/new", { ...place, code: "X-CRUISE", "name-en-AU": "At sea" })).toMatchObject({ status: 303 });
      expect(await editor().post("/countries/new", { ...place, code: "FR" })).toMatchObject({ status: 400, html: expect.stringContaining("already a country") });
      // The global region has every place, also a new one.
      expect((await listGroups(database.db)).find(({ key }) => key === "global")!.places).toContain("X-CRUISE");
      await database.db.run("delete from esim.places where code in ('X-CRUISE', 'IC')");
    });

    it("gives a supplier's code a country", async () => {
      await sell(["CYN"]);
      expect((await viewer().get("")).html).toMatch(/Unknown supplier codes[\s\S]*CYN/);
      expect(await editor().post("/codes", { supplierCode: "CYN", placeCode: "zz" })).toMatchObject({ status: 400 });
      expect((await editor().post("/codes", { supplierCode: "CYN", placeCode: "ncy" })).status).toBe(303);
      expect((await viewer().get("")).html).toMatch(/Every published product[\s\S]*CYN[\s\S]*NCY/);
      expect((await editor().post("/codes", { supplierCode: "CYN" })).status).toBe(303);
      expect((await unknownCodes(database.db, now)).length).toBe(1);
    });
  });
});
