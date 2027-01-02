import { beforeEach, describe, expect, it } from "vitest";
import { listGroups } from "../src/esim/places.ts";
import { clearShop, data, sell as sellPlan } from "./esim-shop.ts";
import { testClient, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";

const now = new Date("2027-02-01T00:00:00.000Z");
type Change = Parameters<typeof sellPlan>[3];
interface Gap { place: string; firstDay: number; lastDay: number; reason: string }
interface Answer {
  from: string | null; days: number | null; questions: string[]; plans: { id: string; name: string; amount: number; placeCount: number; places: string[] }[];
  travellers: { count: number; isComplete: boolean; gaps: Gap[]; ranking: { cheapest: number[]; fewestInstallations: number[]; bestValue: number[] }; options: { coversTrip: boolean; amount: number; totalAmount: number; bundleCount: number; installationCount: number; gaps: Gap[]; bundles: { planId: string; firstDay: number; lastDay: number }[] }[] }[];
}

describe("the search for a trip", () => {
  const database = useDatabase();
  beforeEach(() => clearShop(database.db));
  const sell = (name: string, base: string[], change: Change = {}) => sellPlan(database.db, now, base, { name, validityDays: 30, activation: "OnFirstUse", ...change });
  const send = (body: object, headers: Record<string, string> = {}, change: object = {}) => testClient(database.db, { now: () => now, ...change }).send("POST", "/esims/search", { currency: "AUD", travellers: [{}], ...body }, headers);
  const answers: unknown[] = [];
  const search = async (body: object, headers: Record<string, string> = {}) => {
    const answer = await send(body, headers);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    answers.push(answer.body);
    return answer.body as unknown as Answer;
  };
  const stops = (...places: string[]) => places.map((place) => ({ place }));
  /** The cheapest option by the names of its plans, and what it leaves out. */
  const best = (answer: Answer) => {
    const option = answer.travellers[0]!.options[answer.travellers[0]!.ranking.cheapest[0]!];
    return option ? { plans: option.bundles.map(({ planId }) => answer.plans.find(({ id }) => id === planId)!.name), coversTrip: option.coversTrip, missing: option.gaps.map(({ place }) => place) } : null;
  };

  it("believes the coverage of each plan, whatever its name promises", async () => {
    const europe = ["FR", "DE", "IT"];
    await sell("Europe Lite", europe, { prices: { AUD: 1000 } });
    await sell("Europe Extra", [...europe, "GB"], { prices: { AUD: 3000 } });
    await sell("Malta on profile 1", ["MT"], { profile: "P1", prices: { AUD: 400 } });
    await sell("Mediterranean on profile 2", ["IT", "GR"], { profile: "P2", prices: { AUD: 500 } });
    await sell("South East Asia", ["TH", "SG", "MY", "VN"]);
    await sell("Caribbean", ["BB", "JM"]);
    await sell("Global P1", ["US", "JP", "FR", "TH"], { prices: { AUD: 5000 } });
    const of = async (...places: string[]) => best(await search({ stops: stops(...places), days: 7 }));
    expect(await of("FR", "DE")).toEqual({ plans: ["Europe Lite"], coversTrip: true, missing: [] });
    expect(await of("FR", "GB")).toEqual({ plans: ["Europe Extra"], coversTrip: true, missing: [] });
    expect(await of("IT", "MT")).toMatchObject({ plans: expect.arrayContaining(["Malta on profile 1", "Mediterranean on profile 2"]), coversTrip: true });
    expect(await of("GR", "MT")).toMatchObject({ coversTrip: true });
    expect(await of("TH", "ID")).toEqual({ plans: ["South East Asia"], coversTrip: false, missing: ["ID"] });
    expect(await of("BS")).toBeNull();
    expect(await of("BB", "BS")).toEqual({ plans: ["Caribbean"], coversTrip: false, missing: ["BS"] });
    expect((await of("US", "GB"))!.plans.sort()).toEqual(["Europe Extra", "Global P1"]);
  });

  it("uses the dates of each stop, also when they overlap, repeat or leave days out", async () => {
    await sell("France", ["FR"], { validityDays: 7, prices: { AUD: 500 } });
    await sell("Japan", ["JP"], { validityDays: 7, prices: { AUD: 700 } });
    await sell("Both", ["FR", "JP"], { prices: { AUD: 2000 } });
    const answer = await search({ stops: [{ place: "FR", from: "2027-03-01", to: "2027-03-04" }, { place: "JP", from: "2027-03-04", to: "2027-03-10" }, { place: "FR", from: "2027-03-20", to: "2027-03-21" }], travellers: [{ count: 2 }] });
    expect(answer).toMatchObject({ from: "2027-03-01", days: 21, questions: [], travellers: [{ count: 2, isComplete: true, gaps: [] }] });
    const { options, ranking } = answer.travellers[0]!;
    expect(options[ranking.cheapest[0]!]).toMatchObject({ coversTrip: true, amount: 17, totalAmount: 34, bundleCount: 3, installationCount: 3, bundles: [{ firstDay: 1, lastDay: 4 }, { firstDay: 4, lastDay: 10 }, { firstDay: 20, lastDay: 21 }] });
    expect(options[ranking.fewestInstallations[0]!]).toMatchObject({ amount: 20, bundleCount: 1, installationCount: 1 });
    // Without them, each country counts on every day.
    const undated = await search({ stops: stops("FR", "JP"), from: "2027-03-01", to: "2027-03-10" });
    expect(undated.questions).toEqual(["stop_dates"]);
    expect(best(undated)!.plans).toEqual(["Both"]);
  });

  it("asks for dates as long as they matter", async () => {
    await sell("From the day it is bought", ["FR"], { validityDays: 60, activation: "OnAssignment" });
    expect(await search({ stops: stops("FR") })).toMatchObject({ from: null, days: null, questions: ["dates"], travellers: [], plans: [] });
    expect(await search({ stops: stops("FR"), days: 5 })).toMatchObject({ questions: ["dates"], travellers: [{ options: [], gaps: [{ place: "FR", firstDay: 1, lastDay: 5, reason: "dates_needed" }] }] });
    expect(best(await search({ stops: stops("FR"), from: "2027-03-01", to: "2027-03-05" }))).toMatchObject({ coversTrip: true });
    expect((await search({ stops: stops("FR"), from: "2027-06-01", to: "2027-06-05" })).travellers[0]!.gaps).toMatchObject([{ reason: "too_short" }]);
    for (const [body, code] of [
      [{ stops: stops("FR"), from: "2027-03-01" }, "dates_invalid"], [{ stops: stops("FR"), from: "2027-03-05", to: "2027-03-01" }, "dates_invalid"], [{ stops: stops("FR"), from: "2027-01-01", to: "2027-01-05" }, "dates_past"],
      [{ stops: [{ place: "FR", from: "2027-03-01", to: "2027-03-02" }, { place: "IT" }] }, "dates_invalid"], [{ stops: [{ place: "FR", from: "2027-03-01", to: "2027-03-09" }], from: "2027-03-01", to: "2027-03-05" }, "dates_invalid"],
      [{ stops: stops("FR"), from: "2027-03-01", to: "2028-03-01" }, "trip_too_long"], [{ stops: stops("XX"), days: 3 }, "place_unknown"], [{ stops: [{ region: "atlantis" }], days: 3 }, "place_unknown"], [{ stops: stops("FR"), days: 3, currency: "XXQ" }, "currency_invalid"],
    ] as const) expect(await send(body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code } });
    for (const body of [{ stops: [], days: 3 }, { stops: stops("FR"), days: 0 }, { stops: stops("FR"), days: 3, travellers: [] }, { stops: stops("FR"), days: 3, other: 1 }, { stops: [{ place: "FR", region: "europe" }], days: 3 }]) expect((await send(body)).status, JSON.stringify(body)).toBe(400);
    expect(await send({ stops: stops("FR"), days: 3 }, {}, { esimsEnabled: false })).toMatchObject({ status: 404, body: { code: "esims_off" } });
  });

  it("never takes a price from another currency, and says that it is missing", async () => {
    await sell("In dollars", ["FR"], { prices: { AUD: 500 } });
    await sell("In yen", ["JP"], { prices: { JPY: 1200 } });
    expect((await search({ stops: stops("FR", "JP"), days: 3 })).travellers[0]!.gaps).toEqual([{ place: "JP", firstDay: 1, lastDay: 3, reason: "no_price" }]);
    const yen = await search({ stops: stops("JP"), days: 3, currency: "JPY" });
    expect(yen.travellers[0]!.options[0]).toMatchObject({ amount: 1200 });
    await database.db.run("insert into esim.sales_stops (is_stopped, reason, created_by, created_at) values (true, 'x', 'x', $1)", [now]);
    expect((await search({ stops: stops("FR"), days: 3 })).travellers[0]!.gaps).toMatchObject([{ reason: "not_for_sale" }]);
  });

  it("finds plans for each traveller's own need, and puts the same needs together", async () => {
    await sell("Small", ["FR"], { prices: { AUD: 300 }, allowances: [{ ...data, amount: 1000 }] });
    await sell("Endless", ["FR"], { prices: { AUD: 900 }, allowances: [{ ...data, amount: null, isUnlimited: true }], highSpeed: { megabytes: 2000, per: "24 hours" }, throttleKbps: 512, hotspot: true, technologies: ["4G", "5G"] });
    // Two allowances of the same kind are not added up.
    await sell("Two halves", ["FR"], { prices: { AUD: 200 }, allowances: [{ ...data, amount: 600 }, { ...data, amount: 600, description: "Bonus" }] });
    const answer = await search({ stops: stops("FR"), days: 5, travellers: [{ data: { megabytes: 1000 } }, { data: { isUnlimited: true }, count: 2 }, { data: { megabytes: 1000 } }, {}] });
    const names = answer.travellers.map(({ count, options, ranking }) => [count, answer.plans.find(({ id }) => id === options[ranking.cheapest[0]!]!.bundles[0]!.planId)!.name]);
    expect(names).toEqual([[2, "Small"], [2, "Endless"], [1, "Two halves"]]);
    expect(answer.plans.find(({ name }) => name === "Endless")).toMatchObject({ data: { megabytes: null, isUnlimited: true }, highSpeed: { megabytes: 2000, per: "24 hours" }, throttleKbps: 512, hotspot: true, technologies: ["4G", "5G"], places: ["FR"], placeCount: 1, amount: 9 });
    expect(best(await search({ stops: stops("FR"), days: 5, hotspot: true }))!.plans).toEqual(["Endless"]);
    // Nothing of ours or the supplier's gets out.
    expect(JSON.stringify(answer)).not.toMatch(/sku|p_\d|cost|margin|account/i);
  });

  it("takes a whole region, and says which countries are left out", async () => {
    const nordic = (await listGroups(database.db)).find(({ key }) => key === "nordic")!.places;
    await sell("Most of the north", nordic.slice(1), { translations: [{ locale: "de", name: "Fast der ganze Norden", description: null }] });
    const answer = await search({ stops: [{ region: "nordic" }], days: 7 }, { "accept-language": "de" });
    expect(answer.travellers[0]).toMatchObject({ gaps: [{ place: nordic[0], reason: "no_plan" }], options: [{ coversTrip: false }] });
    expect(answer.plans).toMatchObject([{ name: "Fast der ganze Norden", placeCount: nordic.length - 1, places: nordic.slice(1) }]);
  });

  it("is described in full", async () => {
    await sell("Bare", ["FR"], { validityDays: 100, activation: null, highSpeed: { megabytes: 500, per: "Plan" }, family: "Lite", roaming: ["GB"], allowances: [{ ...data, amount: null, isUnlimited: true }, { ...data, usedIn: "Roaming" }], throttleKbps: 128, hotspot: false });
    await sell("Open", ["FR"], { allowances: [{ ...data, amount: null, isUnlimited: true }], prices: { AUD: 400 } });
    // Nobody says how much data it has at home.
    await sell("Abroad", ["IT"], { roaming: ["MT"], allowances: [{ ...data, usedIn: "Roaming" }] });
    expect((await search({ stops: stops("IT", "MT"), days: 3 })).travellers[0]!.gaps).toMatchObject([{ place: "IT", reason: "data_unknown" }]);
    await search({ stops: [{ place: "FR" }, { place: "GB" }], from: "2027-03-01", to: "2027-03-05", travellers: [{}, { data: { megabytes: 400 } }] });
    await sell("Roams without end", ["NZ"], { roaming: ["AU"], allowances: [data, { ...data, usedIn: "Roaming", amount: null, isUnlimited: true }] });
    await search({ stops: stops("AU"), days: 3 });
    // A country counts only with data for it.
    await sell("Roaming without data", ["CA"], { roaming: ["US", "MX"] });
    expect((await search({ stops: stops("CA", "US"), days: 3 })).plans).toMatchObject([{ places: ["CA"], placeCount: 1 }]);
    await search({ stops: stops("FR"), from: "2027-03-01", to: "2027-03-05", travellers: [{}] });
    // When browsing, how long a plan lasts can be unknown. A search leaves such a plan out.
    await sell("Without end", ["FR"], { validityDays: null });
    const { plans } = await search({ stops: stops("FR"), from: "2027-03-01", to: "2027-03-05", travellers: [{}] });
    expect(plans.map(({ name }) => name)).not.toContain("Without end");
    const browsed = (await testClient(database.db, { now: () => now }).send("GET", "/esims/plans?currency=AUD&place=FR")).body as object;
    expect((browsed as Answer).plans).toContainEqual(expect.objectContaining({ name: "Without end", validityDays: null }));
    const schema = (method: string, path: string) => described(method, path).responses["200"]!.content!["application/json"]!.schema;
    // esim-cruises.test.ts has real ones.
    answers.push({ ...(answers.at(-1) as object), atSea: { status: "Confirmed", plans: [...answers.flatMap((one) => (one as Answer).plans), ...(browsed as Answer).plans].map((plan) => ({ service: "AtSea", provider: "x", plan })) } });
    expectSchema(schema("POST", "/esims/search"), answers, "search");
    expectSchema(schema("GET", "/esims/plans"), [browsed, { ...browsed, plans: (answers as Answer[]).flatMap((answer) => answer.plans) }], "plans");
  });
});
