import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { publish } from "./catalogue.ts";
import type { Family } from "./items.ts";

// What staff see of all products together, and what they can do to one. Costs are in here, so nothing of it may reach a customer.

type ShopServices = Pick<Services, "db" | "now">;

export const gaps = { price: "No price", cost: "No known cost", networks: "Networks unknown", publication: "Not published", update: "Newer version" } as const;
export type Gap = keyof typeof gaps;
const gapSql: Record<Gap, string> = {
  price: "s.amount_minor is null", cost: "s.converted is null", publication: "s.published_id is null", update: "s.published_id is not null and s.published_id <> s.latest_id",
  networks: "exists (select 1 from esim.coverage_countries n where n.coverage_id = s.coverage_id and n.kind = 'Base' and not n.has_networks)",
};
export interface ProductFilter { sku: string | null; country: string | null; region: string | null; family: Family | null; gap: Gap | null; /** Less than this is left after expenses, in percent. */ marginBelow: number | null; /** The one that prices are shown in. */ currency: string; /** Whose prices are proposed. Otherwise the rules suggest them. */ draftId: string | null }
export interface ShopRow {
  productId: string; sku: string; name: string; family: Family | null; isPublished: boolean; isStopped: boolean; cost: number | null; costCurrency: string | null; amountMinor: number | null; leftPercent: number | null; isLow: boolean; proposedMinor: number | null;
}
export const browse = (db: Db, at: Date, { sku, country, region, family, gap, marginBelow, currency, draftId }: ProductFilter, offset: number, limit: number): Promise<ShopRow[]> => db.query(
  `with seen as (
     select p.id, p.sku, v.name, v.family, v.coverage_id, n.version_id as published_id, l.id as latest_id, i.amount_minor, c.amount as cost, c.currency as cost_currency, c.converted, m.left_percent, m.is_low and not m.is_accepted as is_low
       from esim.products p
       cross join lateral (select id from esim.product_versions where product_id = p.id order by number desc limit 1) l
       left join esim.products_at($1) n on n.product_id = p.id
       join esim.product_versions v on v.id = coalesce(n.version_id, l.id)
       left join esim.prices_at($1) i on i.product_id = p.id and i.currency = $2
       left join lateral esim.cost_in(p.id, $2, $1) c on true
       left join lateral esim.margin_at(p.id, $2, i.amount_minor, $1) m on i.amount_minor is not null
      where ($3::varchar is null or position(lower($3) in lower(p.sku)) > 0) and ($4::varchar is null or v.family = $4)
        and ($5::varchar is null or exists (select 1 from esim.coverage_countries where coverage_id = v.coverage_id and code = $5))
        and ($6::varchar is null or exists (select 1 from esim.coverage_countries where coverage_id = v.coverage_id and region = $6))
   ), page as (select * from seen s where ($7::numeric is null or s.left_percent < $7)${gap ? ` and ${gapSql[gap]}` : ""} order by s.sku, s.id offset $9 limit $10)
   select s.id as "productId", s.sku, s.name, s.family, s.published_id is not null as "isPublished", esim.is_stopped(s.id, $1) as "isStopped", s.cost, s.cost_currency as "costCurrency", s.amount_minor as "amountMinor", s.left_percent as "leftPercent",
          coalesce(s.is_low, false) as "isLow",
          case when $8::uuid is not null then (select amount_minor from esim.price_draft_items where draft_id = $8 and product_id = s.id and currency = $2)
               else (select esim.suggested_price(s.converted * power(10::numeric, u.digits), r) from esim.rule_at(s.id, $2, $1) r, fx.currencies u where u.code = $2) end as "proposedMinor"
     from page s order by s.sku, s.id`, [at, currency, sku, family, country, region, marginBelow, draftId, offset, limit]);

export interface ProductHead { productId: string; sku: string; publishedId: number | null; latestId: number; /** By itself or with everything. */ isStopped: boolean; isStoppedAlone: boolean; issuer: string; environment: string }
export const findProduct = (db: Db, productId: string, at: Date): Promise<ProductHead | undefined> => db.one(
  `select p.id as "productId", p.sku, (select version_id from esim.products_at($2) where product_id = p.id) as "publishedId", (select id from esim.product_versions where product_id = p.id order by number desc limit 1) as "latestId",
          esim.is_stopped(p.id, $2) as "isStopped", coalesce((select is_stopped from esim.sales_stops where product_id = p.id and created_at <= $2 order by id desc limit 1), false) as "isStoppedAlone", a.issuer, a.environment from esim.products p join esim.supplier_accounts a on a.id = p.account_id where p.id = $1`, [productId, at]);

export interface PriceLine { currency: string; cost: number | null; costCurrency: string | null; currentMinor: number | null; suggestedMinor: number | null; drafts: { id: string; name: string; amountMinor: number }[]; leftPercent: number | null; isLow: boolean }
/** Every currency that the product has or could have a price in. */
export const priceLines = (db: Db, productId: string, at: Date): Promise<PriceLine[]> => db.query(
  `select u.code as currency, c.amount as cost, c.currency as "costCurrency", i.amount_minor as "currentMinor", m.left_percent as "leftPercent", coalesce(m.is_low and not m.is_accepted, false) as "isLow",
          (select esim.suggested_price(c.converted * power(10::numeric, u.digits), r) from esim.rule_at($1, u.code, $2) r) as "suggestedMinor",
          (select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'amountMinor', x.amount_minor) order by d.created_at desc), '[]') from esim.price_draft_items x join esim.price_drafts d on d.id = x.draft_id
            where x.product_id = $1 and x.currency = u.code and not exists (select 1 from esim.price_lists where draft_id = d.id)) as drafts
     from fx.currencies u left join esim.prices_at($2) i on i.product_id = $1 and i.currency = u.code left join lateral esim.cost_in($1, u.code, $2) c on true
     left join lateral esim.margin_at($1, u.code, i.amount_minor, $2) m on i.amount_minor is not null
    where i.amount_minor is not null or exists (select 1 from esim.rule_at($1, u.code, $2)) or exists (select 1 from esim.price_draft_items x where x.product_id = $1 and x.currency = u.code and not exists (select 1 from esim.price_lists where draft_id = x.draft_id))
    order by u.code`, [productId, at]);

export interface PastPrice { currency: string; amountMinor: number; listId: number; startsAt: Date; endsAt: Date | null }
export const priceHistory = (db: Db, productId: string, limit: number): Promise<PastPrice[]> => db.query(
  `select i.currency, i.amount_minor as "amountMinor", p.list_id as "listId", p.starts_at as "startsAt", p.ends_at as "endsAt" from esim.price_list_periods p join esim.price_list_items i on i.list_id = p.list_id and i.product_id = $1
    order by p.starts_at desc, i.currency limit $2`, [productId, limit]);
export const costHistory = (db: Db, productId: string, limit: number): Promise<{ currency: string; amount: number; source: string; createdBy: string | null; observedAt: Date }[]> => db.query(
  `select currency, amount, source, created_by as "createdBy", observed_at as "observedAt" from esim.wholesale_prices where product_id = $1 order by observed_at desc, id desc limit $2`, [productId, limit]);
export const publicationHistory = (db: Db, productId: string, limit: number): Promise<{ number: number | null; startsAt: Date; reason: string; createdBy: string }[]> => db.query(
  `select v.number, n.starts_at as "startsAt", n.reason, n.created_by as "createdBy" from esim.publications n left join esim.product_versions v on v.id = n.version_id where n.product_id = $1 order by n.starts_at desc, n.id desc limit $2`, [productId, limit]);

const reasonProblem = (reason: string) => (reason.trim() && reason.length <= 500 ? null : "reason_invalid");
/** Publishes the version that staff looked at, or withdraws the product with null. */
export const publishProduct = ({ db, now }: ShopServices, subject: string, productId: string, versionId: number | null, seen: Pick<ProductHead, "publishedId" | "latestId">, reason: string): Promise<string | null> => db.transaction(async (tx) => {
  const problem = reasonProblem(reason);
  if (problem) return problem;
  // The same lock as an import that is being published.
  await tx.one("select 1 from esim.supplier_accounts where id = (select account_id from esim.products where id = $1) for no key update", [productId]);
  const at = now();
  const found = await findProduct(tx, productId, at);
  if (!found || found.publishedId !== seen.publishedId || found.latestId !== seen.latestId || found.publishedId === versionId || (versionId !== null && versionId !== found.latestId)) return "product_changed";
  await publish(tx, [{ productId, versionId }], { startsAt: at, reason: reason.trim(), createdBy: subject, at });
  return null;
});

/** One product, everything, or everything that was made for us alone. */
export type StopTarget = { productId: string } | "All" | "Custom";
export interface Stop { productId: string | null; sku: string | null; isCustom: boolean; isStopped: boolean; reason: string; createdBy: string; createdAt: Date }
export const listStops = (db: Db, limit: number): Promise<Stop[]> => db.query(
  `select s.product_id as "productId", p.sku, s.is_custom as "isCustom", s.is_stopped as "isStopped", s.reason, s.created_by as "createdBy", s.created_at as "createdAt" from esim.sales_stops s left join esim.products p on p.id = s.product_id order by s.id desc limit $1`, [limit]);
/** What was made for us stands still until somebody lets it be sold. */
const stopsAtFirst = (target: StopTarget) => target === "Custom";
export const isStopped = async (db: Db, target: "All" | "Custom"): Promise<boolean> => (await db.one<{ isStopped: boolean }>(
  `select is_stopped as "isStopped" from esim.sales_stops where product_id is null and is_custom = $1 order by id desc limit 1`, [target === "Custom"]))?.isStopped ?? stopsAtFirst(target);
export const hasCustom = async (db: Db): Promise<boolean> => (await db.one("select 1 from esim.products where is_custom limit 1")) !== undefined;
/** Counts at once. Doing it twice adds nothing. */
export const stopSales = ({ db, now }: ShopServices, subject: string, target: StopTarget, isStopped: boolean, reason: string): Promise<string | null> => db.transaction(async (tx) => {
  const problem = reasonProblem(reason);
  if (problem) return problem;
  await tx.run("lock table esim.sales_stops in share row exclusive mode");
  await tx.run(
    `insert into esim.sales_stops (product_id, is_custom, is_stopped, reason, created_by, created_at) select $1, $6, $2, $3, $4, $5
      where coalesce((select is_stopped from esim.sales_stops where product_id is not distinct from $1::uuid and is_custom = $6 order by id desc limit 1), $7) <> $2`,
    [typeof target === "string" ? null : target.productId, isStopped, reason.trim(), subject, now(), target === "Custom", stopsAtFirst(target)]);
  return null;
});
/** For selling. What was sold before is read from its own version and price, whatever this says. */
export const offersAt = (db: Db, at: Date, currency: string, productIds: string[]): Promise<{ productId: string; versionId: number; amountMinor: number; listId: number }[]> => db.query(
  `select product_id as "productId", version_id as "versionId", amount_minor as "amountMinor", list_id as "listId" from esim.offers_at($1, $2) where product_id = any($3::uuid[]) order by product_id`, [at, currency, productIds]);
/** The versions of these plans that are published and not stopped, with or without a price today. For what was offered at a price before. */
export const publishedAt = (db: Db, at: Date, productIds: string[]): Promise<{ productId: string; versionId: number }[]> => db.query(
  `select product_id as "productId", version_id as "versionId" from esim.products_at($1) where product_id = any($2::uuid[]) and not esim.is_stopped(product_id, $1)`, [at, productIds]);
