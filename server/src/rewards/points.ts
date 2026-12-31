import { toCents } from "../lib/money.ts";

/** The whole points a paid AUD amount earns, half up. The maximum is the most one booking can earn. */
export const pointsFor = (paid: number, percentage: number, pointsPerAud: number, maximum: number | null): number => {
  // Cents times hundredths of a percent, so a million to the point. Large bookings pass what a number holds exactly.
  const share = BigInt(toCents(paid)) * BigInt(toCents(percentage)) * BigInt(pointsPerAud);
  const points = Number((share + 500_000n) / 1_000_000n);
  return maximum === null ? points : Math.min(points, maximum);
};
