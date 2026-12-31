import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { hasCents } from "../lib/money.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

export type Product = "Hotel" | "Flight";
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

const ruleProblem = ({ product, provider, percentage, maximumPoints, startsAt }: RuleInput, now: Date): string | null => {
  if (product !== "Hotel" && product !== "Flight") return "rewards_product_unknown";
  if (provider !== null && provider !== LITEAPI && provider !== DUFFEL) return "rewards_provider_unknown";
  if (percentage !== null && !(hasCents(percentage) && percentage >= 0 && percentage <= 100)) return "rewards_percentage_invalid";
  if (maximumPoints !== null && (percentage === null || !Number.isSafeInteger(maximumPoints) || maximumPoints < 1)) return "rewards_maximum_invalid";
  if (startsAt === null) return null;
  return Number.isNaN(startsAt.getTime()) ? "rewards_start_invalid" : startsAt < now ? "rewards_start_in_past" : null;
};

const isSame = (left: unknown, right: unknown): boolean =>
  left instanceof Date && right instanceof Date ? left.getTime() === right.getTime() : left === right;

/** Adds one row per request ID, once `problem` finds nothing wrong. `values` are the row's own columns. */
const publish = async (
  { db, now }: RewardServices, table: "programme_changes" | "point_values" | "terms" | "earning_rules", staffSubject: string, reason: string, requestId: string,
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
    // Always after the newest row: this Worker's clock may be behind the one that added it.
    const { newest } = (await tx.one<{ newest: Date | null }>(`select max(created_at) as newest from rewards.${table}`))!;
    const at = new Date(Math.max(now().getTime(), newest ? newest.getTime() + 1 : 0));
    const code = textProblem("reason", reason, 500) ?? await problem(tx, at);
    if (code) return { ok: false, code };
    const row = { request_id: requestId, ...written(at), ...(table === "terms" ? { version: await nextVersion(tx) } : {}) };
    const columns = Object.keys(row);
    const { id } = (await tx.one<{ id: number }>(
      `insert into rewards.${table} (${columns.join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning id`, Object.values(row)))!;
    return { ok: true, id };
  });
};

const nextVersion = async (db: Db): Promise<number> =>
  (await db.one<{ next: number }>("select coalesce(max(version), 0) + 1 as next from rewards.terms"))!.next;

export const publishRule = (services: RewardServices, staffSubject: string, input: RuleInput, requestId: string): Promise<PublishResult> =>
  publish(services, "earning_rules", staffSubject, input.reason, requestId, (_, at) => ruleProblem(input, at), (at) => ({
    product: input.product, provider: input.provider, percentage: input.percentage, maximum_points: input.maximumPoints, starts_at: input.startsAt ?? at,
  }));

export const publishValue = (services: RewardServices, staffSubject: string, { pointsPerAud, reason }: ValueInput, requestId: string): Promise<PublishResult> =>
  publish(services, "point_values", staffSubject, reason, requestId,
    () => (Number.isInteger(pointsPerAud) && pointsPerAud >= 1 && pointsPerAud <= 10_000 ? null : "rewards_value_invalid"),
    () => ({ points_per_aud: pointsPerAud }));

/** Publishes the terms as the next version. */
export const publishTerms = (services: RewardServices, staffSubject: string, { body, reason }: TermsInput, requestId: string): Promise<PublishResult> =>
  publish(services, "terms", staffSubject, reason, requestId, () => textProblem("terms", body, 10_000), () => ({ body: body.trim() }));

/** A rule counts from the day it is published, even if it starts later, until another takes its place. The newest rule may be ahead of our clock. */
const isReady = async (db: Db, now: Date): Promise<boolean> => (await db.one<{ isReady: boolean }>(
  `select exists (select 1 from rewards.point_values) and exists (select 1 from rewards.terms) and exists (
     select 1 from rewards.earning_rules r where r.percentage > 0 and not exists (
       select 1 from rewards.earning_rules n
        where n.product = r.product and n.provider is not distinct from r.provider
          and (n.starts_at, n.id) > (r.starts_at, r.id) and n.starts_at <= greatest(r.starts_at, $1::timestamptz, (select max(created_at) from rewards.earning_rules)))) as "isReady"`, [now]))!.isReady;

/** Starts or pauses the programme. */
export const setRunning = (services: RewardServices, staffSubject: string, { isRunning, reason }: RunningInput, requestId: string): Promise<PublishResult> =>
  publish(services, "programme_changes", staffSubject, reason, requestId,
    async (tx, at) => (!isRunning || await isReady(tx, at) ? null : "rewards_not_ready"), () => ({ is_running: isRunning }));
