import { chooseDays } from "./allowances.ts";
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
  /** More than the limit when that is why the search stopped. */ work: number;
}

/** In a trip. */
export const mostDays = 365;
export const mostBundles = 8;
const shown = 10;
/** How many days of plans are tried for one request before the search stops. Well below a second. */
export const mostWork = 1_500_000;
/** So many alternatives are kept before dearer ones with as many installations are left out. */
const alternatives = 5;

interface Candidate { plan: Plan; price: number; base: bigint; roaming: bigint; installKey: string | null; /** From its first day, or from the first day of the trip for one that starts when it is bought. */ reach: number; isFromToday: boolean }
/** A plan in use. Its days are those that its data is used on. */
interface Use { candidate: Candidate; firstDay: number; lastDay: number; /** The day after the last that it can be used on. */ end: number; daysAtHome: number; daysRoaming: number; daysUsed: number; served: bigint; units: number; /** Whether its data ends before its days do, so that it matters what it is used for. */ isShort: boolean }
interface Served { use: Use; open: bigint[] }

const fits = (amount: Amount, need: Need["data"]): "data_unknown" | "not_unlimited" | "data_short" | null =>
  amount === null ? "data_unknown" : amount === "Unlimited" ? null : need === "Unlimited" ? "not_unlimited" : amount <= 0 ? "data_short" : null;

/** From the first day of a trip on, on how many days a plan can be used. Null when that depends on when the trip starts, and nobody has said. */
export function daysFrom({ validityDays, activation }: { validityDays: number; activation: Activation | null }, startsIn: number | null): number | null {
  // Without a word on when its days start, they may start when it is bought. The day to spare is for time zones.
  if (activation === "OnAssignment" || activation === null) return startsIn === null ? null : validityDays - 1 - startsIn;
  // Installing takes a connection, so it is done the day before.
  return activation === "OnInstall" ? validityDays - 1 : validityDays;
}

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
  const reach = daysFrom({ ...plan, validityDays: plan.validityDays }, trip.startsIn);
  if (reach === null) return none(plan.activation === null ? "activation_unknown" : "dates_needed");
  const isFromToday = plan.activation === "OnAssignment" || plan.activation === null;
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

  const counts = new Map<bigint, number>();
  const bitsOf = (mask: bigint): number => {
    let count = counts.get(mask);
    if (count === undefined) { count = 0; for (let rest = mask; rest > 0n; rest &= rest - 1n) count += 1; counts.set(mask, count); }
    return count;
  };
  let work = 0;
  /** Whether so many equal daily shares of the need fit. */
  const enough = (days: number, amount: Amount) => typeof need.data !== "number" || typeof amount !== "number" || days * need.data <= amount * trip.days;
  const started = (candidate: Candidate, day: number): Use =>
    ({ candidate, firstDay: day, lastDay: day, end: Math.min(trip.days, candidate.isFromToday ? candidate.reach : day + candidate.reach), daysAtHome: 0, daysRoaming: 0, daysUsed: 0, served: 0n, units: 0, isShort: false });
  /** Uses a plan on one day for these places. Null when its data does not reach. */
  const useOn = (use: Use, day: number, here: bigint, away: bigint): Use | null => {
    const { plan } = use.candidate;
    const [daysAtHome, daysRoaming, daysUsed] = [use.daysAtHome + (here === 0n ? 0 : 1), use.daysRoaming + (away === 0n ? 0 : 1), use.daysUsed + 1];
    if (!enough(daysAtHome, plan.dataAtHome) || !enough(daysRoaming, plan.dataRoaming) || (plan.highSpeed?.per === "Plan" && !enough(daysUsed, plan.highSpeed.megabytes))) return null;
    return { ...use, lastDay: day, daysAtHome, daysRoaming, daysUsed, served: use.served | here | away, units: use.units + bitsOf(here | away) };
  };
  /** Uses a plan from a day on, on every day that it can do something, until its days or its data are over. */
  const useFrom = (from: Use, open: bigint[], first: number): Served => {
    const { base, roaming } = from.candidate;
    const left = open.slice();
    let use = { ...from, isShort: false };
    work += Math.max(1, from.end - first);
    for (let day = first; day < from.end; day += 1) {
      const [here, away] = [open[day]! & base, open[day]! & roaming];
      if ((here | away) === 0n) continue;
      const next = useOn(use, day, here, away);
      if (!next) return { use: { ...use, isShort: true }, open: left };
      use = next;
      left[day] = open[day]! & ~(here | away);
    }
    return { use, open: left };
  };
  /** How many equal daily shares of the need fit. */
  const daysIn = (amount: Amount): number => (typeof need.data !== "number" || typeof amount !== "number" ? trip.days : Math.floor((amount * trip.days) / need.data));
  /** Uses a plan whose data is not enough for all of its days where it covers the most. Each kind of data goes on when the other is over. */
  const useBest = (from: Use): Served => {
    const { base, roaming, plan } = from.candidate;
    work += from.end - from.firstDay;
    const alike = [...Map.groupBy(Array.from({ length: from.end - from.firstDay }, (_, index) => from.firstDay + index).filter((day) => wanted[day]! & (base | roaming)), (day) => wanted[day]! & (base | roaming))];
    const chosen = chooseDays(alike.map(([mask, days]) => ({ days: days.length, home: bitsOf(mask & base), roaming: bitsOf(mask & roaming) })),
      { home: daysIn(plan.dataAtHome), roaming: daysIn(plan.dataRoaming), together: plan.highSpeed?.per === "Plan" ? daysIn(plan.highSpeed.megabytes) : trip.days });
    const daysOf = (kind: "home" | "roaming") => new Set(alike.flatMap(([, days], index) => days.slice(0, chosen[index]![kind])));
    const [atHome, away] = [daysOf("home"), daysOf("roaming")];
    let use: Use = { ...from, isShort: true };
    const left = wanted.slice();
    for (const day of [...new Set([...atHome, ...away])].sort((one, other) => one - other)) {
      const [here, other] = [atHome.has(day) ? wanted[day]! & base : 0n, away.has(day) ? wanted[day]! & roaming : 0n];
      const next = useOn(use, day, here, other);
      if (!next) continue;
      if (use.daysUsed === 0) next.firstDay = day;
      use = next;
      left[day] = wanted[day]! & ~(here | other);
    }
    return { use, open: left };
  };
  /** The ways to use a plan in a place on a day. With enough data there is one: for all that it can do from then on. */
  const waysToUse = (use: Use, open: bigint[], day: number, bit: bigint): (Served & { most: number })[] => {
    const { base, roaming } = use.candidate;
    if (day >= use.end || !((base | roaming) & bit)) return [];
    const all = useFrom(use, open, day);
    const most = all.use.units - use.units;
    if (!all.use.isShort) return most === 0 ? [] : [{ ...all, most }];
    // Data for home can be over while there is some for roaming, and the other way round.
    const [here, away] = [open[day]! & base, open[day]! & roaming];
    return ([[here, away], [here, 0n], [0n, away]] as const).filter(([one, other], index) => (one | other) & bit && (index === 0 || (here !== 0n && away !== 0n))).flatMap(([one, other]) => {
      const used = useOn(use, day, one, other);
      if (!used) return [];
      const left = open.slice();
      left[day] = open[day]! & ~(one | other);
      return [{ use: { ...used, isShort: true }, open: left, most }];
    });
  };
  const firstOpen = (open: bigint[]): number => open.findIndex((mask) => mask !== 0n);
  const installationsOf = (uses: Use[]): number => new Set(uses.map(({ candidate }, index) => candidate.installKey ?? `#${index}`)).size;
  const fastFrom = new Map<string, number | null>();
  /** What a plan brings to the trip while it lasts, also in places that another plan was taken for first. */
  const fastOf = ({ candidate: { plan, base, roaming }, firstDay, end }: Use): number | null => {
    const key = `${plan.productId}:${firstDay}`;
    const known = fastFrom.get(key);
    if (known !== undefined) return known;
    const daysWith = (places: bigint) => wanted.slice(firstDay, end).filter((mask) => mask & places).length;
    const [home, away, both] = [daysWith(base), daysWith(roaming), daysWith(base | roaming)];
    const [atHome, abroad] = ([[home, plan.dataAtHome], [away, plan.dataRoaming]] as const).map(([days, amount]) => (days === 0 ? 0 : amount === "Unlimited" ? Number.POSITIVE_INFINITY : amount ?? 0)) as [number, number];
    const daily = plan.highSpeed?.per === "24 hours" ? plan.highSpeed.megabytes : Number.POSITIVE_INFINITY;
    // What one kind of data cannot give on a day, the other cannot give on another. Without a day there is nothing, however fast.
    const on = (days: number) => (days === 0 ? 0 : days * daily);
    const most = Math.min(atHome + abroad, atHome + on(away), abroad + on(home), on(both), plan.highSpeed?.per === "Plan" ? plan.highSpeed.megabytes : Number.POSITIVE_INFINITY);
    const fast = most === Number.POSITIVE_INFINITY ? null : most;
    fastFrom.set(key, fast);
    return fast;
  };
  const fastIn = (uses: Use[]): number | null => {
    const fast = uses.map(fastOf);
    return fast.includes(null) ? null : (fast as number[]).reduce((sum, amount) => sum + amount, 0);
  };
  const optionFrom = (uses: Use[], open: bigint[]): Option => {
    const all = fastIn(uses);
    // More than twice of what was asked for is of no value to this traveller.
    const fastMegabytes = all === null || typeof need.data !== "number" ? all : Math.min(all, 2 * need.data);
    const amountMinor = uses.reduce((sum, { candidate }) => sum + candidate.price, 0);
    const left = gapsIn(open.map((mask, day) => mask | unreachable[day]!), reasonOf);
    return {
      bundles: uses.map(({ candidate, firstDay, lastDay, served }) => ({ productId: candidate.plan.productId, firstDay, lastDay, places: namesOf(served) })),
      amountMinor, installations: installationsOf(uses), fastMegabytes: all, amountPerGigabyte: fastMegabytes === null || fastMegabytes === 0 ? null : amountMinor / (fastMegabytes / 1000), gaps: left,
    };
  };

  const found = new Map<string, Option>();
  const keep = (uses: Use[], open: bigint[]) => {
    const key = uses.map(({ candidate }) => candidate.plan.productId).sort().join(" ");
    const [before, option] = [found.get(key), optionFrom(uses, open)];
    // The same plans can be worth more when they start on other days.
    if (!before || (option.fastMegabytes ?? -1) > (before.fastMegabytes ?? -1)) found.set(key, option);
  };
  let isComplete = true;
  let searched = 0;
  const start = firstOpen(wanted);
  if (start >= 0) {
    for (const candidate of candidates) {
      const { use, open } = useFrom(started(candidate, start), wanted, start);
      if (firstOpen(open) < 0) keep([use], open);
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
    const targets = [...bitOf.values()].map((bit) => ({ bit, able: useful.filter((candidate) => (candidate.base | candidate.roaming) & bit) })).sort((one, other) => one.able.length - other.able.length);
    const seen = new Map<string, { price: number; installations: number; bundles: number; fast: number }[]>();
    const isBeaten = (price: number, installations: number, bundles: number): boolean => {
      let better = 0;
      for (const option of found.values()) {
        if (option.installations > installations || option.amountMinor > price || option.bundles.length > bundles) continue;
        // Of those that are equal so far, the one with the most data wins, and nobody knows yet which that is.
        if (option.installations === installations && option.amountMinor === price && option.bundles.length === bundles) continue;
        if ((better += 1) >= alternatives) return true;
      }
      return false;
    };
    const search = (uses: Use[], open: bigint[], price: number) => {
      const day = firstOpen(open);
      // Any plan for the trip has to cover this place on this day, so one place is enough to look at.
      const { bit, able } = targets.find((target) => target.bit & open[day]!)!;
      const next: { uses: Use[]; open: bigint[]; price: number; order: number }[] = [];
      // A plan that was bought before costs nothing more.
      uses.forEach((use, index) => {
        if (use.isShort) for (const way of waysToUse(use, open, day, bit)) next.push({ uses: uses.with(index, way.use), open: way.open, price, order: 0 });
      });
      // No more plans than that, but what is left of these can do.
      const canBuy = uses.length < mostBundles;
      if (!canBuy && able.length > 0) isComplete = false;
      for (const candidate of canBuy ? able : []) {
        if (candidate.isFromToday && day >= candidate.reach) continue;
        if (work > workLimit) { isComplete = false; return; }
        for (const way of waysToUse(started(candidate, day), open, day, bit)) next.push({ uses: [...uses, way.use], open: way.open, price: price + candidate.price, order: candidate.price / Math.max(1, way.most) });
      }
      next.sort((one, other) => one.order - other.order);
      for (const one of next) {
        if (work > workLimit) { isComplete = false; return; }
        const installations = installationsOf(one.uses);
        if (installations > need.mostInstallations || isBeaten(one.price, installations, one.uses.length)) continue;
        if (firstOpen(one.open) < 0) { keep(one.uses, one.open); continue; }
        if (one.uses.length === mostBundles && !one.uses.some(({ isShort }) => isShort)) { isComplete = false; continue; }
        // What is open, and what is left of the plans that were bought.
        work += trip.days;
        const key = [one.open.map((mask) => mask.toString(36)).join(), ...one.uses.flatMap(({ candidate }) => candidate.installKey ?? []).sort(),
          ...one.uses.filter(({ isShort, end }) => isShort && end > day).map(({ candidate, end, daysAtHome, daysRoaming, daysUsed }) => `${candidate.plan.productId}:${end}:${daysAtHome}:${daysRoaming}:${daysUsed}`).sort()].join("|");
        const fast = fastIn(one.uses) ?? -1;
        const before = seen.get(key) ?? [];
        // More data only matters between those that are equal in all else.
        if (before.filter((other) => other.price <= one.price && other.installations <= installations && other.bundles <= one.uses.length
          && (other.fast >= fast || other.price < one.price || other.installations < installations || other.bundles < one.uses.length)).length >= alternatives) continue;
        seen.set(key, [...before, { price: one.price, installations, bundles: one.uses.length, fast }]);
        search(one.uses, one.open, one.price);
      }
    };
    work = 0;
    search([], wanted, 0);
    searched = work;

    // Nothing covers it all, so the plans that cover the most are shown with what they leave out.
    if (found.size === 0) {
      const alone = useful.flatMap((candidate) => {
        const reach = candidate.base | candidate.roaming;
        // How much there is to cover before each day, which is the most that starting on it can bring.
        const before = [0];
        for (const mask of wanted) before.push(before.at(-1)! + bitsOf(mask & reach));
        const starts = wanted.flatMap((mask, day) => {
          if (!(mask & reach) || (candidate.isFromToday && day >= candidate.reach)) return [];
          const use = started(candidate, day);
          return [{ use, most: before[use.end]! - before[day]! }];
        }).sort((one, other) => other.most - one.most);
        let best: Served | null = null;
        for (const { use, most } of starts) {
          // With enough data it brings all of that, so the first is the best.
          if (best && best.use.units >= most) break;
          const all = useFrom(use, wanted, use.firstDay);
          const served = all.use.isShort ? useBest(use) : all;
          if (!best || served.use.units > best.use.units) best = served;
        }
        return best && best.use.units > 0 ? [best] : [];
      });
      alone.sort((one, other) => other.use.units - one.use.units || one.use.candidate.price - other.use.candidate.price);
      for (const { use, open } of alone.slice(0, shown)) keep([use], open);
    }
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
  return { options: kept.map(({ option }) => option), ranking: { cheapest: placesOf(cheapest), fewestInstallations: placesOf(fewestInstallations), bestValue: placesOf(bestValue) }, gaps, isComplete, work: searched };
}

/** What one plan gets at first, which is enough for most of them, and what all of them get together. */
const workAlone = 20_000;
const mostWorkAlone = mostWork / 2;
/** Whether one plan, taken once or more often, covers all of the trip. Its price does not count, unlike for what is offered. Null when that takes too long to find out. */
export function isCoveredByOne(plans: Plan[], trip: Trip, need: Need, workLimit = mostWorkAlone): boolean | null {
  const places = [...new Set(trip.stops.flatMap((stop) => stop.places))];
  let open = plans.filter((plan) => places.every((place) => plan.base.includes(place) || plan.roaming.includes(place)));
  let left = workLimit;
  for (const most of [workAlone, workLimit]) {
    const unclear: Plan[] = [];
    for (const plan of open) {
      const limit = Math.min(most, left);
      if (limit <= 0) return null;
      const { options, work } = match([plan], trip, need, limit);
      if (options.some(({ gaps }) => gaps.length === 0)) return true;
      if (work > limit) unclear.push(plan);
      left -= work;
    }
    if (unclear.length === 0) return false;
    open = unclear;
  }
  return null;
}
