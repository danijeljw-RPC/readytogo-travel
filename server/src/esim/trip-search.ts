import { z } from "zod";
import { digitsOf } from "../lib/currencies.ts";
import { isDate } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { Problem } from "../lib/problem.ts";
import type { Activation, Family, Item } from "./items.ts";
import { type Amount, match, mostBundles, mostWork, type Need, type Plan, type Trip } from "./matching.ts";
import { listGroups, listPlaces } from "./places.ts";

// Searches our own catalogue for a trip. What comes out is for customers, so costs and the supplier's names for its products stay out of it.

export const mostDays = 365;
const dayMs = 86_400_000;
const date = z.string().refine(isDate);
const need = z.strictObject({ megabytes: z.int().min(1).max(10_000_000).nullish(), isUnlimited: z.boolean().default(false) }).refine(({ megabytes, isUnlimited }) => isUnlimited === (megabytes == null));
export const tripSearch = z.strictObject({
  currency: z.string(),
  stops: z.array(z.strictObject({ place: z.string().max(10).nullish(), region: z.string().max(60).nullish(), from: date.nullish(), to: date.nullish() }).refine(({ place, region }) => !place !== !region)).min(1).max(40),
  from: date.nullish(), to: date.nullish(), days: z.int().min(1).max(mostDays).nullish(),
  travellers: z.array(z.strictObject({ count: z.int().min(1).max(20).default(1), data: need.nullish() })).min(1).max(10),
  hotspot: z.boolean().default(false), mostInstallations: z.int().min(1).max(mostBundles).default(mostBundles),
});
export type TripSearch = z.output<typeof tripSearch>;

interface PlanRow {
  productId: string; versionId: number; accountId: number; listId: number | null; name: string; family: Family | null; tier: string | null; profile: string | null;
  validityDays: number | null; activation: Activation | null; highSpeedMb: number | null; highSpeedPer: "24 hours" | "Plan" | null; throttleKbps: number | null; hotspot: boolean | null; technologies: string[] | null;
  amountMinor: number | null; isStopped: boolean; base: string[]; roaming: string[]; baseCount: number; roamingCount: number; placeCount: number; allowances: Item["allowances"];
}
/** Every published plan that works in one of the places, also those that cannot be bought now. */
const plansIn = (db: Db, at: Date, currency: string, places: string[], locale: string): Promise<PlanRow[]> => db.query(
  `with reach as materialized (
     select c.coverage_id, c.kind, coalesce(m.place_code, c.code) as place from esim.coverage_countries c left join esim.place_codes m on m.supplier_code = c.code),
   near as materialized (
     select coverage_id, coalesce(array_agg(distinct place::text) filter (where kind = 'Base' and place = any($3)), '{}') as base, coalesce(array_agg(distinct place::text) filter (where kind = 'Roaming' and place = any($3)), '{}') as roaming,
            count(distinct place) filter (where kind = 'Base') as at_home, count(distinct place) filter (where kind = 'Roaming') as away, count(distinct place) as places
       from reach group by coverage_id having bool_or(place = any($3))),
   offers as materialized (select * from esim.offers_at($1, $2)),
   prices as materialized (select product_id from esim.prices_at($1) where currency = $2)
   select p.product_id as "productId", v.id as "versionId", e.account_id as "accountId", o.list_id as "listId",
          coalesce((select t.name from esim.version_translations t where t.version_id = v.id and t.locale in ($4::text, split_part($4::text, '-', 1)) order by length(t.locale) desc limit 1), v.name) as name,
          v.family, v.tier, v.profile, v.validity_days as "validityDays", v.activation, v.high_speed_mb as "highSpeedMb", v.high_speed_per as "highSpeedPer", v.throttle_kbps as "throttleKbps", v.hotspot, v.technologies,
          o.amount_minor as "amountMinor", o.product_id is null and q.product_id is not null as "isStopped", n.base, n.roaming, n.at_home as "baseCount", n.away as "roamingCount", n.places as "placeCount",
          (select coalesce(json_agg(json_build_object('service', a.service, 'usedIn', a.used_in, 'amount', a.amount, 'isUnlimited', a.is_unlimited)), '[]') from esim.version_allowances a where a.version_id = v.id) as allowances
     from esim.products_at($1) p join esim.product_versions v on v.id = p.version_id join near n on n.coverage_id = v.coverage_id join esim.products e on e.id = p.product_id
     left join offers o on o.product_id = p.product_id left join prices q on q.product_id = p.product_id`, [at, currency, places, locale]);

/** The largest single allowance, because nobody says that two of them add up. Data that is not said to be for roaming is for home. */
function dataIn(allowances: Item["allowances"], isRoaming: boolean): Amount {
  const own = allowances.filter(({ service, usedIn }) => service === "Data" && (usedIn === "Roaming") === isRoaming);
  if (own.some(({ isUnlimited }) => isUnlimited)) return "Unlimited";
  const known = own.flatMap(({ amount }) => (amount === null ? [] : [Number(amount)]));
  return known.length === 0 ? null : Math.max(...known);
}
const planFrom = (row: PlanRow): Plan => ({
  productId: row.productId, versionId: row.versionId, accountId: row.accountId, profile: row.profile, validityDays: row.validityDays, activation: row.activation, hotspot: row.hotspot, amountMinor: row.amountMinor, isStopped: row.isStopped,
  highSpeed: row.highSpeedMb !== null && row.highSpeedPer !== null ? { megabytes: row.highSpeedMb, per: row.highSpeedPer } : null, base: row.base, roaming: row.roaming,
  dataAtHome: dataIn(row.allowances, false), dataRoaming: dataIn(row.allowances, true),
});
const amountOut = (amount: Amount) => (amount === null ? null : { megabytes: amount === "Unlimited" ? null : amount, isUnlimited: amount === "Unlimited" });

const isUsable = (amount: Amount): boolean => amount === "Unlimited" || (amount !== null && amount > 0);
/** As customers see it. A place counts only when the plan has data there. */
function planOut(row: PlanRow, currency: string) {
  const plan = planFrom(row);
  const [atHome, away] = [isUsable(plan.dataAtHome), isUsable(plan.dataRoaming)];
  return {
    id: row.productId, versionId: row.versionId, name: row.name, family: row.family, amount: row.amountMinor! / 10 ** digitsOf(currency), validityDays: row.validityDays, activation: row.activation,
    data: amountOut(plan.dataAtHome), roamingData: amountOut(plan.dataRoaming), highSpeed: plan.highSpeed, throttleKbps: row.throttleKbps, hotspot: row.hotspot, technologies: row.technologies,
    // Of the places asked about, and of everywhere.
    places: [...new Set([...(atHome ? row.base : []), ...(away ? row.roaming : [])])].sort(), placeCount: atHome && away ? row.placeCount : atHome ? row.baseCount : away ? row.roamingCount : 0,
  };
}

const bad = (code: string) => new Problem(400, code, "Bad Request");
const between = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / dayMs);

/** The days of the trip by number, or null as long as nobody has said how long it is. */
async function tripFrom(db: Db, search: TripSearch, now: Date): Promise<{ trip: Trip | null; places: string[]; from: string | null }> {
  const [known, groups] = [new Set((await listPlaces(db)).map(({ code }) => code)), new Map((await listGroups(db)).filter(({ isShown }) => isShown).map((group) => [group.key, group.places]))];
  const stops = search.stops.map((stop) => {
    const places = stop.place ? (known.has(stop.place) ? [stop.place] : null) : groups.get(stop.region!) ?? null;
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
    return { places, from, trip: { days, startsIn: Math.max(0, startsIn), stops: stops.map((stop) => ({ places: stop.places, firstDay: stop.from ? between(from, stop.from) : 0, lastDay: stop.to ? between(from, stop.to) : days - 1 })) } };
  }
  if (dated.length > 0) throw bad("dates_invalid");
  return { places, from: null, trip: search.days ? { days: search.days, startsIn: null, stops: stops.map((stop) => ({ places: stop.places, firstDay: 0, lastDay: search.days! - 1 })) } : null };
}

export async function searchForTrip(db: Db, search: TripSearch, now: Date, locale: string) {
  const { trip, places, from } = await tripFrom(db, search, now);
  const money = (minor: number) => minor / 10 ** digitsOf(search.currency);
  const answer = { currency: search.currency, from, days: trip?.days ?? null };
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
  const travellers = [...needs.values()].map(({ data, count }) => {
    const found = match(plans, trip, { data, hotspot: search.hotspot, mostInstallations: search.mostInstallations }, mostWork / needs.size);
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
  const isDateMissing = travellers.some(({ gaps }) => gaps.some(({ reason }) => reason === "dates_needed" || reason === "activation_unknown"));
  return {
    ...answer,
    // With them, fewer plans or cheaper ones may do.
    questions: [...(trip.startsIn === null && isDateMissing ? ["dates"] : []), ...(search.stops.length > 1 && search.stops.some((stop) => !stop.from) ? ["stop_dates"] : [])],
    travellers,
    plans: rows.filter(({ productId }) => used.has(productId)).sort((one, other) => (one.productId < other.productId ? -1 : 1)).map((row) => planOut(row, search.currency)),
  };
}
