import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { fromCents, toCents } from "../lib/money.ts";
import type { Breakdown } from "../search/price.ts";
import { type Product, publish, type PublishResult, reasonProblem, sellerProblem, startProblem } from "./settings.ts";

// Which part of a price earns points, and how they are rounded. How many it earns is up to the rules.

export const bases = ["Gross", "WithoutTaxes", "WithoutTaxesAndFees"] as const;
export const roundings = ["Down", "Nearest", "Fractions"] as const;
export const withoutBreakdowns = ["Gross", "Nothing"] as const;
export const paidWithPointsChoices = ["LeaveOut", "Count"] as const;
export type Basis = (typeof bases)[number];
export type Rounding = (typeof roundings)[number];
export interface EarningChoices {
  basis: Basis;
  rounding: Rounding;
  /** What counts when the supplier gave no breakdown. */
  withoutBreakdown: (typeof withoutBreakdowns)[number];
  /** Whether the part of a price that points pay for earns points too. */
  paidWithPoints: (typeof paidWithPointsChoices)[number];
}
/** What applies until staff publish something else. */
export const proposed: EarningChoices = { basis: "WithoutTaxesAndFees", rounding: "Fractions", withoutBreakdown: "Gross", paidWithPoints: "LeaveOut" };

/** The ID is null for the proposed settings. */
export type EarningSettings = EarningChoices & { id: number | null };
const choiceColumns = `basis, rounding, without_breakdown as "withoutBreakdown", paid_with_points as "paidWithPoints"`;
/** The settings at that moment: the provider's for this product, or else the product's, or else those for all, or else the proposed ones. */
export const earningSettingsAt = async (db: Db, product: Product, provider: string, at: Date): Promise<EarningSettings> => (await db.one<EarningSettings>(
  `select id, ${choiceColumns}
     from (select distinct on (product, provider) * from rewards.earning_settings
            where (product = $1 or product is null) and (provider = $2 or provider is null) and starts_at <= $3
            order by product, provider, starts_at desc, id desc) newest
    where basis is not null order by provider nulls last, product nulls last limit 1`, [product, provider, at])) ?? { id: null, ...proposed };

export type ListedSettings = { product: Product | null; provider: string | null; choices: EarningChoices | null; startsAt: Date };
/** The settings that apply now, and every one still to start. */
export const listEarningSettings = async (db: Db, now: Date): Promise<ListedSettings[]> => (await db.query<Omit<ListedSettings, "choices"> & EarningChoices>(
  `select product, provider, starts_at as "startsAt", ${choiceColumns} from (
     select * from (select distinct on (product, provider) * from rewards.earning_settings where starts_at <= $1 order by product, provider, starts_at desc, id desc) newest
      where basis is not null
     union all
     select * from (select distinct on (product, provider, starts_at) * from rewards.earning_settings where starts_at > $1 order by product, provider, starts_at, id desc) scheduled
   ) s order by product desc nulls first, provider nulls first, starts_at`, [now])).map(({ product, provider, startsAt, ...choices }) =>
  ({ product, provider, startsAt, choices: choices.basis === null ? null : choices }));

export interface EarningSettingsInput {
  /** Null for all products. */
  product: Product | null;
  /** Null for any provider. */
  provider: string | null;
  /** Null withdraws the settings, so the next ones apply. */
  choices: EarningChoices | null;
  /** Null to start at once. */
  startsAt: Date | null;
  reason: string;
}
export const earningSettingsProblem = ({ product, provider, choices, startsAt, reason }: EarningSettingsInput, now: Date): string | null => {
  const problem = reasonProblem(reason) ?? (product === null ? (provider === null ? null : "rewards_provider_needs_product") : sellerProblem(product, provider));
  if (problem) return problem;
  if (choices) {
    if (!bases.includes(choices.basis)) return "rewards_basis_unknown";
    if (!roundings.includes(choices.rounding)) return "rewards_rounding_unknown";
    if (!withoutBreakdowns.includes(choices.withoutBreakdown)) return "rewards_without_breakdown_unknown";
    if (!paidWithPointsChoices.includes(choices.paidWithPoints)) return "rewards_paid_with_points_unknown";
  }
  return startProblem(startsAt, now);
};

export const publishEarningSettings = (services: Pick<Services, "db" | "now">, staffSubject: string, input: EarningSettingsInput, requestId: string): Promise<PublishResult> =>
  publish(services, "earning_settings", staffSubject, input.reason, requestId, (_, at) => earningSettingsProblem(input, at), (at) => ({
    product: input.product, provider: input.provider, basis: input.choices?.basis ?? null, rounding: input.choices?.rounding ?? null,
    without_breakdown: input.choices?.withoutBreakdown ?? null, paid_with_points: input.choices?.paidWithPoints ?? null, starts_at: input.startsAt ?? at,
  }));

/** The part of a price that earns points, less the whole coupon, and less what points paid for unless that counts. Null when it earns none because the supplier gave no breakdown. */
export const countedOf = (
  { basis, withoutBreakdown, paidWithPoints }: EarningChoices, price: number, breakdown: Breakdown | null, coupon: number, pointsValue = 0,
): number | null => {
  if (basis !== "Gross" && !breakdown && withoutBreakdown === "Nothing") return null;
  const leftOut = basis === "Gross" || !breakdown ? 0 : toCents(breakdown.taxes) + (basis === "WithoutTaxes" ? 0 : toCents(breakdown.fees));
  return fromCents(Math.max(toCents(price) - leftOut - toCents(coupon) - (paidWithPoints === "Count" ? 0 : toCents(pointsValue)), 0));
};
