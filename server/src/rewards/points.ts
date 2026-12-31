import { fromCents, toCents } from "../lib/money.ts";
import type { Rounding } from "./earning-settings.ts";
import { exactPoints, wholePoints } from "./exact.ts";

/** The points an AUD amount earns, rounded once: down or half up to a whole point, or half up to a thousandth. The maximum is the most one booking can earn. */
export const pointsFor = (counted: number, percentage: number, pointsPerAud: number, maximum: number | null, rounding: Rounding): number => {
  // Cents times hundredths of a percent, so a million to the point. Large bookings pass what a number holds exactly.
  const share = BigInt(toCents(counted)) * BigInt(toCents(percentage)) * BigInt(pointsPerAud);
  const earned = rounding === "Fractions" ? Number((share + 500n) / 1_000n) / 1000 : Number((share + (rounding === "Nearest" ? 500_000n : 0n)) / 1_000_000n);
  const points = maximum === null ? earned : Math.min(earned, maximum);
  if ((maximum !== null && !Number.isInteger(maximum)) || points < 0) throw new RangeError("not an exact number of points");
  return exactPoints(points);
};

/** What the whole ones of these points are worth in AUD, in whole cents, rounded down. */
export const audFor = (points: number, pointsPerAud: number): number => fromCents(Number(BigInt(wholePoints(points)) * 100n / BigInt(pointsPerAud)));

/** What is paid out for whole points, in AUD: their worth in whole cents, less the fee. May be nothing or less. */
export const payoutFor = (points: number, pointsPerAud: number, fee: number): number => fromCents(Number(BigInt(points) * 100n / BigInt(pointsPerAud)) - toCents(fee));
