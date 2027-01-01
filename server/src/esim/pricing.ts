import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import type { Family } from "./items.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";

// Suggested prices and what prices earn. The sums are in the functions of migration 0048, so that a page, a draft and a publication can never differ.
// Nothing here changes a price: a suggestion is a draft, and a low margin is only shown.

type PricingServices = Pick<Services, "db" | "now">;

export interface RuleInput {
  currency: string; family: Family | null; markupPercent: number; minimumMarginPercent: number; minimumMinor: number; roundTo: number; roundEnding: number;
  feePercent: number; feeMinor: number; rewardPercent: number; isWithdrawn: boolean; reason: string;
}
export interface Rule extends RuleInput { id: number; createdBy: string; createdAt: Date }

const isPercent = (value: number, most: number) => value >= 0 && value <= most && Number(value.toFixed(2)) === value;
const isWhole = (value: number, least: number, most: number) => Number.isSafeInteger(value) && value >= least && value <= most;
export function ruleProblem(rule: RuleInput): string | null {
  if (!isCurrency(rule.currency)) return "currency_invalid";
  if (!isPercent(rule.markupPercent, 10_000)) return "markup_invalid";
  if (!isPercent(rule.minimumMarginPercent, 99) || !isPercent(rule.feePercent, 50) || !isPercent(rule.rewardPercent, 50)) return "percent_invalid";
  if (rule.minimumMarginPercent + rule.feePercent + rule.rewardPercent >= 100) return "percent_impossible";
  if (!isWhole(rule.minimumMinor, 1, Number.MAX_SAFE_INTEGER) || !isWhole(rule.feeMinor, 0, 1_000_000_000)) return "amount_invalid";
  if (!isWhole(rule.roundTo, 1, 1_000_000) || !isWhole(rule.roundEnding, 0, rule.roundTo - 1)) return "rounding_invalid";
  return rule.reason.trim() && rule.reason.length <= 500 ? null : "reason_invalid";
}
/** A rule is never changed. The newest for a currency and family counts. */
export async function saveRule({ db, now }: PricingServices, subject: string, rule: RuleInput, requestId: string): Promise<string | null> {
  const problem = ruleProblem(rule);
  if (problem) return problem;
  await db.run(
    `insert into esim.pricing_rules (request_id, currency, family, markup_percent, minimum_margin_percent, minimum_minor, round_to, round_ending, fee_percent, fee_minor, reward_percent, is_withdrawn, reason, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (request_id) do nothing`,
    [requestId, rule.currency, rule.family, rule.markupPercent, rule.minimumMarginPercent, rule.minimumMinor, rule.roundTo, rule.roundEnding, rule.feePercent, rule.feeMinor, rule.rewardPercent, rule.isWithdrawn, rule.reason.trim(), subject, now()]);
  return null;
}
export const listRules = (db: Db): Promise<Rule[]> => db.query(
  `select * from (select distinct on (currency, family) id, currency, family, markup_percent as "markupPercent", minimum_margin_percent as "minimumMarginPercent", minimum_minor as "minimumMinor", round_to as "roundTo", round_ending as "roundEnding",
          fee_percent as "feePercent", fee_minor as "feeMinor", reward_percent as "rewardPercent", is_withdrawn as "isWithdrawn", reason, created_by as "createdBy", created_at as "createdAt"
     from esim.pricing_rules order by currency, family, id desc) r where not "isWithdrawn" order by currency, family nulls first`);

export interface Suggested { draftId: string; prices: number; /** Published products without a rule, or without a cost that can be worked out. */ leftOut: number }
/** Makes a draft with a price for each published product. Somebody still has to look at it and publish it. */
export const suggestPrices = ({ db, now }: PricingServices, subject: string, draftId: string, currency: string, family: Family | null): Promise<Suggested | string> => db.transaction(async (tx) => {
  if (!isCurrency(currency)) return "currency_invalid";
  const at = now();
  const isNew = await tx.run("insert into esim.price_drafts (id, name, created_by, created_at) values ($1, $2, $3, $4) on conflict (id) do nothing", [draftId, `Suggested, ${currency}${family ? `, ${family}` : ""}`, subject, at]);
  const found = `from esim.products_at($1) p join esim.product_versions v on v.id = p.version_id
      left join lateral esim.cost_in(p.product_id, $2, $1) c on true left join lateral esim.rule_at(p.product_id, $2, $1) r on true where ($3::varchar is null or v.family = $3)`;
  const { total, priced, stale } = (await tx.one<{ total: number; priced: number; stale: number }>(
    `select count(*) as total, count(*) filter (where r.id is not null and c.converted is not null) as priced, count(*) filter (where r.id is not null and fx.is_stale(c.as_of, $1)) as stale ${found}`, [at, currency, family]))!;
  const problem = priced === 0 ? "nothing_to_suggest" : stale > 0 ? "rates_stale" : null;
  if (problem) {
    if (isNew) await tx.run("delete from esim.price_drafts where id = $1", [draftId]);
    return problem;
  }
  if (isNew) await tx.run(
    `insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor)
     select $4, p.product_id, $2, esim.suggested_price(c.converted * $5::numeric, r) ${found} and r.id is not null and c.converted is not null`, [at, currency, family, draftId, 10 ** digitsOf(currency)]);
  return { draftId, prices: priced, leftOut: total - priced };
});

/** Of the prices that counted at a moment, with what was known then. */
export const marginGroups = { low: "is_low and not is_accepted", accepted: "is_low and is_accepted", unknown: "converted is null", all: "true" } as const;
export type MarginGroup = keyof typeof marginGroups;
export interface Margin {
  productId: string; sku: string; currency: string; amountMinor: number; cost: number | null; costCurrency: string | null; /** In the currency of the price. */ converted: number | null; rateAsOf: string | null; isStale: boolean;
  marginPercent: number | null; leftPercent: number | null; minimumPercent: number | null; isLow: boolean; isAccepted: boolean; /** For reports. Null without an exchange rate. */ priceAud: number | null;
}
const marginsSql = `with priced as materialized (
    select i.product_id, i.currency, i.amount_minor, m.*, a.rate as aud, u.digits from esim.prices_at($1) i join fx.currencies u on u.code = i.currency
      left join lateral esim.margin_at(i.product_id, i.currency, i.amount_minor, $1) m on true left join lateral fx.rate(i.currency, 'AUD', $1) a on true
     where ($2::varchar is null or i.currency = $2))`;
export const marginsAt = (db: Db, at: Date, currency: string | null, group: MarginGroup, offset: number, limit: number): Promise<Margin[]> => db.query(
  `${marginsSql} select m.product_id as "productId", p.sku, m.currency, m.amount_minor as "amountMinor", m.cost, m.cost_currency as "costCurrency", m.converted, m.as_of as "rateAsOf", coalesce(m.is_stale, false) as "isStale",
       m.margin_percent as "marginPercent", m.left_percent as "leftPercent", m.minimum_percent as "minimumPercent", coalesce(m.is_low, false) as "isLow", coalesce(m.is_accepted, false) as "isAccepted",
       round(m.amount_minor * power(10::numeric, -m.digits) * m.aud, 2) as "priceAud"
     from priced m join esim.products p on p.id = m.product_id where ${marginGroups[group]} order by m.left_percent nulls last, p.sku, m.currency offset $3 limit $4`, [at, currency, offset, limit]);
export const countMargins = async (db: Db, at: Date, currency: string | null): Promise<Record<MarginGroup, number> & { stale: number }> => (await db.one<Record<MarginGroup, number> & { stale: number }>(
  `${marginsSql} select ${Object.entries(marginGroups).map(([name, condition]) => `count(*) filter (where ${condition}) as "${name}"`).join(", ")}, count(*) filter (where is_stale) as stale from priced`, [at, currency]))!;

export interface Acceptance { productId: string; currency: string; amountMinor: number; /** What staff saw. */ leftPercent: number; reason: string }
/** Accepts what a price earns now. Once it is another price, or earns even less, it is shown again. */
export const acceptMargin = ({ db, now }: PricingServices, subject: string, { productId, currency, amountMinor, leftPercent, reason }: Acceptance): Promise<string | null> => db.transaction(async (tx) => {
  if (!reason.trim() || reason.length > 500) return "reason_invalid";
  const at = now();
  const saved = await tx.run(
    `insert into esim.margin_overrides (product_id, currency, amount_minor, margin_percent, is_withdrawn, reason, created_by, created_at)
     select i.product_id, i.currency, i.amount_minor, m.left_percent, false, $5, $6, $7 from esim.prices_at($7) i cross join lateral esim.margin_at(i.product_id, i.currency, i.amount_minor, $7) m
      where i.product_id = $1 and i.currency = $2 and i.amount_minor = $3 and m.left_percent = $4 and m.is_low`, [productId, currency, amountMinor, leftPercent, reason.trim(), subject, at]);
  return saved === 1 ? null : "margin_changed";
});
export async function withdrawAcceptance({ db, now }: PricingServices, subject: string, productId: string, currency: string, reason: string): Promise<string | null> {
  if (!reason.trim() || reason.length > 500) return "reason_invalid";
  const saved = await db.run(
    `insert into esim.margin_overrides (product_id, currency, amount_minor, margin_percent, is_withdrawn, reason, created_by, created_at)
     select product_id, currency, amount_minor, margin_percent, true, $3, $4, $5 from (select * from esim.margin_overrides where product_id = $1 and currency = $2 order by id desc limit 1) o where not is_withdrawn`, [productId, currency, reason.trim(), subject, now()]);
  return saved === 1 ? null : "margin_changed";
}
