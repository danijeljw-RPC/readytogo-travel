import { beforeEach, describe, expect, it } from "vitest";
import { listGroups } from "../src/esim/places.ts";
import { clearShop, country, data, sell as sellPlan } from "./esim-shop.ts";
import { testClient, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";

const now = new Date("2027-02-01T00:00:00.000Z");
interface Plan { id: string; name: string; amount: number; places: string[]; roamingPlaces: string[]; placeCount: number }

describe("the eSIM plans that customers browse", () => {
  const database = useDatabase();
  beforeEach(() => clearShop(database.db));
  const sell = (name: string, base: string[], change: Parameters<typeof sellPlan>[3] = {}) => sellPlan(database.db, now, base, { name, ...change });
  const send = (path: string, headers: Record<string, string> = {}, change: object = {}) => testClient(database.db, { now: () => now, ...change }).send("GET", `/esims/${path}`, undefined, headers);
  const list = async (query: string) => (await send(`plans?currency=AUD&${query}`)).body as unknown as { total: number; plans: Plan[] };
  const names = async (query: string) => (await list(query)).plans.map(({ name }) => name);

  it("start with what covers the most, then with the cheapest", async () => {
    const nordic = (await listGroups(database.db)).find(({ key }) => key === "nordic")!.places;
    await sell("One country", nordic.slice(0, 1), { prices: { AUD: 100 } });
    await sell("All of them", [...nordic, "DE"], { prices: { AUD: 900 } });
    await sell("Also one", nordic.slice(0, 1), { prices: { AUD: 50 } });
    await sell("Elsewhere", ["JP"]);
    await sell("In yen", nordic, { prices: { JPY: 100 } });
    expect(await names("region=nordic")).toEqual(["All of them", "Also one", "One country"]);
    expect((await list("region=nordic")).plans[0]).toMatchObject({ places: nordic, placeCount: nordic.length + 1, amount: 9 });
    expect(await names(`place=${nordic[0]}`)).toEqual(["Also one", "One country", "All of them"]);
    expect(await names("place=FR")).toEqual([]);
    for (const query of ["", "place=FR&region=nordic", "place=FR&data=much", "place=FR&page=0"]) expect((await send(`plans?currency=AUD&${query}`)).status, query).toBe(400);
    expect(await send("plans?currency=AUD&place=XX")).toMatchObject({ status: 404, body: { code: "place_unknown" } });
    expect(await send("plans?currency=AUD&region=atlantis")).toMatchObject({ status: 404, body: { code: "place_unknown" } });
  });

  it("come in pages, and by kind of data", async () => {
    for (let index = 0; index < 31; index += 1) await sell(`Plan ${index}`, ["FR"], { prices: { AUD: 100 + index } });
    await sell("Endless", ["FR"], { allowances: [{ ...data, amount: null, isUnlimited: true }], prices: { AUD: 5000 } });
    expect(await list("place=FR")).toMatchObject({ total: 32, plans: { length: 30 } });
    expect(await names("place=FR&page=2")).toEqual(["Plan 30", "Endless"]);
    expect(await names("place=FR&data=unlimited")).toEqual(["Endless"]);
    expect((await list("place=FR&data=fixed")).total).toBe(31);
  });

  it("are unlimited by the data that counts where the customer goes", async () => {
    const endless = { ...data, amount: null, isUnlimited: true };
    await sell("Endless at home", ["FR"], { roaming: ["GB"], allowances: [endless, { ...data, usedIn: "Roaming", amount: 500 }] });
    await sell("Endless abroad", ["IT"], { roaming: ["GB"], allowances: [data, { ...endless, usedIn: "Roaming" }], prices: { AUD: 5000 } });
    for (const [query, unlimited, fixed] of [["place=GB", ["Endless abroad"], ["Endless at home"]], ["place=FR", ["Endless at home"], []], ["place=IT", [], ["Endless abroad"]]] as const) {
      expect([await names(`${query}&data=unlimited`), await names(`${query}&data=fixed`)], query).toEqual([unlimited, fixed]);
    }
    expect((await list("place=GB")).plans.map(({ name, roamingPlaces }) => [name, roamingPlaces])).toEqual([["Endless at home", ["GB"]], ["Endless abroad", ["GB"]]]);
    expect((await list("place=FR")).plans).toMatchObject([{ places: ["FR"], roamingPlaces: [] }]);
    // For more than one place it has to be so in all that the plan covers.
    const region = (await listGroups(database.db)).find(({ places }) => places.includes("FR") && places.includes("GB"))!.key;
    expect(await names(`region=${region}&data=unlimited`)).toEqual([]);
  });

  it("say where they work and on which networks, and which of them are only possible", async () => {
    const network = { brand: null, tadig: null, mccMnc: [] };
    const details = async (id: string, currency = "AUD") => send(`plans/${id}?currency=${currency}`);
    const full = await sell("Full", [], {
      hasRoaming: true, allowances: [data, { ...data, usedIn: "Roaming", amount: 500 }], family: "Plus", throttleKbps: 256, hotspot: true, technologies: ["4G", "5G"], highSpeed: { megabytes: 1000, per: "24 hours" }, activation: "OnFirstUse",
      countries: [{ ...country("FR"), networks: [{ ...network, name: "Orange", technologies: ["5G"], certainty: "Confirmed" }, { ...network, name: "SFR", technologies: null, certainty: "Possible" }] }, country("IT"), country("GB", "Roaming"), { ...country("FR", "Roaming"), networks: [] }],
    });
    const { body } = await details(full.productId);
    expect(body).toMatchObject({ name: "Full", placeCount: 3, countries: [
      { place: "FR", isRoaming: false, networks: [{ name: "Orange", technologies: ["5G"], certainty: "Confirmed" }, { name: "SFR", technologies: null, certainty: "Possible" }] },
      { place: "GB", isRoaming: true, networks: null }, { place: "IT", isRoaming: false, networks: null }] });
    // Without data for it, a country is not one where the plan works.
    const bare = await sell("Bare", ["FR"], { roaming: ["GB"], validityDays: null });
    const abroad = await sell("Abroad", ["FR"], { roaming: ["GB"], allowances: [{ ...data, usedIn: "Roaming", amount: null, isUnlimited: true }] });
    const endless = await sell("Endless", ["FR"], { allowances: [{ ...data, amount: null, isUnlimited: true }] });
    expect((await details(bare.productId)).body).toMatchObject({ placeCount: 1, countries: [{ place: "FR" }] });
    expect((await details(abroad.productId)).body).toMatchObject({ placeCount: 1, countries: [{ place: "GB", isRoaming: true }] });
    expect(await details(full.productId, "JPY")).toMatchObject({ status: 404, body: { code: "plan_unavailable" } });
    expect((await details("nonsense")).status).toBe(404);
    expect(await send(`plans/${full.productId}?currency=AUD`, {}, { esimsEnabled: false })).toMatchObject({ status: 404, body: { code: "esims_off" } });
    expect(JSON.stringify(body)).not.toMatch(/sku|p_\d|cost|margin|account/i);
    const schema = (path: string) => described("GET", path).responses["200"]!.content!["application/json"]!.schema;
    expectSchema(schema("/esims/plans/{id}"), (await Promise.all([full, bare, abroad, endless].map(({ productId }) => details(productId)))).map((answer) => answer.body), "plan");
    await database.db.run("insert into esim.sales_stops (is_stopped, reason, created_by, created_at) values (true, 'x', 'x', $1)", [now]);
    expect((await details(full.productId)).status).toBe(404);
  });

  it("name the currencies that something can be bought in", async () => {
    const currencies = async () => ((await send("places?currency=AUD")).body as unknown as { currencies: string[] }).currencies;
    expect(await currencies()).toEqual([]);
    await sell("Two", ["FR"], { prices: { JPY: 900, AUD: 800 } });
    expect(await currencies()).toEqual(["AUD", "JPY"]);
  });
});
