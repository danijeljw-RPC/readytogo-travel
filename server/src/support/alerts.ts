import type { Services } from "../lib/api.ts";
import type { SendResult } from "../lib/queue.ts";
import { type Category, isUrgent } from "./tickets.ts";

/** What is new for staff. Only kinds and counts: the details stay on the staff site. */
export interface StaffAlert {
  requests: { category: Category; isUrgent: boolean; count: number }[];
  problems: { reason: string; count: number }[];
  /** Payouts that customers asked for and that have not ended. */
  payouts: number;
}
export type SendStaffAlert = (alert: StaffAlert) => Promise<SendResult>;

const countOf = <T>(items: T[]): [T, number][] => [...Map.groupBy(items, (item) => item)].map(([item, same]) => [item, same.length]);

/** Tells the support mailbox what has arrived since the last run, in one email however much there is. */
export async function alertStaff({ db, now, sendAlert }: Pick<Services, "db" | "now" | "sendAlert">): Promise<void> {
  if (!sendAlert) return;
  await db.transaction(async (tx) => {
    const markIn = <T>(table: string, column: string) => tx.query<T>(
      `update ${table} set alerted_at = $1 where alerted_at is null returning ${column}`, [now()]);
    const tickets = await markIn<{ category: Category }>("support.support_tickets", "category");
    const cases = [
      ...await markIn<{ reason: string }>("booking.booking_recovery_cases", "reason"),
      ...await markIn<{ reason: string }>("booking.operational_cases", "reason"),
    ];
    // One that somebody is changing now is left for the next run.
    const payouts = await tx.run(
      `update rewards.payouts set alerted_at = $1 where id = any(array(
         select id from rewards.payouts where alerted_at is null and ended_at is null for no key update skip locked))`, [now()]);
    if (tickets.length + cases.length + payouts === 0) return;
    const result = await sendAlert({
      requests: countOf(tickets.map(({ category }) => category)).map(([category, count]) => ({ category, isUrgent: isUrgent(category), count }))
        .sort((a, b) => Number(b.isUrgent) - Number(a.isUrgent)),
      problems: countOf(cases.map(({ reason }) => reason)).map(([reason, count]) => ({ reason, count })),
      payouts,
    });
    // Undoes the marks, so the next run tries again.
    if (!result.sent) throw new Error(`Staff alert not sent: ${result.errorCode}`);
  });
}
