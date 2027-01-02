import { describe, expect, it } from "vitest";
import { chooseDays } from "../src/esim/allowances.ts";
import { isCoveredByOne, type Match, match, type Need, type Plan, type Stop, type Trip } from "../src/esim/matching.ts";

const plan = (productId: string, base: string[], amountMinor: number | null, change: Partial<Plan> = {}): Plan => ({
  productId, versionId: 1, accountId: 1, profile: null, validityDays: 30, activation: "OnFirstUse", highSpeed: null, hotspot: null, amountMinor, isStopped: false, base, roaming: [], dataAtHome: 10_000, dataRoaming: null, ...change,
});
const trip = (days: number, ...stops: (string | [place: string, firstDay: number, lastDay: number])[]): Trip => ({
  days, startsIn: 10, stops: stops.map((stop): Stop => (typeof stop === "string" ? { places: [stop], firstDay: 0, lastDay: days - 1 } : { places: [stop[0]], firstDay: stop[1], lastDay: stop[2] })),
});
const need = (data: Need["data"] = "Any", change: Partial<Need> = {}): Need => ({ data, hotspot: false, mostInstallations: 8, ...change });
const namesOf = (found: Match, order: keyof Match["ranking"] = "cheapest") => found.ranking[order].map((index) => found.options[index]!.bundles.map(({ productId }) => productId).join("+"));

describe("plans for a trip", () => {
  it("cover every country, alone or together", () => {
    const plans = [plan("fr", ["FR"], 300), plan("it", ["IT"], 400), plan("eu", ["FR", "IT"], 900), plan("world", ["FR", "IT", "JP"], 2000)];
    const found = match(plans, trip(10, "FR", "IT"), need());
    expect(namesOf(found)).toEqual(["fr+it", "eu", "world"]);
    expect(namesOf(found, "fewestInstallations")).toEqual(["eu", "world", "fr+it"]);
    expect(found).toMatchObject({ gaps: [], isComplete: true });
    expect(found.options[found.ranking.cheapest[0]!]).toMatchObject({ amountMinor: 700, installations: 2, gaps: [], bundles: [{ productId: "fr", firstDay: 0, lastDay: 9, places: ["FR"] }, { productId: "it", places: ["IT"] }] });
  });

  it("are never called complete when they leave something out", () => {
    // No plan reaches Japan at all.
    const found = match([plan("fr", ["FR"], 300), plan("it", ["IT"], 400)], trip(5, ["FR", 0, 2], ["JP", 2, 3], ["IT", 4, 4]), need());
    const gap = { place: "JP", firstDay: 2, lastDay: 3, reason: "no_plan" };
    expect(found.gaps).toEqual([gap]);
    expect(found.options).toMatchObject([{ bundles: [{ productId: "fr" }, { productId: "it" }], gaps: [gap] }]);
    // Each can be reached, but not both with one installation.
    const single = match([plan("fr", ["FR"], 300), plan("it", ["IT"], 400)], trip(5, ["FR", 0, 3], ["IT", 4, 4]), need("Any", { mostInstallations: 1 }));
    expect(single.gaps).toEqual([]);
    expect(single.ranking.cheapest.map((index) => single.options[index]!.gaps)).toEqual([[{ place: "IT", firstDay: 4, lastDay: 4, reason: "not_in_option" }], [{ place: "FR", firstDay: 0, lastDay: 3, reason: "not_in_option" }]]);
    expect(match([], trip(5, "FR"), need())).toMatchObject({ options: [], gaps: [{ place: "FR", firstDay: 0, lastDay: 4, reason: "no_plan" }] });
  });

  it("say whether one plan is enough, and not that it is not when that took too long", () => {
    const days = trip(110, ["FR", 0, 109], ["DE", 0, 109]);
    const long = plan("long", ["FR"], 500, { profile: "p", validityDays: 60, roaming: ["DE"], dataAtHome: 50_000, dataRoaming: 21_000 });
    const much = need(110_000);
    expect(isCoveredByOne([long], days, much)).toBe(true);
    expect(isCoveredByOne([long], days, much, 1000)).toBeNull();
    // Others that cannot do it change nothing about that.
    const short = plan("short", ["FR", "DE"], 500, { validityDays: 1 });
    expect(isCoveredByOne([short, long], days, much)).toBe(true);
    expect(isCoveredByOne([short, long], days, much, 1000)).toBeNull();
    // More than eight of it would be needed.
    expect(isCoveredByOne([short], trip(30, "FR"), need())).toBe(false);
    expect(isCoveredByOne([plan("fr", ["FR"], 500)], trip(5, "FR", "DE"), need())).toBe(false);
  });

  it("last for as long as they are needed, and are bought again when they do not", () => {
    const week = plan("week", ["FR"], 500, { validityDays: 7 });
    expect(namesOf(match([week], trip(7, "FR"), need()))).toEqual(["week"]);
    const two = match([week], trip(8, "FR"), need());
    expect(two.options).toMatchObject([{ amountMinor: 1000, installations: 2, bundles: [{ firstDay: 0, lastDay: 6 }, { firstDay: 7, lastDay: 7 }] }]);
    // Back in a country after the plan has ended, and before.
    expect(match([week], trip(20, ["FR", 0, 1], ["IT", 2, 17], ["FR", 18, 19]), need()).options[0]).toMatchObject({ bundles: [{ lastDay: 1 }, { firstDay: 18 }] });
    expect(match([week], trip(20, ["FR", 0, 1], ["FR", 5, 6]), need()).options).toMatchObject([{ amountMinor: 500, bundles: [{ firstDay: 0, lastDay: 6 }] }]);
  });

  it("start when their terms say", () => {
    const reasonFor = (change: Partial<Plan>, days = 7, startsIn: number | null = 10) => { const found = match([plan("a", ["FR"], 500, change)], { ...trip(days, "FR"), startsIn }, need()); return found.gaps[0]?.reason ?? found.options[0]!.bundles.length; };
    expect(reasonFor({ validityDays: 7 })).toBe(1);
    // Installed the day before.
    expect(reasonFor({ validityDays: 7, activation: "OnInstall" })).toBe(2);
    expect(reasonFor({ validityDays: 8, activation: "OnInstall" })).toBe(1);
    expect(reasonFor({ validityDays: 1, activation: "OnInstall" })).toBe("too_short");
    // From today: ten days before the trip, seven of the trip and one to spare.
    for (const [activation, missing, short] of [["OnAssignment", "dates_needed", "too_short"], [null, "activation_unknown", "activation_unknown"]] as const) {
      expect(reasonFor({ validityDays: 18, activation })).toBe(1);
      expect(reasonFor({ validityDays: 17, activation })).toBe(short);
      expect(reasonFor({ validityDays: 7, activation })).toBe(short);
      expect(reasonFor({ validityDays: 300, activation }, 7, null)).toBe(missing);
    }
    expect(reasonFor({ validityDays: null })).toBe("validity_unknown");
  });

  it("have enough data, without adding up what nobody says is shared", () => {
    const plans = (amount: Plan["dataAtHome"], change: Partial<Plan> = {}) => [plan("a", ["FR"], 500, { dataAtHome: amount, ...change })];
    const reasonFor = (found: Match) => found.gaps[0]?.reason ?? found.options[0]!.bundles.length;
    expect(reasonFor(match(plans(5000), trip(10, "FR"), need(5000)))).toBe(1);
    expect(reasonFor(match(plans(4999), trip(10, "FR"), need(5000)))).toBe(2);
    expect(reasonFor(match(plans(499), trip(10, "FR"), need(5000)))).toBe("data_short");
    expect(reasonFor(match(plans(null), trip(10, "FR"), need()))).toBe("data_unknown");
    expect(reasonFor(match(plans(5000), trip(10, "FR"), need("Unlimited")))).toBe("not_unlimited");
    expect(reasonFor(match(plans("Unlimited"), trip(10, "FR"), need("Unlimited")))).toBe(1);
    // Slow data does not count towards an amount. Per day and for the whole plan are not the same.
    expect(reasonFor(match(plans("Unlimited", { highSpeed: { megabytes: 1000, per: "24 hours" } }), trip(10, "FR"), need(10_000)))).toBe(1);
    expect(reasonFor(match(plans("Unlimited", { highSpeed: { megabytes: 999, per: "24 hours" } }), trip(10, "FR"), need(10_000)))).toBe("data_short");
    expect(reasonFor(match(plans("Unlimited", { highSpeed: { megabytes: 5000, per: "Plan" } }), trip(10, "FR"), need(10_000)))).toBe(2);
    // Data for home is not for roaming, and the other way round.
    const both = (dataRoaming: Plan["dataRoaming"]) => match(plans(2500, { roaming: ["GB"], dataRoaming }), trip(10, ["FR", 0, 4], ["GB", 5, 9]), need(5000));
    expect(both(2500).options).toMatchObject([{ gaps: [], installations: 1, fastMegabytes: 5000 }]);
    expect(both(null).gaps).toEqual([{ place: "GB", firstDay: 5, lastDay: 9, reason: "data_unknown" }]);
    expect(both(2499).options[0]!.bundles.length).toBe(2);
  });

  it("save the data of a plan for the places that only it covers", () => {
    const plans = [plan("both", ["FR", "IT"], 1000, { dataAtHome: 2000 }), plan("it", ["IT"], 100, { dataAtHome: 1000 })];
    const found = match(plans, trip(3, ["FR", 0, 0], ["IT", 1, 1], ["FR", 2, 2]), need(3000));
    expect(found).toMatchObject({ isComplete: true });
    expect(found.options[found.ranking.cheapest[0]!]).toMatchObject({ amountMinor: 1100, gaps: [], bundles: [{ productId: "both", firstDay: 0, lastDay: 2, places: ["FR"] }, { productId: "it", firstDay: 1, lastDay: 1, places: ["IT"] }] });
  });

  it("are shown for the part of the trip that they suit best when nothing covers it all", () => {
    const plans = [plan("fr", ["FR"], 300, { validityDays: 1 }), plan("it", ["IT"], 400, { validityDays: 5 })];
    const found = match(plans, trip(10, ["FR", 0, 0], ["IT", 5, 9]), need("Any", { mostInstallations: 1 }));
    expect(found.options[found.ranking.cheapest[0]!]).toMatchObject({ bundles: [{ productId: "it", firstDay: 5, lastDay: 9 }], gaps: [{ place: "FR", firstDay: 0, lastDay: 0, reason: "not_in_option" }] });
    expect(namesOf(found)).toEqual(["it", "fr"]);
  });

  it("use the rest of a plan whose data for one of the two kinds is over", () => {
    const plans = [plan("roams", ["FR"], 1000, { roaming: ["GB"], dataAtHome: 1000, dataRoaming: 2000 }), plan("day", ["FR", "IT"], 100, { dataAtHome: 1000, validityDays: 1 })];
    const found = match(plans, trip(3, ["FR", 0, 1], ["IT", 1, 1], ["GB", 1, 2]), need(3000));
    expect(found.options[found.ranking.cheapest[0]!]).toMatchObject({ amountMinor: 1100, installations: 2, gaps: [] });
  });

  it("are the fewest plans when the number of installations is the same", () => {
    const places = ["AU", "FR", "IT", "JP"];
    const plans = [...places.flatMap((place) => [1, 2].map((price) => plan(`${place}${price}`, [place], price, { profile: "P" }))), plan("three", places.slice(0, 3), 50, { profile: "P" })];
    const found = match(plans, trip(1, ...places.map((place): [string, number, number] => [place, 0, 0])), need());
    expect(found.options[found.ranking.fewestInstallations[0]!]).toMatchObject({ amountMinor: 51, installations: 1, bundles: { length: 2 } });
    expect(found.options[found.ranking.cheapest[0]!]).toMatchObject({ amountMinor: 4, bundles: { length: 4 } });
  });

  it("have the most data of those that are otherwise equal", () => {
    const plans = [...[0, 1, 2, 3, 4, 5].map((index) => plan(`FR${index}`, ["FR"], 100, { dataAtHome: 1000 * (index + 1) })), plan("IT", ["IT"], 100, { dataAtHome: 1000 })];
    const found = match(plans, trip(1, "FR", "IT"), need());
    for (const order of ["cheapest", "fewestInstallations"] as const) expect(found.options[found.ranking[order][0]!]!.fastMegabytes, order).toBe(7000);
  });

  it("are shown for the days with the most countries when nothing covers it all", () => {
    const stops = [["FR", 0, 9], ["IT", 5, 9]] as [string, number, number][];
    const only = (one: Plan) => match([one], trip(10, ...stops), need(10_000, { mostInstallations: 1 })).options.map(({ bundles }) => bundles);
    expect(only(plan("both", ["FR", "IT"], 100, { validityDays: 5 }))).toEqual([[{ productId: "both", firstDay: 5, lastDay: 9, places: ["FR", "IT"] }]]);
    expect(only(plan("both", ["FR", "IT"], 100, { dataAtHome: 3000 }))).toMatchObject([[{ firstDay: 5, lastDay: 7 }]]);
  });

  it("count all the data that a plan brings to the trip, whichever plan is taken for a country first", () => {
    const plans = [
      plan("x", ["FR"], 100, { dataAtHome: 1000, roaming: ["IT"], dataRoaming: 10_000 }), plan("a", ["FR"], 100, { dataAtHome: 4000 }), plan("y", ["GB", "IT"], 100, { dataAtHome: 2000 }),
    ];
    const found = match(plans, trip(1, "FR", "IT", "GB"), need());
    expect(namesOf(found)[0]!.split("+").sort()).toEqual(["x", "y"]);
    expect(found.options[found.ranking.cheapest[0]!]!.fastMegabytes).toBe(13_000);
    // What is fast on a day cannot be saved for another day, or for the other kind of data.
    const daily = (highSpeed: Plan["highSpeed"], ...stops: [string, number, number][]) =>
      match([plan("x", ["FR"], 100, { dataAtHome: 1000, roaming: ["IT"], dataRoaming: 10_000, highSpeed }), plan("eu", ["FR", "IT"], 100, { dataAtHome: 8000 })], trip(2, ...stops), need());
    const capped = daily({ megabytes: 5000, per: "24 hours" }, ["FR", 0, 0], ["IT", 1, 1]);
    expect(namesOf(capped)).toEqual(["eu", "x"]);
    expect(capped.options.map(({ fastMegabytes }) => fastMegabytes)).toEqual([8000, 6000]);
    expect(daily({ megabytes: 5000, per: "24 hours" }, ["FR", 0, 1], ["IT", 0, 1]).options.map(({ fastMegabytes }) => fastMegabytes)).toEqual([10_000, 8000]);
    expect(daily({ megabytes: 9000, per: "Plan" }, ["FR", 0, 0], ["IT", 1, 1]).options.map(({ fastMegabytes }) => fastMegabytes)).toEqual([9000, 8000]);
  });

  it("go on with the data of one kind when that of the other is over and nothing covers it all", () => {
    const found = match([plan("x", ["FR"], 100, { dataAtHome: 1000, roaming: ["GB"], dataRoaming: 4000 })], trip(5, ["FR", 0, 4], ["GB", 1, 4]), need(5000, { mostInstallations: 1 }));
    expect(found.options).toMatchObject([{ bundles: [{ firstDay: 0, lastDay: 4, places: ["FR", "GB"] }], gaps: [{ place: "FR", firstDay: 1, lastDay: 4 }] }]);
    // The days with the most countries come first when the data is not enough for all of them.
    const few = match([plan("x", ["FR", "IT"], 100, { dataAtHome: 2000 })], trip(4, ["FR", 0, 3], ["IT", 1, 1], ["IT", 3, 3]), need(4000, { mostInstallations: 1 }));
    expect(few.options[0]!.gaps).toEqual([{ place: "FR", firstDay: 0, lastDay: 0, reason: "not_in_option" }, { place: "FR", firstDay: 2, lastDay: 2, reason: "not_in_option" }]);
    // What is fast on the whole plan counts for both kinds together.
    const slow = match([plan("x", ["FR"], 100, { dataAtHome: 4000, roaming: ["GB"], dataRoaming: 4000, highSpeed: { megabytes: 2000, per: "Plan" } })], trip(4, ["FR", 0, 2], ["GB", 2, 3]), need(4000, { mostInstallations: 1 }));
    expect(slow.options[0]!.gaps.reduce((sum, { firstDay, lastDay }) => sum + lastDay - firstDay + 1, 0)).toBe(2);
    // No day is spent on the kind of data that is over.
    const both = match([plan("x", ["FR"], 100, { dataAtHome: 1000, roaming: ["GB"], dataRoaming: 4000, highSpeed: { megabytes: 2000, per: "Plan" } })], trip(4, ["FR", 0, 2], ["GB", 3, 3]), need(4000, { mostInstallations: 1 }));
    expect(both.options[0]!.gaps).toMatchObject([{ place: "FR", firstDay: 1, lastDay: 2 }]);
  });

  it("use the days that help in the most places, whatever the limits", () => {
    expect(chooseDays([{ days: 1, home: 5, roaming: 0 }, { days: 1, home: 0, roaming: 5 }, { days: 1, home: 3, roaming: 3 }], { home: 1, roaming: 1, together: 2 })).toEqual([{ home: 1, roaming: 0 }, { home: 0, roaming: 1 }, { home: 0, roaming: 0 }]);
    let seed = 7;
    const random = (most: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % most; };
    for (let round = 0; round < 3000; round += 1) {
      const kinds = Array.from({ length: 1 + random(4) }, () => ({ days: 1 + random(2), home: random(7), roaming: random(7) }));
      const limits = { home: random(5), roaming: random(5), together: 1 + random(6) };
      const days = kinds.flatMap((kind) => Array.from({ length: kind.days }, () => kind));
      let best = 0;
      const tryAll = (index: number, home: number, roaming: number, together: number, sum: number): void => {
        best = Math.max(best, sum);
        const day = days[index];
        if (!day) return;
        for (const [one, other] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
          if (home >= one && roaming >= other && together >= (one | other)) tryAll(index + 1, home - one, roaming - other, together - (one | other), sum + one * day.home + other * day.roaming);
        }
      };
      tryAll(0, limits.home, limits.roaming, limits.together, 0);
      const chosen = chooseDays(kinds, limits);
      const sumOf = (valueOf: (at: number) => number) => kinds.reduce((sum, _, index) => sum + valueOf(index), 0);
      expect([sumOf((at) => chosen[at]!.home * kinds[at]!.home + chosen[at]!.roaming * kinds[at]!.roaming), sumOf((at) => chosen[at]!.home) <= limits.home, sumOf((at) => chosen[at]!.roaming) <= limits.roaming,
        sumOf((at) => Math.max(chosen[at]!.home, chosen[at]!.roaming)) <= limits.together, kinds.every(({ days: all }, at) => chosen[at]!.home <= all && chosen[at]!.roaming <= all)], `round ${round}`).toEqual([best, true, true, true, true]);
    }
  });

  it("are never more plans than one traveller can buy", () => {
    const found = match([plan("fr", ["FR"], 100, { dataAtHome: 1000, profile: "P" })], trip(9, "FR"), need(9000, { mostInstallations: 1 }));
    expect(found).toMatchObject({ isComplete: false, options: [{ bundles: { length: 1 } }] });
    expect(match([plan("fr", ["FR"], 100, { dataAtHome: 1000, profile: "P" })], trip(8, "FR"), need(8000, { mostInstallations: 1 })).options).toMatchObject([{ bundles: { length: 8 }, gaps: [] }]);
  });

  it("say why a place cannot be reached, with what is closest to being bought", () => {
    const reasonFor = (...plans: Plan[]) => match(plans, trip(3, "FR"), need("Any", { hotspot: true })).gaps[0]?.reason ?? null;
    expect(reasonFor(plan("a", ["FR"], null))).toBe("no_price");
    expect(reasonFor(plan("a", ["FR"], null, { isStopped: true }), plan("b", ["FR"], null))).toBe("not_for_sale");
    expect(reasonFor(plan("a", ["FR"], 1))).toBe("hotspot_unconfirmed");
    expect(reasonFor(plan("a", ["FR"], 1, { hotspot: false }), plan("b", ["FR"], null))).toBe("hotspot_unconfirmed");
    expect(reasonFor(plan("a", ["FR"], 1, { hotspot: true }))).toBeNull();
  });

  it("count as one installation only with the same supplier profile", () => {
    const pair = (one: string | null, other: string | null, account = 1) => match([plan("fr", ["FR"], 300, { profile: one }), plan("it", ["IT"], 400, { profile: other, accountId: account })], trip(4, "FR", "IT"), need()).options[0]!;
    expect(pair("P1", "P1")).toMatchObject({ installations: 1, bundles: [{}, {}] });
    for (const different of [pair("P1", "P2"), pair(null, null), pair("P1", null), pair("P1", "P1", 2)]) expect(different.installations).toBe(2);
  });

  it("are ranked by value at full speed, up to twice of what was asked for", () => {
    const plans = [plan("small", ["FR"], 500, { dataAtHome: 3000 }), plan("large", ["FR"], 800, { dataAtHome: 6000 }), plan("huge", ["FR"], 2000, { dataAtHome: 100_000 }), plan("open", ["FR"], 700, { dataAtHome: "Unlimited" })];
    const found = match(plans, trip(5, "FR"), need(3000));
    expect(namesOf(found)).toEqual(["small", "open", "large", "huge"]);
    // Nobody says how much of the last is fast, so its value is not known.
    expect(namesOf(found, "bestValue")).toEqual(["large", "small", "huge", "open"]);
    // The same price: fewer installations, then more data, then always the same order.
    const even = match([plan("b", ["FR"], 500), plan("a", ["FR"], 500), plan("c", ["FR"], 500, { dataAtHome: 20_000 })], trip(5, "FR"), need());
    expect(namesOf(even)).toEqual(["c", "a", "b"]);
  });

  it("stop comparing in time, and say so", () => {
    const places = Array.from({ length: 24 }, (_, index) => `P${String(index).padStart(2, "0")}`);
    // So many pairs that overlap in their own way that nobody can try them all.
    const plans = places.flatMap((one, index) => places.slice(index + 1).map((other, step) => plan(`${one}${other}`, [one, other], 100 + ((index * 7 + step * 13) % 31), { validityDays: 3 + ((index + step) % 9) })));
    const started = performance.now();
    const found = match(plans, trip(30, ...places.slice(0, 14)), need());
    expect(found.isComplete).toBe(false);
    expect(performance.now() - started).toBeLessThan(5000);
    for (const option of found.options) expect(option.gaps).not.toEqual([]);
  });

  it("are the cheapest and the fewest that there are", () => {
    let seed = 7;
    const random = (below: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * below); };
    const all = ["A", "B", "C"];
    let solved = 0;
    for (let round = 0; round < 1000; round += 1) {
      const days = 2 + random(5);
      const stops = Array.from({ length: 1 + random(3) }, (): [string, number, number] => { const first = random(days); return [all[random(3)]!, first, first + random(days - first)]; });
      const plans = Array.from({ length: 2 + random(4) }, (_, index) => plan(`p${index}`, all.filter(() => random(2) === 0), round % 3 === 0 ? 100 * (1 + random(2)) : 100 + random(400), { validityDays: 1 + random(6), profile: random(3) === 0 ? "P" : null, dataAtHome: round % 2 === 0 ? "Unlimited" : 1000 * (1 + random(days)), ...(round % 4 === 3 ? { roaming: all.filter(() => random(2) === 0), dataRoaming: 1000 * (1 + random(days)) } : {}) }))
        // In a country of both kinds only the data for home counts.
        .map((one) => ({ ...one, roaming: one.roaming.filter((place) => !one.base.includes(place)) })).filter(({ base }) => base.length > 0);
      const wanted = stops.flatMap(([place, first, last]) => Array.from({ length: last - first + 1 }, (_, index) => `${place}${first + index}`));
      // Each day, some of the plans are used, at home, roaming or both. Each of those gives a day's share of its data.
      const covers = (bundles: { plan: Plan; from: number }[], day = 0, left = bundles.flatMap((one) => [one.plan.dataAtHome, one.plan.dataRoaming].map((amount) => (amount === "Unlimited" ? 99 : Number(amount ?? 0) / 1000)))): boolean => {
        if (day === days) return true;
        const here = all.filter((place) => wanted.includes(`${place}${day}`));
        const ways = bundles.flatMap(({ plan: { base, roaming, validityDays }, from }, index) => [base, roaming].map((reach, kind) => (day >= from && day < from + validityDays! && left[index * 2 + kind]! > 0 ? reach.filter((place) => here.includes(place)) : [])));
        for (let used = 0; used < 2 ** ways.length; used += 1) {
          if (ways.some((reach, index) => (used >> index) % 2 === 1 && reach.length === 0)) continue;
          const inUse = ways.map((_, index) => (used >> index) % 2 === 1);
          if (here.every((place) => ways.some((reach, index) => inUse[index] && reach.includes(place))) && covers(bundles, day + 1, left.map((amount, index) => amount - (inUse[index] ? 1 : 0)))) return true;
        }
        return false;
      };
      const uses = plans.flatMap((one) => Array.from({ length: days }, (_, from) => ({ plan: one, from })));
      // Installations come first, then plans. In the order of their importance, the price is first, and the data is last.
      let best = { price: Number.POSITIVE_INFINITY, fewest: Number.POSITIVE_INFINITY, cheapest: [Number.POSITIVE_INFINITY, 0, 0] };
      const isBefore = (one: number[], other: number[]): boolean => { const at = one.findIndex((value, index) => value !== other[index]); return at >= 0 && one[at]! < other[at]!; };
      const tryAll = (chosen: typeof uses, next: number) => {
        const [price, fewest] = [chosen.reduce((sum, one) => sum + one.plan.amountMinor!, 0), new Set(chosen.map((one, index) => one.plan.profile ?? index)).size * 10 + chosen.length];
        const rank = [price, fewest, -chosen.reduce((sum, one) => sum + Number(one.plan.dataAtHome), 0)];
        if (price > best.price && fewest >= best.fewest) return;
        if (covers(chosen)) {
          best = { price: Math.min(best.price, price), fewest: Math.min(best.fewest, fewest), cheapest: isBefore(rank, best.cheapest) ? rank : best.cheapest };
          return;
        }
        if (chosen.length < 3) for (let index = next; index < uses.length; index += 1) tryAll([...chosen, uses[index]!], index);
      };
      tryAll([], 0);
      const found = match(plans, trip(days, ...stops), need(days * 1000));
      const full = found.options.filter(({ gaps }) => gaps.length === 0);
      for (const option of full) {
        expect(covers(option.bundles.map(({ productId, firstDay }) => ({ plan: plans.find((one) => one.productId === productId)!, from: firstDay }))), `round ${round}`).toBe(true);
        expect(option.amountMinor).toBe(option.bundles.reduce((sum, { productId }) => sum + plans.find((one) => one.productId === productId)!.amountMinor!, 0));
      }
      if (best.price === Number.POSITIVE_INFINITY) continue;
      solved += 1;
      expect(found.isComplete).toBe(true);
      // More than three plans together can still be cheaper.
      expect(found.options[found.ranking.cheapest[0]!]!.amountMinor, `round ${round}`).toBeLessThanOrEqual(best.price);
      // Here all the data of each plan is at full speed.
      if (round % 4 === 1) {
        const first = found.options[found.ranking.cheapest[0]!]!;
        expect(isBefore(best.cheapest, [first.amountMinor, first.installations * 10 + first.bundles.length, -first.fastMegabytes!]), `round ${round}`).toBe(false);
      }
      const { installations, bundles } = found.options[found.ranking.fewestInstallations[0]!]!;
      expect(installations * 10 + bundles.length, `round ${round}`).toBeLessThanOrEqual(best.fewest);
    }
    expect(solved).toBeGreaterThan(400);
  });
});
