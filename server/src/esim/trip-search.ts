import { z } from "zod";
import { digitsOf } from "../lib/currencies.ts";
import { isDate } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { Problem } from "../lib/problem.ts";
import { listPorts, plansAtSea } from "./cruises.ts";
import { isCoveredByOne, match, mostBundles, mostWork, type Need, type Trip } from "./matching.ts";
import { listGroups, listPlaces } from "./places.ts";
import { amountOut, planFrom, planOut, plansIn } from "./shop-plans.ts";
import { countUnmet, unmetIn } from "./unmet.ts";

// Searches our own catalogue for a trip. What comes out is for customers, so costs and the supplier's names for its products stay out of it.

export const mostDays = 365;
const dayMs = 86_400_000;
const date = z.string().refine(isDate);
const need = z.strictObject({ megabytes: z.int().min(1).max(10_000_000).nullish(), isUnlimited: z.boolean().default(false) }).refine(({ megabytes, isUnlimited }) => isUnlimited === (megabytes == null));
export const tripSearch = z.strictObject({
  currency: z.string(),
  stops: z.array(z.strictObject({ place: z.string().max(10).nullish(), region: z.string().max(60).nullish(), port: z.string().max(60).nullish(), from: date.nullish(), to: date.nullish() }).refine(({ place, region, port }) => [place, region, port].filter(Boolean).length === 1)).min(1).max(300),
  from: date.nullish(), to: date.nullish(), days: z.int().min(1).max(mostDays).nullish(),
  travellers: z.array(z.strictObject({ count: z.int().min(1).max(20).default(1), data: need.nullish() })).min(1).max(10),
  hotspot: z.boolean().default(false), mostInstallations: z.int().min(1).max(mostBundles).default(mostBundles),
  /** With it, service on the ship itself is looked for too. */
  ship: z.strictObject({ line: z.string().trim().max(100).nullish(), name: z.string().trim().max(100).nullish() }).nullish(),
});
export type TripSearch = z.output<typeof tripSearch>;

const bad = (code: string) => new Problem(400, code, "Bad Request");
const between = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / dayMs);

/** The days of the trip by number, or null as long as nobody has said how long it is. */
async function tripFrom(db: Db, search: TripSearch, now: Date): Promise<{ trip: Trip | null; places: string[]; from: string | null; to: string | null }> {
  const [known, groups] = [new Set((await listPlaces(db)).map(({ code }) => code)), new Map((await listGroups(db)).filter(({ isShown }) => isShown).map((group) => [group.key, group.places]))];
  const ports = search.stops.some(({ port }) => port) ? new Map((await listPorts(db)).map(({ key, place }) => [key, place])) : null;
  const stops = search.stops.map((stop) => {
    if (stop.port && !ports!.has(stop.port)) throw bad("port_unknown");
    const places = stop.port ? [ports!.get(stop.port)!] : stop.place ? (known.has(stop.place) ? [stop.place] : null) : groups.get(stop.region!) ?? null;
    if (!places || places.length === 0) throw bad("place_unknown");
    if (!stop.from !== !stop.to) throw bad("dates_invalid");
    return { places, from: stop.from ?? null, to: stop.to ?? null };
  });
  const places = [...new Set(stops.flatMap((stop) => stop.places))];
  if (!search.from !== !search.to) throw bad("dates_invalid");
  const dated = stops.flatMap(({ from, to }) => (from && to ? [{ from, to }] : []));
  // Only the stops can give the dates of the trip when each has its own.
  const from = search.from ?? (dated.length === stops.length ? dated.map((stop) => stop.from).sort()[0]! : null);
  const to = search.to ?? (dated.length === stops.length ? dated.map((stop) => stop.to).sort().at(-1)! : null);
  if (from && to) {
    const days = between(from, to) + 1;
    if (days < 1 || (search.days && search.days !== days)) throw bad("dates_invalid");
    if (days > mostDays) throw bad("trip_too_long");
    const startsIn = between(now.toISOString().slice(0, 10), from);
    // It can still be yesterday where the traveller is.
    if (startsIn < -1) throw bad("dates_past");
    if (dated.some((stop) => stop.from > stop.to || stop.from < from || stop.to > to)) throw bad("dates_invalid");
    return { places, from, to, trip: { days, startsIn: Math.max(0, startsIn), stops: stops.map((stop) => ({ places: stop.places, firstDay: stop.from ? between(from, stop.from) : 0, lastDay: stop.to ? between(from, stop.to) : days - 1 })) } };
  }
  if (dated.length > 0) throw bad("dates_invalid");
  return { places, from: null, to: null, trip: search.days ? { days: search.days, startsIn: null, stops: stops.map((stop) => ({ places: stop.places, firstDay: 0, lastDay: search.days! - 1 })) } : null };
}

export async function searchForTrip(db: Db, search: TripSearch, now: Date, locale: string) {
  const { trip, places, from, to } = await tripFrom(db, search, now);
  const money = (minor: number) => minor / 10 ** digitsOf(search.currency);
  const found = search.ship ? await plansAtSea(db, now, search.currency, { line: search.ship.line ?? null, ship: search.ship.name ?? null, from, to }, locale) : null;
  const atSea = search.ship ? { status: !found ? "DetailsNeeded" : found.length === 0 ? "NotConfirmed" : "Confirmed", plans: found ?? [] } : null;
  const answer = { currency: search.currency, from, days: trip?.days ?? null, atSea };
  if (!trip) return { ...answer, questions: ["dates"], travellers: [], plans: [] };
  const rows = await plansIn(db, now, search.currency, places, locale);
  const plans = rows.map(planFrom);

  const needs = new Map<string, { data: Need["data"]; count: number }>();
  for (const { data, count } of search.travellers) {
    const asked = !data ? "Any" : data.isUnlimited ? "Unlimited" : data.megabytes!;
    needs.set(String(asked), { data: asked, count: (needs.get(String(asked))?.count ?? 0) + count });
  }
  const day = (number: number) => number + 1;
  const used = new Set<string>();
  const matches: Parameters<typeof unmetIn>[2] = [];
  const travellers = [...needs.values()].map(({ data, count }) => {
    const wanted: Need = { data, hotspot: search.hotspot, mostInstallations: search.mostInstallations };
    const found = match(plans, trip, wanted, mostWork / needs.size);
    matches.push({ ...found, isCoveredByOne: () => isCoveredByOne(plans, trip, wanted) });
    const gapsOut = (gaps: typeof found.gaps) => gaps.map(({ place, firstDay, lastDay, reason }) => ({ place, firstDay: day(firstDay), lastDay: day(lastDay), reason }));
    return {
      count, data: data === "Any" ? null : amountOut(data), isComplete: found.isComplete, gaps: gapsOut(found.gaps), ranking: found.ranking,
      options: found.options.map((option) => {
        for (const { productId } of option.bundles) used.add(productId);
        return {
          coversTrip: option.gaps.length === 0, amount: money(option.amountMinor), totalAmount: money(option.amountMinor * count), bundleCount: option.bundles.length, installationCount: option.installations,
          fastMegabytes: option.fastMegabytes, amountPerGigabyte: option.amountPerGigabyte === null ? null : Number(money(option.amountPerGigabyte).toFixed(digitsOf(search.currency) + 2)),
          bundles: option.bundles.map(({ productId, firstDay, lastDay, places: served }) => ({ planId: productId, firstDay: day(firstDay), lastDay: day(lastDay), places: served })), gaps: gapsOut(option.gaps),
        };
      }),
    };
  });
  await countUnmet(db, now, unmetIn(places, trip.startsIn !== null, matches));
  const isDateMissing = travellers.some(({ gaps }) => gaps.some(({ reason }) => reason === "dates_needed" || reason === "activation_unknown"));
  return {
    ...answer,
    // With them, fewer plans or cheaper ones may do.
    questions: [...(trip.startsIn === null && isDateMissing ? ["dates"] : []), ...(search.stops.length > 1 && search.stops.some((stop) => !stop.from) ? ["stop_dates"] : [])],
    travellers,
    plans: rows.filter(({ productId }) => used.has(productId)).sort((one, other) => (one.productId < other.productId ? -1 : 1)).map((row) => planOut(row, search.currency)),
  };
}
