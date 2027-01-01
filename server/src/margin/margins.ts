import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import type { Environment } from "../search/capabilities.ts";
import { hasFeature, type Selling } from "../search/selling.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

// What we ask Nuitée to add to its prices for us. The prices that come back already have it, so nothing is ever added to them here.

export const marginKinds = { Hotels: "Hotels", Fares: "Flights", Seats: "Seats", Bags: "Bags", Penalties: "Airline fees for changes and refunds" } as const;
export type MarginKind = keyof typeof marginKinds;
export const isMarginKind = (value: string): value is MarginKind => Object.hasOwn(marginKinds, value);
/** No range may go beyond this, as a guard against typing mistakes. */
export const mostPercent = 50;

export interface Margin {
  id: number; environment: Environment; kind: MarginKind;
  /** All three are null when it is left to what our account is set to. */
  lowest: number | null; highest: number | null; percentage: number | null;
  evidence: string; reason: string; createdBy: string; createdAt: Date;
}
const columns = `id, environment, kind, lowest::float8 as lowest, highest::float8 as highest, percentage::float8 as percentage, evidence, reason, created_by as "createdBy", created_at as "createdAt"`;
const newest = `select distinct on (environment, provider, kind) * from booking.supplier_margins where provider = '${LITEAPI}' order by environment, provider, kind, id desc`;
export const currentMargins = (db: Db): Promise<Margin[]> => db.query(`select ${columns} from (${newest}) m`);
export const pastMargins = (db: Db, limit: number): Promise<Margin[]> => db.query(`select ${columns} from booking.supplier_margins order by id desc limit $1`, [limit]);

export type Margins = Partial<Record<MarginKind, number>>;
/** What to send with a search. A kind that is missing is left to what our account is set to. */
export async function marginsFor(db: Db, selling: Selling, market: string): Promise<Margins> {
  if (!hasFeature(selling, "Margin", LITEAPI, market)) return {};
  const set = (await currentMargins(db)).filter(({ environment, percentage }) => environment === selling.environment && percentage !== null);
  return Object.fromEntries(set.map(({ kind, percentage }) => [kind, percentage!]));
}

export interface MarginInput {
  environment: Environment; kind: MarginKind;
  /** Null leaves it to the account. */
  range: { lowest: number; highest: number; percentage: number } | null;
  evidence: string; reason: string;
  /** The newest line that they saw, or 0. */
  seen: number;
}
const isPercentage = (value: number): boolean => value >= 0 && value <= mostPercent && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
export const setMargin = ({ db, now }: Pick<Services, "db" | "now">, { environment, kind, range, evidence, reason, seen }: MarginInput, requestId: string, subject: string): Promise<string | null> => db.transaction(async (tx) => {
  if (range && ![range.lowest, range.highest, range.percentage].every(isPercentage)) return "percentage_invalid";
  if (range && !(range.lowest <= range.percentage && range.percentage <= range.highest)) return "margin_out_of_range";
  if (!evidence.trim() || evidence.length > 500) return "evidence_invalid";
  if (!reason.trim() || reason.length > 500) return "reason_invalid";
  await tx.run("lock table booking.supplier_margins in share row exclusive mode");
  if (await tx.one("select 1 from booking.supplier_margins where request_id = $1", [requestId])) return null;
  const last = await tx.one<{ id: number }>("select id from booking.supplier_margins where environment = $1 and provider = $2 and kind = $3 order by id desc limit 1", [environment, LITEAPI, kind]);
  if ((last?.id ?? 0) !== seen) return "margin_changed";
  await tx.run(
    `insert into booking.supplier_margins (request_id, environment, provider, kind, lowest, highest, percentage, evidence, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [requestId, environment, LITEAPI, kind, range?.lowest ?? null, range?.highest ?? null, range?.percentage ?? null, evidence.trim(), reason.trim(), subject, now()]);
  return null;
});
