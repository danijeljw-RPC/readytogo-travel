import { digitsOf } from "../lib/currencies.ts";
import type { Db } from "../lib/db.ts";
import { arePointsUsable, type PointsServices } from "../rewards/checkout-points.ts";
import { wholePoints } from "../rewards/exact.ts";
import { addEntry, balanceOf } from "../rewards/ledger.ts";
import { joinedAtOf } from "../rewards/members.ts";
import { smallestUseAt } from "../rewards/redemption-settings.ts";
import { ceilDivide, fraction, smallestCharge } from "./payable.ts";

// Points that pay for eSIMs, alone or together with money. No supplier has a part in it, so nothing but our own ledger has to agree.

export type { PointsServices } from "../rewards/checkout-points.ts";
/** What a quote fixed. Everything is in its currency's smallest unit. */
export interface PricedQuote { currency: string; totalMinor: number; /** How many AUD one of the currency is. */ audRate: string; pointsPerAud: number | null }

/** What points are worth, rounded down and never more than there is to pay. */
export function worthOfPoints({ currency, totalMinor, audRate, pointsPerAud }: PricedQuote, points: number): number {
  const { top, bottom } = fraction(audRate);
  const worth = (BigInt(points) * 10n ** BigInt(digitsOf(currency)) * bottom) / (BigInt(pointsPerAud!) * top);
  return worth >= BigInt(totalMinor) ? totalMinor : Number(worth);
}
/** The fewest points that are worth this much. */
function pointsWorth({ currency, audRate, pointsPerAud }: PricedQuote, amountMinor: number): number {
  const { top, bottom } = fraction(audRate);
  return Number(ceilDivide(BigInt(amountMinor) * BigInt(pointsPerAud!) * top, 10n ** BigInt(digitsOf(currency)) * bottom));
}

export type PointsRefusal = "points_off" | "points_not_a_member" | "points_too_few" | "points_too_many" | "points_exceed_price" | "points_leave_too_little";
export interface PointsLimits {
  /** Whole points that are available. */
  balance: number; smallest: number;
  /** The most that leave enough to charge. Null when even the fewest leave too little. */
  largestWithPayment: number | null;
  /** How many pay for everything. */
  all: number;
}
type Found = { ok: true; limits: PointsLimits } | { ok: false; code: PointsRefusal; balance: number };

export async function pointsLimits(services: PointsServices, customerId: string, quote: PricedQuote): Promise<Found> {
  const { db, now } = services;
  const balance = Math.max(wholePoints((await balanceOf(db, customerId)).available), 0);
  const minimum = await smallestUseAt(db, now());
  if (!arePointsUsable(services) || quote.pointsPerAud === null || minimum === null) return { ok: false, code: "points_off", balance };
  if (await joinedAtOf(db, customerId) === null) return { ok: false, code: "points_not_a_member", balance };
  const smallest = Math.max(minimum, pointsWorth(quote, 1));
  const mostMinor = quote.totalMinor - smallestCharge(quote.currency, quote.audRate);
  const largest = mostMinor < 1 ? 0 : pointsWorth(quote, mostMinor + 1) - 1;
  return { ok: true, limits: { balance, smallest, largestWithPayment: largest < smallest ? null : largest, all: pointsWorth(quote, quote.totalMinor) } };
}

/** Why these points cannot be used, or null. Nobody's choice is changed to one that fits. */
export function pointsProblem({ balance, smallest, largestWithPayment, all }: PointsLimits, points: number): PointsRefusal | null {
  if (points < smallest) return "points_too_few";
  if (points > balance) return "points_too_many";
  if (points > all) return "points_exceed_price";
  return points === all || points <= (largestWithPayment ?? 0) ? null : "points_leave_too_little";
}

/** Shares a whole number out by weight. What is left over goes to the largest remainders, and among equals to the first, so the same order always gives the same shares. */
export function share(amount: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((total, weight) => total + BigInt(weight), 0n);
  if (sum === 0n) return weights.map(() => 0);
  const parts = weights.map((weight, index) => ({ index, whole: (BigInt(amount) * BigInt(weight)) / sum, rest: (BigInt(amount) * BigInt(weight)) % sum }));
  let left = amount - Number(parts.reduce((total, { whole }) => total + whole, 0n));
  for (const part of [...parts].sort((one, other) => (one.rest === other.rest ? one.index - other.index : one.rest > other.rest ? -1 : 1))) {
    if (left === 0) break;
    part.whole += 1n;
    left -= 1;
  }
  return parts.map(({ whole }) => Number(whole));
}

interface HeldUnit { unitId: string; points: number }
/** Takes the points of each unit out of the balance. The caller has locked the member and checked the limits. */
export async function holdForUnits(tx: Db, customerId: string, units: readonly HeldUnit[], at: Date): Promise<void> {
  for (const { unitId, points } of units) {
    if (points > 0) await addEntry(tx, { customerId, esimUnitId: unitId, kind: "Reserved", available: -points, reserved: points, dedupeKey: `esim:${unitId}:reserved`, createdAt: at });
  }
}
/** Gives back the points of an order's units that are still held. The caller has locked the member and the order. */
export async function releaseUnits(tx: Db, customerId: string, units: readonly HeldUnit[], at: Date): Promise<void> {
  for (const { unitId, points } of units) {
    if (points > 0) await addEntry(tx, { customerId, esimUnitId: unitId, kind: "Released", available: points, reserved: -points, dedupeKey: `esim:${unitId}:released`, createdAt: at });
  }
}
/** Takes the points of units that were delivered. The caller has locked the member and the order. */
export async function redeemUnits(tx: Db, customerId: string, units: readonly HeldUnit[], at: Date): Promise<void> {
  for (const { unitId, points } of units) {
    if (points > 0) await addEntry(tx, { customerId, esimUnitId: unitId, kind: "Redeemed", available: 0, reserved: -points, dedupeKey: `esim:${unitId}:redeemed`, createdAt: at });
  }
}
/** Whether points are held for an eSIM that is not delivered or given up yet. */
export const holdsForUnits = async (db: Db, customerId: string): Promise<boolean> => await db.one(
  `select 1 from rewards.entries e where e.customer_id = $1 and e.esim_unit_id is not null and e.kind = 'Reserved'
      and not exists (select 1 from rewards.entries s where s.esim_unit_id = e.esim_unit_id and s.kind in ('Released', 'Redeemed'))`, [customerId]) !== undefined;
