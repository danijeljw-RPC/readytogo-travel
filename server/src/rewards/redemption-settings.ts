import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { publish, type PublishResult, reasonProblem } from "./settings.ts";

/** The fewest points that can be used at once. Null while there is no such number, and then none can be used. */
export const smallestUseAt = async (db: Db, at: Date): Promise<number | null> => (await db.one<{ minimumPoints: number | null }>(
  `select minimum_points as "minimumPoints" from rewards.redemption_settings where created_at <= $1 order by created_at desc, id desc limit 1`, [at]))?.minimumPoints ?? null;

/** What is wrong with the setting. The staff pages ask the same before a preview. */
export const smallestUseProblem = (minimumPoints: number | null, reason: string): string | null =>
  reasonProblem(reason) ?? (minimumPoints === null || (Number.isSafeInteger(minimumPoints) && minimumPoints >= 1) ? null : "redemption_minimum_invalid");

/** Sets the fewest points that can be used from now on. Null means that none can be. */
export const publishSmallestUse = (
  services: Pick<Services, "db" | "now">, staffSubject: string, minimumPoints: number | null, reason: string, requestId: string,
): Promise<PublishResult> => publish(services, "redemption_settings", staffSubject, reason, requestId, () => smallestUseProblem(minimumPoints, reason),
  () => ({ minimum_points: minimumPoints }));
