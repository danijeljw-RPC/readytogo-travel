import { digitsOf } from "../lib/currencies.ts";
import type { Db } from "../lib/db.ts";
import type { Activation, Family, Item, Network } from "./items.ts";
import type { Amount, Plan } from "./matching.ts";
import { payableCurrencies } from "./payable.ts";

// The plans as customers see them. Costs, suppliers and the supplier's names for its products stay out of it.

/** What a version of a plan is. */
export interface VersionRow {
  versionId: number; name: string; family: Family | null; validityDays: number | null; activation: Activation | null; highSpeedMb: number | null; highSpeedPer: "24 hours" | "Plan" | null; throttleKbps: number | null;
  hotspot: boolean | null; technologies: string[] | null; allowances: Item["allowances"];
}
/** Of the version v, with the language as a parameter. */
const versionColumns = (locale: string) => `v.id as "versionId",
          coalesce((select t.name from esim.version_translations t where t.version_id = v.id and t.locale in (${locale}::text, split_part(${locale}::text, '-', 1)) order by length(t.locale) desc limit 1), v.name) as name,
          v.family, v.validity_days as "validityDays", v.activation, v.high_speed_mb as "highSpeedMb", v.high_speed_per as "highSpeedPer", v.throttle_kbps as "throttleKbps", v.hotspot, v.technologies,
          (select coalesce(json_agg(json_build_object('service', a.service, 'usedIn', a.used_in, 'amount', a.amount, 'isUnlimited', a.is_unlimited)), '[]') from esim.version_allowances a where a.version_id = v.id) as allowances`;
export interface PlanRow extends VersionRow {
  productId: string; accountId: number; listId: number | null; tier: string | null; profile: string | null;
  amountMinor: number | null; isStopped: boolean; base: string[]; roaming: string[]; baseCount: number; roamingCount: number; placeCount: number;
}
/** Every published plan that works in one of the places, also those that cannot be bought now. Those for use on a ship are not among them. */
export const plansIn = (db: Db, at: Date, currency: string, places: string[], locale: string): Promise<PlanRow[]> => db.query(
  `with reach as materialized (
     select c.coverage_id, c.kind, coalesce(m.place_code, c.code) as place from esim.coverage_countries c left join esim.place_codes m on m.supplier_code = c.code),
   near as materialized (
     select coverage_id, coalesce(array_agg(distinct place::text) filter (where kind = 'Base' and place = any($3)), '{}') as base, coalesce(array_agg(distinct place::text) filter (where kind = 'Roaming' and place = any($3)), '{}') as roaming,
            count(distinct place) filter (where kind = 'Base') as at_home, count(distinct place) filter (where kind = 'Roaming') as away, count(distinct place) as places
       from reach group by coverage_id having bool_or(place = any($3))),
   offers as materialized (select * from esim.offers_at($1, $2)),
   prices as materialized (select product_id from esim.prices_at($1) where currency = $2)
   select p.product_id as "productId", e.account_id as "accountId", o.list_id as "listId", v.tier, v.profile, ${versionColumns("$4")},
          o.amount_minor as "amountMinor", o.product_id is null and q.product_id is not null as "isStopped", n.base, n.roaming, n.at_home as "baseCount", n.away as "roamingCount", n.places as "placeCount"
     from esim.products_at($1) p join esim.product_versions v on v.id = p.version_id join near n on n.coverage_id = v.coverage_id join esim.products e on e.id = p.product_id
     left join offers o on o.product_id = p.product_id left join prices q on q.product_id = p.product_id
    where not exists (select 1 from esim.ship_services s where s.product_id = p.product_id and not s.is_mistake)`, [at, currency, places, locale]);

/** The largest single allowance, because nobody says that two of them add up. Data that is not said to be for roaming is for home. */
function dataIn(allowances: Item["allowances"], isRoaming: boolean): Amount {
  const own = allowances.filter(({ service, usedIn }) => service === "Data" && (usedIn === "Roaming") === isRoaming);
  if (own.some(({ isUnlimited }) => isUnlimited)) return "Unlimited";
  const known = own.flatMap(({ amount }) => (amount === null ? [] : [Number(amount)]));
  return known.length === 0 ? null : Math.max(...known);
}
export const planFrom = (row: PlanRow): Plan => ({
  productId: row.productId, versionId: row.versionId, accountId: row.accountId, profile: row.profile, validityDays: row.validityDays, activation: row.activation, hotspot: row.hotspot, amountMinor: row.amountMinor, isStopped: row.isStopped,
  highSpeed: row.highSpeedMb !== null && row.highSpeedPer !== null ? { megabytes: row.highSpeedMb, per: row.highSpeedPer } : null, base: row.base, roaming: row.roaming,
  dataAtHome: dataIn(row.allowances, false), dataRoaming: dataIn(row.allowances, true),
});
export const amountOut = (amount: Amount) => (amount === null ? null : { megabytes: amount === "Unlimited" ? null : amount, isUnlimited: amount === "Unlimited" });

const isUsable = (amount: Amount): boolean => amount === "Unlimited" || (amount !== null && amount > 0);
/** What customers are told that a version is, also long after it was sold. */
export const factsOut = (row: VersionRow) => ({
  name: row.name, family: row.family, validityDays: row.validityDays, activation: row.activation, data: amountOut(dataIn(row.allowances, false)), roamingData: amountOut(dataIn(row.allowances, true)),
  highSpeed: row.highSpeedMb !== null && row.highSpeedPer !== null ? { megabytes: row.highSpeedMb, per: row.highSpeedPer } : null, throttleKbps: row.throttleKbps, hotspot: row.hotspot, technologies: row.technologies,
});
export const versionsOf = (db: Db, ids: number[], locale: string): Promise<VersionRow[]> => db.query(`select ${versionColumns("$2")} from esim.product_versions v where v.id = any($1::bigint[])`, [ids, locale]);
/** Whether a version has data that can be used in a country of its coverage, as a part of a query. Data for home and for roaming can differ. */
export const hasDataSql = (version: string, country: string): string =>
  `exists (select 1 from esim.version_allowances a where a.version_id = ${version}.id and a.service = 'Data' and (a.is_unlimited or a.amount > 0) and (a.used_in is not distinct from 'Roaming') = (${country}.kind = 'Roaming'))`;
/** Whether it has data for the places that are its own. Without any, it only roams, wherever it works. */
export const hasDataAtHome = ({ allowances }: VersionRow): boolean => isUsable(dataIn(allowances, false));
/** As customers see it. A place counts only when the plan has data there. */
export function planOut(row: PlanRow, currency: string) {
  const plan = planFrom(row);
  const [atHome, away] = [isUsable(plan.dataAtHome), isUsable(plan.dataRoaming)];
  const places = [...new Set([...(atHome ? row.base : []), ...(away ? row.roaming : [])])].sort();
  return {
    id: row.productId, versionId: row.versionId, amount: row.amountMinor! / 10 ** digitsOf(currency), ...factsOut(row),
    // Of the places asked about, and of everywhere.
    places, roamingPlaces: places.filter((place) => !atHome || !row.base.includes(place)), placeCount: atHome && away ? row.placeCount : atHome ? row.baseCount : away ? row.roamingCount : 0,
  };
}

const plansAtOnce = 30;
/** Whether it has unlimited data in every one of the places asked about where it works. Data for home and for roaming can differ. */
function isEndless(row: PlanRow, places: string[]): boolean {
  const { dataAtHome, dataRoaming } = planFrom(row);
  return places.every((place) => (dataAtHome === "Unlimited" && row.base.includes(place)) || (dataRoaming === "Unlimited" && row.roaming.includes(place)));
}
/** What can be bought for one of the places: what covers the most of them first, then the cheapest. */
export async function browsePlans(db: Db, at: Date, { currency, places, isUnlimited, page }: { currency: string; places: string[]; isUnlimited: boolean | null; page: number }, locale: string) {
  const found = (await plansIn(db, at, currency, places, locale)).filter(({ amountMinor }) => amountMinor !== null).map((row) => ({ row, plan: planOut(row, currency) }))
    .filter(({ row, plan }) => plan.places.length > 0 && (isUnlimited === null || isUnlimited === isEndless(row, plan.places))).map(({ plan }) => plan);
  found.sort((one, other) => other.places.length - one.places.length || one.amount - other.amount || (one.id < other.id ? -1 : 1));
  return { currency, total: found.length, plans: found.slice((page - 1) * plansAtOnce, page * plansAtOnce) };
}

/** One plan with every country and network, as the supplier has confirmed them. Null when it cannot be bought now. */
export async function planDetails(db: Db, at: Date, id: string, currency: string, locale: string) {
  const reach = await db.query<{ place: string; kind: "Base" | "Roaming"; networks: Pick<Network, "name" | "technologies" | "certainty">[] | null }>(
    `select p.code as place, c.kind, case when c.has_networks then coalesce((select json_agg(json_build_object('name', n.name, 'technologies', n.technologies, 'certainty', n.certainty) order by n.name, n.tadig) from esim.coverage_networks n
              where n.coverage_id = c.coverage_id and n.country_code = c.code and n.country_kind = c.kind), '[]') end as networks
       from esim.products_at($1) o join esim.product_versions v on v.id = o.version_id join esim.coverage_countries c on c.coverage_id = v.coverage_id
       left join esim.place_codes m on m.supplier_code = c.code join esim.places p on p.code = coalesce(m.place_code, c.code)
      where o.product_id = $2 order by p.code, c.kind`, [at, id]);
  const row = (await plansIn(db, at, currency, [...new Set(reach.map(({ place }) => place))], locale)).find(({ productId }) => productId === id);
  if (!row || row.amountMinor === null) return null;
  const plan = planOut(row, currency);
  const isReached = ({ kind }: { kind: "Base" | "Roaming" }) => isUsable(kind === "Base" ? planFrom(row).dataAtHome : planFrom(row).dataRoaming);
  const countries = [...new Map(reach.filter((one) => plan.places.includes(one.place) && isReached(one)).reverse().map((one) => [one.place, one])).values()].reverse();
  return { currency, ...plan, countries: countries.map(({ place, kind, networks }) => ({ place, isRoaming: kind === "Roaming", networks })) };
}

/** In which something can be bought now. */
export const currenciesForSale = async (db: Db, at: Date): Promise<string[]> => (await db.query<{ currency: string }>(
  "select distinct i.currency from esim.products_at($1) p join esim.prices_at($1) i on i.product_id = p.product_id where not esim.is_stopped(p.product_id, $1) and i.currency = any($2) order by i.currency", [at, payableCurrencies])).map(({ currency }) => currency);
