import { fromCents, toCents } from "../lib/money.ts";
import { exactPoints, wholePoints } from "./exact.ts";

/** The whole points a paid AUD amount earns, half up. The maximum is the most one booking can earn. */
export const pointsFor = (paid: number, percentage: number, pointsPerAud: number, maximum: number | null): number => {
  // Cents times hundredths of a percent, so a million to the point. Large bookings pass what a number holds exactly.
  const share = BigInt(toCents(paid)) * BigInt(toCents(percentage)) * BigInt(pointsPerAud);
  const earned = Number((share + 500_000n) / 1_000_000n);
  const points = maximum === null ? earned : Math.min(earned, maximum);
  if (!Number.isInteger(points) || points < 0) throw new RangeError("not an exact number of points");
  return exactPoints(points);
};

/** What the whole ones of these points are worth in AUD, in whole cents, rounded down. */
export const audFor = (points: number, pointsPerAud: number): number => fromCents(Number(BigInt(wholePoints(points)) * 100n / BigInt(pointsPerAud)));

/** What is paid out for whole points, in AUD: their worth in whole cents, less the fee. May be nothing or less. */
export const payoutFor = (points: number, pointsPerAud: number, fee: number): number => fromCents(Number(BigInt(points) * 100n / BigInt(pointsPerAud)) - toCents(fee));
