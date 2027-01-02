import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { hasCents } from "../lib/money.ts";
import { paidSellersOf } from "../search/capabilities.ts";

export const products = ["Hotel", "Flight", "Esim"] as const;
export type Product = (typeof products)[number];
export interface Rule { id: number; percentage: number; maximumPoints: number | null }
export interface PointValue { id: number; pointsPerAud: number }
export interface Terms { version: number; body: string }

export interface RuleInput {
  product: Product;
  /** Null for any provider. */
  provider: string | null;
  /** 0 earns nothing. Null withdraws the rule, so the next one applies. */
  percentage: number | null;
  /** The most one booking can earn. */
  maximumPoints: number | null;
  /** Null to start at once. */
  startsAt: Date | null;
  reason: string;
}
export interface ValueInput { pointsPerAud: number; reason: string }
export interface TermsInput { body: string; reason: string }
export interface RunningInput { isRunning: boolean; reason: string }
export type PublishResult = { ok: true; id: number } | { ok: false; code: string };
type RewardServices = Pick<Services, "db" | "now">;

/** The provider's rule at that moment, or else the product's. One of 0% is an answer too: it earns nothing. */
export const ruleAt = async (db: Db, product: Product, provider: string, at: Date): Promise<Rule | null> => (await db.one<Rule>(
  `select id, percentage, maximum_points as "maximumPoints"
     from (select distinct on (provider) * from rewards.earning_rules
            where product = $1 and (provider = $2 or provider is null) and starts_at <= $3
            order by provider, starts_at desc, id desc) newest
    where percentage is not null order by provider nulls last limit 1`, [product, provider, at])) ?? null;

export const pointValueAt = async (db: Db, at: Date): Promise<PointValue | null> => (await db.one<PointValue>(
  `select id, points_per_aud as "pointsPerAud" from rewards.point_values where created_at <= $1 order by created_at desc, id desc limit 1`, [at])) ?? null;
/** How many points make A$1. */
export const valueAt = async (db: Db, at: Date): Promise<number | null> => (await pointValueAt(db, at))?.pointsPerAud ?? null;

export const isRunningAt = async (db: Db, at: Date): Promise<boolean> => (await db.one<{ isRunning: boolean }>(
  `select is_running as "isRunning" from rewards.programme_changes where created_at <= $1 order by created_at desc, id desc limit 1`, [at]))?.isRunning ?? false;

export const currentTerms = async (db: Db): Promise<Terms | null> =>
  (await db.one<Terms>("select version, body from rewards.terms order by created_at desc, id desc limit 1")) ?? null;

/** Postgres cannot keep a NUL, nor half of a surrogate pair. */
const canBeKept = (value: string): boolean => !value.includes("\0") && value.isWellFormed();
export const textProblem = (name: "reason" | "terms", value: string, longest: number): string | null =>
  !canBeKept(value) ? `rewards_${name}_invalid` : value.trim() === "" ? `rewards_${name}_required` : value.trim().length > longest ? `rewards_${name}_too_long` : null;

// What is wrong with a change that takes effect at that moment. The staff pages ask the same before a preview.
export const reasonProblem = (reason: string) => textProblem("reason", reason, 500);
export const sellerProblem = (product: Product, provider: string | null): string | null =>
  !products.includes(product) ? "rewards_product_unknown" : provider !== null && !paidSellersOf(product).includes(provider) ? "rewards_provider_unknown" : null;
export const startProblem = (startsAt: Date | null, now: Date): string | null =>
  startsAt === null ? null : Number.isNaN(startsAt.getTime()) ? "rewards_start_invalid" : startsAt < now ? "rewards_start_in_past" : null;
export const ruleProblem = ({ product, provider, percentage, maximumPoints, startsAt, reason }: RuleInput, now: Date): string | null => {
  const problem = reasonProblem(reason) ?? sellerProblem(product, provider);
  if (problem) return problem;
  if (percentage !== null && !(hasCents(percentage) && percentage >= 0 && percentage <= 100)) return "rewards_percentage_invalid";
  if (maximumPoints !== null && (percentage === null || !Number.isSafeInteger(maximumPoints) || maximumPoints < 1)) return "rewards_maximum_invalid";
  return startProblem(startsAt, now);
};

export const valueProblem = ({ pointsPerAud, reason }: ValueInput): string | null =>
  reasonProblem(reason) ?? (Number.isInteger(pointsPerAud) && pointsPerAud >= 1 && pointsPerAud <= 10_000 ? null : "rewards_value_invalid");
export const termsProblem = ({ body, reason }: TermsInput): string | null => reasonProblem(reason) ?? textProblem("terms", body, 10_000);
export const runningProblem = async (db: Db, { isRunning, reason }: RunningInput, now: Date): Promise<string | null> =>
  reasonProblem(reason) ?? (isRunning && (await missingAt(db, now)).length > 0 ? "rewards_not_ready" : null);

export type SettingsTable = "programme_changes" | "point_values" | "terms" | "earning_rules" | "earning_settings" | "payout_channels" | "redemption_settings";
/** When a change made now takes effect: always after the newest row, because this Worker's clock may be behind the one that added it. */
export const nextTime = async (db: Db, table: SettingsTable, now: Date): Promise<Date> => {
  const { newest } = (await db.one<{ newest: Date | null }>(`select max(created_at) as newest from rewards.${table}`))!;
  return new Date(Math.max(now.getTime(), newest ? newest.getTime() + 1 : 0));
};

const isSame = (left: unknown, right: unknown): boolean =>
  left instanceof Date && right instanceof Date ? left.getTime() === right.getTime() : left === right;

/** Adds one row per request ID, once `problem` finds nothing wrong. `values` are the row's own columns. */
export const publish = async (
  { db, now }: RewardServices, table: SettingsTable, staffSubject: string, reason: string, requestId: string,
  problem: (tx: Db, at: Date) => string | null | Promise<string | null>, values: (at: Date) => Record<string, unknown>,
): Promise<PublishResult> => {
  if (!isUuid(requestId)) return { ok: false, code: "rewards_request_invalid" };
  const written = (at: Date) => ({ ...values(at), reason: reason.trim(), created_by: staffSubject, created_at: at });
  return db.transaction(async (tx) => {
    // One at a time, so that IDs, versions and times are in the same order.
    await tx.run(`lock table rewards.${table} in share row exclusive mode`);
    const earlier = await tx.one<Record<string, unknown> & { id: number; created_at: Date }>(`select * from rewards.${table} where request_id = $1`, [requestId]);
    if (earlier) {
      const isRepeat = Object.entries(written(earlier.created_at)).every(([column, value]) => isSame(value, earlier[column]));
      return isRepeat ? { ok: true, id: earlier.id } : { ok: false, code: "rewards_request_reused" };
    }
    const at = await nextTime(tx, table, now());
    const code = await problem(tx, at);
    if (code) return { ok: false, code };
    const row = { request_id: requestId, ...written(at), ...(table === "terms" ? { version: await nextVersion(tx) } : {}) };
    const columns = Object.keys(row);
    const { id } = (await tx.one<{ id: number }>(
      `insert into rewards.${table} (${columns.join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning id`, Object.values(row)))!;
    return { ok: true, id };
  });
};

/** Whether a request ID already added a row, whatever its values. */
export const isPublished = async (db: Db, table: SettingsTable, requestId: string): Promise<boolean> =>
  await db.one(`select 1 from rewards.${table} where request_id = $1`, [requestId]) !== undefined;

const nextVersion = async (db: Db): Promise<number> =>
  (await db.one<{ next: number }>("select coalesce(max(version), 0) + 1 as next from rewards.terms"))!.next;

export const publishRule = (services: RewardServices, staffSubject: string, input: RuleInput, requestId: string): Promise<PublishResult> =>
  publish(services, "earning_rules", staffSubject, input.reason, requestId, (_, at) => ruleProblem(input, at), (at) => ({
    product: input.product, provider: input.provider, percentage: input.percentage, maximum_points: input.maximumPoints, starts_at: input.startsAt ?? at,
  }));

export const publishValue = (services: RewardServices, staffSubject: string, input: ValueInput, requestId: string): Promise<PublishResult> =>
  publish(services, "point_values", staffSubject, input.reason, requestId, () => valueProblem(input), () => ({ points_per_aud: input.pointsPerAud }));

/** Publishes the terms as the next version. */
export const publishTerms = (services: RewardServices, staffSubject: string, input: TermsInput, requestId: string): Promise<PublishResult> =>
  publish(services, "terms", staffSubject, input.reason, requestId, () => termsProblem(input), () => ({ body: input.body.trim() }));

export type Part = "value" | "terms" | "rule";
/**
 * What the programme cannot run without. A rule counts from the day it is published, even if it starts later, until another takes its place.
 * The newest rule may be ahead of our clock. One for what its provider does not sell, or collects no payment for, pays nobody.
 */
export const missingAt = async (db: Db, now: Date): Promise<Part[]> => {
  const has = (await db.one<Record<Part, boolean>>(
    `select exists (select 1 from rewards.point_values) as value, exists (select 1 from rewards.terms) as terms, exists (
       select 1 from rewards.earning_rules r where r.percentage > 0 and (r.provider is null or r.provider = any(case r.product when 'Hotel' then $2::text[] when 'Flight' then $3::text[] else $4::text[] end)) and not exists (
         select 1 from rewards.earning_rules n
          where n.product = r.product and n.provider is not distinct from r.provider
            and (n.starts_at, n.id) > (r.starts_at, r.id) and n.starts_at <= greatest(r.starts_at, $1::timestamptz, (select max(created_at) from rewards.earning_rules)))) as rule`, [now, paidSellersOf("Hotel"), paidSellersOf("Flight"), paidSellersOf("Esim")]))!;
  return (["value", "terms", "rule"] as const).filter((part) => !has[part]);
};

/** Starts or pauses the programme. */
export const setRunning = (services: RewardServices, staffSubject: string, input: RunningInput, requestId: string): Promise<PublishResult> =>
  publish(services, "programme_changes", staffSubject, input.reason, requestId, (tx, at) => runningProblem(tx, input, at), () => ({ is_running: input.isRunning }));
