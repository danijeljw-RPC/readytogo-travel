import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { isCurrency } from "../lib/currencies.ts";

// What we charge. A price list is always whole and never changes. Publishing makes a new one and says from when it counts, and going back only says that an older one counts again.

export const modes = ["Replace", "Merge", "InsertOnly", "Scope"] as const;
export type Mode = (typeof modes)[number];
/** From a draft, or a list that there was before. */
export type Proposal =
  | { draftId: string; mode: Mode; /** Null for all. Only for a scope, which needs one of the two. */ currencies: string[] | null; regions: string[] | null }
  | { listId: number };
type PriceServices = Pick<Services, "db" | "now">;

export const proposalProblem = (proposal: Proposal): string | null => {
  if ("listId" in proposal) return null;
  const { mode, currencies, regions } = proposal;
  if (mode !== "Scope") return currencies || regions ? "scope_not_needed" : null;
  if (!currencies?.length && !regions?.length) return "scope_required";
  return currencies?.length === 0 || regions?.length === 0 || currencies?.some((currency) => !isCurrency(currency)) ? "scope_invalid" : null;
};

/**
 * Every price of the two lists side by side. A product is in a region when all that it is sold for is, so that a price for the world does not go with the one for Europe.
 * A price is a breach when it earns less than its rule asks for, or nothing, and nobody has accepted that.
 */
const changesSql = `with drafted as (
    select product_id, currency, amount_minor from esim.price_draft_items where draft_id = $2::uuid
    union all select product_id, currency, amount_minor from esim.price_list_items where list_id = $3::bigint
  ), base as (select product_id, currency, amount_minor from esim.price_list_items where list_id = $1::bigint),
  regional as (
    select v.product_id from (select distinct on (product_id) product_id, coverage_id from esim.product_versions order by product_id, number desc) v
      join esim.coverage_countries c on c.coverage_id = v.coverage_id and c.kind = 'Base'
     where $6::varchar[] is not null group by v.product_id having bool_and(coalesce(c.region = any($6::varchar[]), false))
  ), paired as (
    select product_id, currency, b.amount_minor as before, d.amount_minor as drafted,
           $4 <> 'Scope' or (($5::varchar[] is null or currency = any($5::varchar[])) and ($6::varchar[] is null or product_id in (select product_id from regional))) as is_inside
      from base b full join drafted d using (product_id, currency)
  ), resulting as (
    select *, case when not is_inside then before when $4 = 'Merge' then coalesce(drafted, before) when $4 = 'InsertOnly' then coalesce(before, drafted) else drafted end as after from paired
  ), changes as (
    select r.product_id, r.currency, r.before, r.after, r.drafted, m.cost, m.cost_currency, m.converted, m.left_percent, coalesce(m.is_stale, false) as is_stale,
           case when r.after is null and r.before is null then 'Outside' when r.before is null then 'Added' when r.after is null then 'Removed' when r.before <> r.after then 'Changed' else 'Same' end as action,
           r.drafted is not null and r.drafted is distinct from r.after as is_left_out,
           coalesce(m.is_low and not m.is_accepted, false) as is_breach
      from resulting r left join lateral esim.margin_at(r.product_id, r.currency, r.after, $7::timestamptz) m on r.after is not null
  )`;
const changesParameters = (baseId: number | null, proposal: Proposal, at: Date): unknown[] => ("listId" in proposal
  ? [baseId, null, proposal.listId, "Replace", null, null, at]
  : [baseId, proposal.draftId, null, proposal.mode, proposal.currencies, proposal.regions, at]);

/** What the tabs of the preview show. */
export const changeGroups = {
  added: "action = 'Added'", changed: "action = 'Changed'", removed: "action = 'Removed'", breaches: "is_breach", leftOut: "is_left_out", unchanged: "action = 'Same'",
} as const;
export type ChangeGroup = keyof typeof changeGroups;
export type PriceCounts = Record<ChangeGroup, number> & { /** In the list that would come of it. */ total: number; /** Without a cost that can be worked out in their currency. */ uncompared: number; /** Compared with exchange rates that are too old. */ stale: number };
export interface PricePreview extends PriceCounts { /** Of everything that the preview shows. */ key: string; listId: number | null; at: Date }

interface Current { id: number; listId: number; startsAt: Date }
const activationSql = `select id, list_id as "listId", starts_at as "startsAt" from esim.price_list_periods where starts_at`;
const currentAt = (db: Db, at: Date) => db.one<Current>(`${activationSql} <= $1 order by starts_at desc, id desc limit 1`, [at]);
/** There is never more than one, because the next would be built on a list that may not come. */
const scheduledAfter = (db: Db, at: Date) => db.one<Current>(`${activationSql} > $1 order by starts_at limit 1`, [at]);

/** Later than everything that was done before, so that two changes in the same instant still have an order. */
const clockOf = async (db: Db, now: Date): Promise<Date> =>
  new Date(Math.max(now.getTime(), ((await db.one<{ last: Date | null }>("select max(created_at) as last from esim.price_list_activations"))!.last?.getTime() ?? 0) + 1));

const exists = async (db: Db, proposal: Proposal): Promise<boolean> => await ("listId" in proposal
  ? db.one("select 1 from esim.price_lists where id = $1", [proposal.listId])
  : db.one("select 1 from esim.price_drafts where id = $1", [proposal.draftId])) !== undefined;

async function previewOn(db: Db, current: Current | undefined, proposal: Proposal, at: Date): Promise<PricePreview> {
  const counts = Object.entries(changeGroups).map(([name, condition]) => `count(*) filter (where ${condition}) as "${name}"`).join(", ");
  const { rows, ...found } = (await db.one<PriceCounts & { rows: string | null }>(
    `${changesSql} select ${counts}, count(after) as total, count(*) filter (where after is not null and converted is null) as uncompared, count(*) filter (where is_stale) as stale,
       md5(string_agg(concat_ws('|', product_id, currency, coalesce(before, 0), coalesce(after, 0), coalesce(drafted, 0), coalesce(cost::text, 'none'), coalesce(converted::text, 'none'), coalesce(left_percent::text, 'none'), is_stale, is_breach), ',' order by product_id, currency)) as rows from changes`,
    changesParameters(current?.listId ?? null, proposal, at)))!;
  return { ...found, at, listId: current?.listId ?? null, key: `${current?.id ?? 0}-${rows ?? "none"}` };
}
export async function previewPrices({ db, now }: PriceServices, proposal: Proposal): Promise<PricePreview | string> {
  const problem = proposalProblem(proposal);
  if (problem) return problem;
  if (!await exists(db, proposal)) return "prices_not_found";
  const at = await clockOf(db, now());
  return previewOn(db, await currentAt(db, at), proposal, at);
}

export interface PriceChange { productId: string; sku: string; currency: string; before: number | null; after: number | null; drafted: number | null; cost: number | null; costCurrency: string | null; /** What is left after the assumed expenses, in percent. */ leftPercent: number | null }
export const priceChanges = (db: Db, { listId, at }: Pick<PricePreview, "listId" | "at">, proposal: Proposal, group: ChangeGroup, offset: number, limit: number): Promise<PriceChange[]> => db.query(
  `${changesSql} select c.product_id as "productId", p.sku, c.currency, c.before, c.after, c.drafted, c.cost, c.cost_currency as "costCurrency", c.left_percent as "leftPercent" from changes c join esim.products p on p.id = c.product_id
    where ${changeGroups[group]} order by p.sku, c.currency offset $8 limit $9`, [...changesParameters(listId, proposal, at), offset, limit]);

export interface Publishing { requestId: string; key: string; /** Null for at once. */ startsAt: Date | null; reason: string; acceptsRemovals: boolean; acceptsBreaches: boolean }
/** One at a time, and all or nothing. */
export async function publishPrices({ db, now }: PriceServices, subject: string, proposal: Proposal, { requestId, key, startsAt, reason, acceptsRemovals, acceptsBreaches }: Publishing): Promise<{ id: number; listId: number } | string> {
  const problem = proposalProblem(proposal);
  if (problem) return problem;
  if (!reason.trim() || reason.length > 500) return "reason_invalid";
  return db.transaction(async (tx) => {
    await tx.run("lock table esim.price_list_activations in share row exclusive mode");
    const earlier = await tx.one<{ id: number; listId: number }>(`select id, list_id as "listId" from esim.price_list_activations where request_id = $1`, [requestId]);
    if (earlier) return earlier;
    // Imports hold this lock while they change products, regions and costs. Without it, the list could differ from what is compared here.
    await tx.query("select 1 from esim.supplier_accounts order by id for share");
    // The draft cannot be changed between the comparison and the end.
    if ("draftId" in proposal) await tx.one("select 1 from esim.price_drafts where id = $1 for share", [proposal.draftId]);
    if (!await exists(tx, proposal)) return "prices_not_found";
    const clock = await clockOf(tx, now());
    if (startsAt && startsAt <= clock) return "start_passed";
    if (await scheduledAfter(tx, clock)) return "prices_scheduled";
    const current = await currentAt(tx, clock);
    // Not in the instant that a scheduled list started, which would leave it open which of them counts.
    const at = new Date(Math.max(clock.getTime(), current ? current.startsAt.getTime() + 1 : 0));
    const preview = await previewOn(tx, current, proposal, at);
    if (preview.key !== key) return "prices_changed";
    if (preview.total === 0) return "prices_none";
    if (preview.added + preview.changed + preview.removed === 0) return "prices_same";
    if (preview.removed > 0 && !acceptsRemovals) return "removals_not_accepted";
    if (preview.breaches > 0 && !acceptsBreaches) return "breaches_not_accepted";
    let listId: number;
    if ("listId" in proposal) listId = proposal.listId;
    else {
      const { draftId, mode, currencies, regions } = proposal;
      listId = (await tx.one<{ id: number }>(
        "insert into esim.price_lists (request_id, based_on_id, mode, draft_id, currencies, regions, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id",
        [requestId, preview.listId, mode, draftId, currencies, regions, reason.trim(), subject, at]))!.id;
      await tx.run(`${changesSql} insert into esim.price_list_items (list_id, product_id, currency, amount_minor) select $8, product_id, currency, after from resulting where after is not null and $7::timestamptz is not null`,
        [...changesParameters(preview.listId, proposal, at), listId]);
    }
    return (await tx.one<{ id: number; listId: number }>(
      `insert into esim.price_list_activations (request_id, list_id, starts_at, removed, breaches, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, list_id as "listId"`,
      [requestId, listId, startsAt ?? at, preview.removed, preview.breaches, reason.trim(), subject, at]))!;
  });
}

/** Only before it starts. After that, the way back is to publish the list before it again. */
export const cancelPrices = ({ db, now }: PriceServices, subject: string, activationId: number, reason: string): Promise<string | null> => db.transaction(async (tx) => {
  if (!reason.trim() || reason.length > 500) return "reason_invalid";
  await tx.run("lock table esim.price_list_activations in share row exclusive mode");
  const at = await clockOf(tx, now());
  if ((await scheduledAfter(tx, at))?.id !== activationId) return "prices_not_scheduled";
  await tx.run("insert into esim.price_list_cancellations (activation_id, reason, created_by, created_at) values ($1, $2, $3, $4)", [activationId, reason.trim(), subject, at]);
  return null;
});

export interface Period {
  id: number; listId: number; startsAt: Date; /** Null while nothing follows it. */ endsAt: Date | null; isCancelled: boolean; removed: number; breaches: number; reason: string; createdBy: string; createdAt: Date;
  mode: Mode; currencies: string[] | null; regions: string[] | null; /** The draft that the list was made from. */ source: string | null; prices: number;
}
export const listPeriods = (db: Db, offset: number, limit: number): Promise<Period[]> => db.query(
  `select a.id, a.list_id as "listId", a.starts_at as "startsAt", p.ends_at as "endsAt", p.id is null as "isCancelled", a.removed, a.breaches, a.reason, a.created_by as "createdBy", a.created_at as "createdAt",
          l.mode, l.currencies, l.regions, d.name as source, (select count(*) from esim.price_list_items where list_id = l.id) as prices
     from esim.price_list_activations a join esim.price_lists l on l.id = a.list_id left join esim.price_list_periods p on p.id = a.id left join esim.price_drafts d on d.id = l.draft_id
    order by a.id desc offset $1 limit $2`, [offset, limit]);

export interface PriceDraft { id: string; name: string; createdBy: string; createdAt: Date; prices: number; currencies: string[] }
export const listDrafts = (db: Db, offset: number, limit: number): Promise<PriceDraft[]> => db.query(
  `select d.id, d.name, d.created_by as "createdBy", d.created_at as "createdAt", i.prices, i.currencies from esim.price_drafts d
     cross join lateral (select count(*) as prices, coalesce(array_agg(distinct currency::varchar), '{}') as currencies from esim.price_draft_items where draft_id = d.id) i
    order by d.created_at desc, d.id desc offset $1 limit $2`, [offset, limit]);
/** As the supplier names them, for choosing a scope. */
export const listRegions = async (db: Db): Promise<string[]> =>
  (await db.query<{ region: string }>("select distinct region from esim.coverage_countries where kind = 'Base' and region is not null order by region")).map(({ region }) => region);

export interface ListedPrice { sku: string; productId: string; currency: string; amountMinor: number }
export interface PriceFilter { currency: string | null; sku: string | null }
export const pricesIn = (db: Db, listId: number, { currency, sku }: PriceFilter, offset: number, limit: number): Promise<ListedPrice[]> => db.query(
  `select p.sku, i.product_id as "productId", i.currency, i.amount_minor as "amountMinor" from esim.price_list_items i join esim.products p on p.id = i.product_id
    where i.list_id = $1 and ($2::varchar is null or i.currency = $2) and ($3::varchar is null or p.sku = $3) order by p.sku, i.currency offset $4 limit $5`, [listId, currency, sku, offset, limit]);
export const priceListAt = async (db: Db, at: Date): Promise<number | null> => (await db.one<{ id: number | null }>("select esim.price_list_at($1) as id", [at]))!.id;
