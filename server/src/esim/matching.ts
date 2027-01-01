import type { Activation, Item } from "./items.ts";

// Finds the plans, alone or together, that work on every day of a trip, in every country of that day, with enough data. Only what is known counts:
// a plan that leaves something open is not used for what depends on it. Days are numbered from 0, and "fast" data is what comes before a plan slows down.

/** In MB. Null when nobody has told us. */
export type Amount = number | "Unlimited" | null;
export interface Plan {
  productId: string; versionId: number; accountId: number; profile: string | null; validityDays: number | null; activation: Activation | null; highSpeed: Item["highSpeed"]; hotspot: boolean | null;
  /** In the smallest unit of the currency. Null without a price in it, and while sales are stopped. */
  amountMinor: number | null; isStopped: boolean;
  /** Where it works. */
  base: string[]; roaming: string[];
  dataAtHome: Amount; dataRoaming: Amount;
}
/** On each day from the first to the last, all of the places. */
export interface Stop { places: string[]; firstDay: number; lastDay: number }
export interface Trip { days: number; /** How many days from today it starts. Null when nobody said. */ startsIn: number | null; stops: Stop[] }
export interface Need { /** For the whole trip, in MB. */ data: number | "Unlimited" | "Any"; hotspot: boolean; mostInstallations: number }

/** Why no plan can be used in a place, from the furthest away to the nearest. */
export const gapReasons = [
  "no_plan", "no_price", "not_for_sale", "hotspot_unconfirmed", "data_unknown", "not_unlimited", "data_short", "validity_unknown", "dates_needed", "activation_unknown", "too_short", "not_in_option",
] as const;
export type GapReason = (typeof gapReasons)[number];
export interface Gap { place: string; firstDay: number; lastDay: number; reason: GapReason }
/** One purchase of a plan, for the days and places that it is needed for. */
export interface Bundle { productId: string; firstDay: number; lastDay: number; places: string[] }
export interface Option {
  bundles: Bundle[]; amountMinor: number; /** How many eSIMs to install. Plans with the same supplier profile go on one. */ installations: number;
  /** What can be used at full speed during the trip. Null when a plan does not say. */
  fastMegabytes: number | null; amountPerGigabyte: number | null; /** None in an option that covers the whole trip. */ gaps: Gap[];
}
export interface Match {
  options: Option[]; /** Places of options, the best first. */ ranking: { cheapest: number[]; fewestInstallations: number[]; bestValue: number[] };
  /** What no plan covers. */ gaps: Gap[]; /** False when there were too many combinations to compare them all. */ isComplete: boolean;
}

export const mostBundles = 8;
const shown = 10;
/** How many days of plans are tried for one request before the search stops. Well below a second. */
export const mostWork = 1_500_000;
/** So many alternatives are kept before dearer ones with as many installations are left out. */
const alternatives = 5;

interface Candidate { plan: Plan; price: number; base: bigint; roaming: bigint; installKey: string | null; /** From its first day, or from the first day of the trip for one that starts when it is bought. */ reach: number; isFromToday: boolean }
interface Use { remaining: bigint[]; served: bigint; units: number; firstDay: number; lastDay: number; daysAtHome: number; daysRoaming: number; daysUsed: number }
interface Step { candidate: Candidate; use: Use }

const bitsOf = (mask: bigint): number => { let count = 0; for (let rest = mask; rest > 0n; rest &= rest - 1n) count += 1; return count; };
const fits = (amount: Amount, need: Need["data"]): "data_unknown" | "not_unlimited" | "data_short" | null =>
  amount === null ? "data_unknown" : amount === "Unlimited" ? null : need === "Unlimited" ? "not_unlimited" : amount <= 0 ? "data_short" : null;

/** Whether the plan can be used, where and for how long, and why not in the other places. */
function candidateFrom(plan: Plan, trip: Trip, need: Need, bitOf: Map<string, bigint>): { candidate: Candidate | null; reasons: Map<string, GapReason> } {
  const all = [...new Set([...plan.base, ...plan.roaming])];
  const none = (reason: GapReason) => ({ candidate: null, reasons: new Map(all.map((place) => [place, reason])) });
  if (plan.isStopped) return none("not_for_sale");
  if (plan.amountMinor === null) return none("no_price");
  if (need.hotspot && plan.hotspot !== true) return none("hotspot_unconfirmed");
  const reasons = new Map<string, GapReason>();
  const [atHome, away] = [fits(plan.dataAtHome, need.data), fits(plan.dataRoaming, need.data)];
  // A day's share has to fit into what is fast on a day, and into the whole plan.
  const isTooSlow = typeof need.data === "number" && plan.highSpeed !== null && need.data > plan.highSpeed.megabytes * trip.days;
  const tooLittle = (amount: Amount) => typeof need.data === "number" && typeof amount === "number" && need.data > amount * trip.days;
  let [base, roaming] = [0n, 0n];
  for (const place of plan.base) { const why = atHome ?? (isTooSlow || tooLittle(plan.dataAtHome) ? "data_short" : null); if (why) reasons.set(place, why); else base |= bitOf.get(place)!; }
  for (const place of plan.roaming) {
    if (base & bitOf.get(place)!) continue;
    const why = away ?? (isTooSlow || tooLittle(plan.dataRoaming) ? "data_short" : null);
    if (!why) { roaming |= bitOf.get(place)!; reasons.delete(place); } else if (!reasons.has(place)) reasons.set(place, why);
  }
  if ((base | roaming) === 0n) return { candidate: null, reasons };
  if (plan.validityDays === null) return none("validity_unknown");
  let reach = plan.validityDays;
  let isFromToday = false;
  // Installing takes a connection, so it is done the day before.
  if (plan.activation === "OnInstall") reach -= 1;
  if (plan.activation === "OnAssignment" || plan.activation === null) {
    // Without a word on when its days start, they may start when it is bought. The day to spare is for time zones.
    if (trip.startsIn === null) return none(plan.activation === null ? "activation_unknown" : "dates_needed");
    reach = plan.validityDays - 1 - trip.startsIn;
    isFromToday = true;
  }
  if (reach < 1) return none(plan.activation === null ? "activation_unknown" : "too_short");
  return { candidate: { plan, price: plan.amountMinor, base, roaming, installKey: plan.profile === null ? null : `${plan.accountId}:${plan.profile}`, reach, isFromToday }, reasons };
}

export function match(plans: Plan[], trip: Trip, need: Need, workLimit = mostWork): Match {
  const places = [...new Set(trip.stops.flatMap((stop) => stop.places))].sort();
  const bitOf = new Map(places.map((place, index) => [place, 1n << BigInt(index)]));
  const namesOf = (mask: bigint): string[] => places.filter((place) => mask & bitOf.get(place)!);
  const needed: bigint[] = Array.from({ length: trip.days }, () => 0n);
  for (const { places: wanted, firstDay, lastDay } of trip.stops) for (let day = firstDay; day <= lastDay; day += 1) for (const place of wanted) needed[day]! |= bitOf.get(place)!;

  const candidates: Candidate[] = [];
  const reasons = new Map<string, GapReason>();
  const blame = (place: string, reason: GapReason) => { if (gapReasons.indexOf(reason) > gapReasons.indexOf(reasons.get(place) ?? "no_plan")) reasons.set(place, reason); };
  for (const plan of plans) {
    const isNeeded = (place: string) => bitOf.has(place);
    const found = candidateFrom({ ...plan, base: plan.base.filter(isNeeded), roaming: plan.roaming.filter(isNeeded) }, trip, need, bitOf);
    for (const [place, reason] of found.reasons) blame(place, reason);
    if (found.candidate) candidates.push(found.candidate);
  }
  candidates.sort((one, other) => one.price - other.price || (one.plan.productId < other.plan.productId ? -1 : 1));

  // What no plan reaches is a gap in every option.
  const reached = needed.map((_, day) => candidates.reduce((mask, { base, roaming, reach, isFromToday }) => (isFromToday && day >= reach ? mask : mask | base | roaming), 0n));
  for (const { base, roaming, isFromToday, reach, plan } of candidates) if (isFromToday && reach < trip.days) for (const place of namesOf(base | roaming)) blame(place, plan.activation === null ? "activation_unknown" : "too_short");
  const gapsIn = (open: bigint[], reasonOf: (place: string, day: number) => GapReason): Gap[] => places.flatMap((place) => {
    const gaps: Gap[] = [];
    open.forEach((mask, day) => {
      if (!(mask & bitOf.get(place)!)) return;
      const [last, reason] = [gaps.at(-1), reasonOf(place, day)];
      if (last && last.lastDay === day - 1 && last.reason === reason) last.lastDay = day; else gaps.push({ place, firstDay: day, lastDay: day, reason });
    });
    return gaps;
  });
  const unreachable = needed.map((mask, day) => mask & ~reached[day]!);
  const reasonOf = (place: string, day: number): GapReason => (unreachable[day]! & bitOf.get(place)! ? reasons.get(place) ?? "no_plan" : "not_in_option");
  const gaps = gapsIn(unreachable, reasonOf);
  const wanted = needed.map((mask, day) => mask & reached[day]!);

  let work = 0;
  /** Uses a plan from a day on, every day, until its days or its data are over. */
  const use = ({ plan, base, roaming, reach, isFromToday }: Candidate, open: bigint[], from: number): Use | null => {
    const end = Math.min(trip.days, isFromToday ? reach : from + reach);
    const perPlan = plan.highSpeed?.per === "Plan" ? plan.highSpeed.megabytes : Number.POSITIVE_INFINITY;
    /** Whether so many equal daily shares of the need fit. */
    const enough = (days: number, amount: Amount | number) => typeof need.data !== "number" || typeof amount !== "number" || days * need.data <= amount * trip.days;
    const remaining = open.slice();
    const made: Use = { remaining, served: 0n, units: 0, firstDay: from, lastDay: from, daysAtHome: 0, daysRoaming: 0, daysUsed: 0 };
    for (let day = from; day < end; day += 1) {
      const here = open[day]! & base;
      const away = open[day]! & roaming;
      if ((here | away) === 0n) continue;
      if (!enough(made.daysUsed + 1, perPlan) || (here !== 0n && !enough(made.daysAtHome + 1, plan.dataAtHome)) || (away !== 0n && !enough(made.daysRoaming + 1, plan.dataRoaming))) break;
      if (here !== 0n) made.daysAtHome += 1;
      if (away !== 0n) made.daysRoaming += 1;
      made.daysUsed += 1;
      made.served |= here | away;
      made.units += bitsOf(here | away);
      made.lastDay = day;
      remaining[day] = open[day]! & ~(here | away);
    }
    work += Math.max(1, end - from);
    return made.units === 0 ? null : made;
  };
  const firstOpen = (open: bigint[]): number => open.findIndex((mask) => mask !== 0n);
  const installationsOf = (steps: Step[]): number => new Set(steps.map(({ candidate }, index) => candidate.installKey ?? `#${index}`)).size;
  const fastOf = ({ candidate: { plan }, use: used }: Step): number | null => {
    const amounts = [...(used.daysAtHome > 0 ? [plan.dataAtHome] : []), ...(used.daysRoaming > 0 ? [plan.dataRoaming] : [])];
    const limit = plan.highSpeed === null ? null : plan.highSpeed.per === "Plan" ? plan.highSpeed.megabytes : plan.highSpeed.megabytes * used.daysUsed;
    if (amounts.includes("Unlimited")) return limit;
    return Math.min((amounts as number[]).reduce((sum, amount) => sum + amount, 0), limit ?? Number.POSITIVE_INFINITY);
  };
  const optionFrom = (steps: Step[], open: bigint[]): Option => {
    const fast = steps.map(fastOf);
    const all = fast.includes(null) ? null : (fast as number[]).reduce((sum, amount) => sum + amount, 0);
    // More than twice of what was asked for is of no value to this traveller.
    const fastMegabytes = all === null || typeof need.data !== "number" ? all : Math.min(all, 2 * need.data);
    const amountMinor = steps.reduce((sum, { candidate }) => sum + candidate.price, 0);
    const left = gapsIn(open.map((mask, day) => mask | unreachable[day]!), reasonOf);
    return {
      bundles: steps.map(({ candidate, use: { firstDay, lastDay, served } }) => ({ productId: candidate.plan.productId, firstDay, lastDay, places: namesOf(served) })),
      amountMinor, installations: installationsOf(steps), fastMegabytes: all, amountPerGigabyte: fastMegabytes === null || fastMegabytes === 0 ? null : amountMinor / (fastMegabytes / 1000), gaps: left,
    };
  };

  const found = new Map<string, Option>();
  const keep = (steps: Step[], open: bigint[]) => {
    const key = steps.map(({ candidate }) => candidate.plan.productId).sort().join(" ");
    if (!found.has(key)) found.set(key, optionFrom(steps, open));
  };
  let isComplete = true;
  const start = firstOpen(wanted);
  const alone: Step[] = [];
  if (start >= 0) {
    for (const candidate of candidates) {
      const used = use(candidate, wanted, start);
      if (!used) continue;
      const step = { candidate, use: used };
      alone.push(step);
      if (firstOpen(used.remaining) < 0) keep([step], used.remaining);
    }

    // Together, only the cheapest of the plans that do the same for this trip can matter.
    const alike = new Map<string, Candidate[]>();
    for (const candidate of candidates) {
      const { plan, base, roaming, reach, isFromToday, installKey } = candidate;
      const key = [base, roaming, Math.min(reach, trip.days), isFromToday, installKey, plan.dataAtHome, plan.dataRoaming, plan.highSpeed?.megabytes, plan.highSpeed?.per].join("|");
      const others = alike.get(key) ?? [];
      if (others.length < 2) alike.set(key, [...others, candidate]);
    }
    const useful = [...alike.values()].flat();
    const seen = new Map<string, { price: number; installations: number }[]>();
    const isBeaten = (price: number, installations: number): boolean => {
      let better = 0;
      for (const option of found.values()) if (option.installations <= installations && option.amountMinor <= price && (better += 1) >= alternatives) return true;
      return false;
    };
    const search = (steps: Step[], open: bigint[], price: number) => {
      const day = firstOpen(open);
      // Any plan for the trip has to cover this place on this day, so one place is enough to look at.
      let target: { bit: bigint; able: Candidate[] } | null = null;
      for (const place of namesOf(open[day]!)) {
        const bit = bitOf.get(place)!;
        const able = useful.filter((candidate) => (candidate.base | candidate.roaming) & bit && !(candidate.isFromToday && day >= candidate.reach));
        if (!target || able.length < target.able.length) target = { bit, able };
      }
      const next: Step[] = [];
      for (const candidate of target!.able) {
        if (work > workLimit) { isComplete = false; return; }
        const used = use(candidate, open, day);
        if (used && !(used.remaining[day]! & target!.bit)) next.push({ candidate, use: used });
      }
      next.sort((one, other) => one.candidate.price / one.use.units - other.candidate.price / other.use.units);
      for (const step of next) {
        if (work > workLimit) { isComplete = false; return; }
        const all = [...steps, step];
        const total = price + step.candidate.price;
        const installations = installationsOf(all);
        if (installations > need.mostInstallations || isBeaten(total, installations)) continue;
        if (firstOpen(step.use.remaining) < 0) { keep(all, step.use.remaining); continue; }
        if (all.length >= mostBundles) { isComplete = false; continue; }
        const key = `${step.use.remaining.join(",")}|${[...new Set(all.flatMap(({ candidate }) => candidate.installKey ?? []))].sort().join(",")}`;
        const before = seen.get(key) ?? [];
        if (before.filter((one) => one.price <= total && one.installations <= installations).length >= alternatives) continue;
        seen.set(key, [...before, { price: total, installations }]);
        search(all, step.use.remaining, total);
      }
    };
    work = 0;
    search([], wanted, 0);
  }

  // Nothing covers it all, so the plans that cover the most are shown with what they leave out.
  if (found.size === 0) {
    alone.sort((one, other) => other.use.units - one.use.units || one.candidate.price - other.candidate.price);
    for (const step of alone.slice(0, shown)) keep([step], step.use.remaining);
  }

  // An option with a plan that another option does without is no option.
  const keys = [...found.keys()].map((key) => key.split(" "));
  const isPartOf = (small: string[], large: string[]): boolean => { const rest = [...large]; return small.length < large.length && small.every((one) => { const at = rest.indexOf(one); if (at >= 0) rest.splice(at, 1); return at >= 0; }); };
  const options = [...found.values()].map((option, index) => ({ option, key: keys[index]!.join(" "), open: option.gaps.reduce((sum, { firstDay, lastDay }) => sum + lastDay - firstDay + 1, 0), index }))
    .filter(({ option, index }) => option.bundles.length === 1 || !keys.some((key) => isPartOf(key, keys[index]!)));
  type Ranked = (typeof options)[number];
  const byPrice = (one: Ranked, other: Ranked) => one.option.amountMinor - other.option.amountMinor;
  const byInstallations = (one: Ranked, other: Ranked) => one.option.installations - other.option.installations || one.option.bundles.length - other.option.bundles.length;
  const byData = (one: Ranked, other: Ranked) => (other.option.fastMegabytes ?? -1) - (one.option.fastMegabytes ?? -1);
  const byValue = (one: Ranked, other: Ranked) => (one.option.amountPerGigabyte ?? Number.MAX_VALUE) - (other.option.amountPerGigabyte ?? Number.MAX_VALUE);
  const byKey = (one: Ranked, other: Ranked) => (one.key < other.key ? -1 : 1);
  const ranked = (...orders: ((one: Ranked, other: Ranked) => number)[]): Ranked[] =>
    [...options].sort((one, other) => { for (const order of [(a: Ranked, b: Ranked) => a.open - b.open, ...orders, byKey]) { const difference = order(one, other); if (difference !== 0) return difference; } return 0; }).slice(0, shown);
  const cheapest = ranked(byPrice, byInstallations, byData);
  const fewestInstallations = ranked(byInstallations, byPrice, byData);
  const bestValue = ranked(byValue, byPrice, byInstallations);
  const kept = [...new Set([...cheapest, ...fewestInstallations, ...bestValue])];
  const placesOf = (list: Ranked[]) => list.map((one) => kept.indexOf(one));
  return { options: kept.map(({ option }) => option), ranking: { cheapest: placesOf(cheapest), fewestInstallations: placesOf(fewestInstallations), bestValue: placesOf(bestValue) }, gaps, isComplete };
}
