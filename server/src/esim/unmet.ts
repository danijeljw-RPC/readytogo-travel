import { createHash } from "node:crypto";
import type { Services } from "../lib/api.ts";
import { causeOf, type Db } from "../lib/db.ts";
import type { GapReason, Match } from "./matching.ts";

// Counts the trips that no single plan covers, so that staff see which ones to ask the supplier for. Nothing is kept of who searched.

export const unmetKinds = ["NoPlan", "NotEnough", "SeveralPlans"] as const;
export type UnmetKind = (typeof unmetKinds)[number];
export interface Unmet { kind: UnmetKind; places: string[]; lacking: string[] }

const nothingThere: GapReason[] = ["no_plan", "no_price", "not_for_sale"];
/** These say that the customer has not told us enough. */
const isOpen = (reason: GapReason, isDated: boolean) => reason === "dates_needed" || (reason === "activation_unknown" && !isDated);

/** What was missing for the travellers of one search. Null when a single plan covers the trip, or that cannot be said yet. */
export function unmetIn(places: string[], isDated: boolean, matches: (Pick<Match, "gaps" | "options"> & { /** Asked only when no option shows it. */ isCoveredByOne: () => boolean })[]): Unmet | null {
  const all = [...new Set(places)].sort();
  const gaps = matches.flatMap((one) => one.gaps);
  const of = (wanted: (reason: GapReason) => boolean) => all.filter((place) => gaps.some((gap) => gap.place === place && wanted(gap.reason)));
  const none = of((reason) => nothingThere.includes(reason));
  if (none.length > 0) return { kind: "NoPlan", places: all, lacking: none };
  if (gaps.some(({ reason }) => isOpen(reason, isDated))) return null;
  const short = of(() => true);
  if (short.length > 0) return { kind: "NotEnough", places: all, lacking: short };
  // The same plan twice covers all the places too.
  // Cheaper combinations can leave no room for it among the options.
  const isMet = all.length === 1 || matches.every(({ options, isCoveredByOne }) => options.some((option) => option.gaps.length === 0 && new Set(option.bundles.map(({ productId }) => productId)).size === 1) || isCoveredByOne());
  return isMet ? null : { kind: "SeveralPlans", places: all, lacking: [] };
}

/** The customer gets their answer even when this fails. */
export async function countUnmet(db: Db, now: Date, unmet: Unmet | null): Promise<void> {
  if (!unmet) return;
  const { kind, places, lacking } = unmet;
  const key = createHash("sha256").update(JSON.stringify([kind, places, lacking])).digest("hex");
  await db.run(
    `insert into esim.unmet_searches as u (month, key, kind, places, lacking, searches) values ($1, $2, $3, $4, $5, 1)
     on conflict (month, key) do update set searches = u.searches + 1`, [`${now.toISOString().slice(0, 7)}-01`, key, kind, places, lacking])
    .catch((error: unknown) => console.error(JSON.stringify({ message: "an unmet eSIM search could not be counted", ...causeOf(error) })));
}

const keptMonths = 24;
const monthsBack = (now: Date, months: number): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1)).toISOString().slice(0, 10);
export const forgetUnmet = async ({ db, now }: Pick<Services, "db" | "now">): Promise<void> => {
  await db.run("delete from esim.unmet_searches where month < $1", [monthsBack(now(), keptMonths)]);
};

export interface UnmetRow extends Unmet { searches: number; /** Published plans with data in all of the places. Those for a ship are not among them. */ plans: number }
/** The most frequent ones of this month and those before it. */
export const unmetSearches = (db: Db, now: Date, { months, kind, place }: { months: number; kind: UnmetKind | null; place: string | null }, offset: number, limit: number | null): Promise<UnmetRow[]> => db.query(
  `with found as (
     select kind, places, lacking, sum(searches) as searches from esim.unmet_searches
      where month >= $1 and ($2::varchar is null or kind = $2) and ($3::varchar is null or $3 = any(places)) group by kind, places, lacking order by searches desc, places, kind, lacking offset $4 limit $5),
   reach as materialized (
     select n.product_id, array_agg(distinct coalesce(m.place_code, c.code)::varchar) as places from esim.products_at($6) n join esim.product_versions v on v.id = n.version_id
       join esim.coverage_countries c on c.coverage_id = v.coverage_id
         and exists (select 1 from esim.version_allowances a where a.version_id = v.id and a.service = 'Data' and (a.is_unlimited or a.amount > 0) and (a.used_in is not distinct from 'Roaming') = (c.kind = 'Roaming'))
       left join esim.place_codes m on m.supplier_code = c.code
      where not exists (select 1 from esim.ship_services s where s.product_id = n.product_id and not s.is_mistake) group by n.product_id)
   select f.kind, f.places, f.lacking, f.searches::float8 as searches, (select count(*) from reach r where r.places @> f.places) as plans from found f order by f.searches desc, f.places, f.kind, f.lacking`,
  [monthsBack(now, months - 1), kind, place, offset, limit, now]);
