import type { Services } from "../lib/api.ts";
import type { SendResult } from "../lib/queue.ts";
import { type Category, isUrgent } from "./tickets.ts";

/** What is new for staff. Only kinds and counts: the details stay on the staff site. */
export interface StaffAlert {
  requests: { category: Category; isUrgent: boolean; count: number }[];
  problems: { reason: string; count: number }[];
  /** Payouts that customers asked for and that have not ended. */
  payouts: number;
  /** Open payouts that nobody has gone on with for days. */
  waitingPayouts: number;
  /** Our balance at the eSIM supplier has become too low. */
  isEsimBalanceLow: boolean;
}
export type SendStaffAlert = (alert: StaffAlert) => Promise<SendResult>;

/** How long nobody takes a step with a payout before staff are reminded, and again after that. */
const remindAfterMs = 3 * 24 * 60 * 60_000;

/** The marked rows stay locked until the email is sent, so it may not take for ever. */
const sendWithinMs = 10_000;
const inTime = async (sending: Promise<SendResult>): Promise<SendResult> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<SendResult>((resolve) => { timer = setTimeout(() => resolve({ sent: false, retryable: true, errorCode: "timed_out" }), sendWithinMs); });
  return Promise.race([sending, late]).finally(() => clearTimeout(timer));
};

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
    const at = now();
    const waitingPayouts = await tx.run(
      `update rewards.payouts set reminded_at = $1 where id = any(array(
         select p.id from rewards.payouts p where p.ended_at is null and p.alerted_at <= $2 and coalesce(p.reminded_at, p.alerted_at) <= $2
           and not exists (select 1 from rewards.payout_events e where e.payout_id = p.id and e.action <> 'RecipientViewed' and e.created_at > $2)
         for no key update skip locked))`, [at, new Date(at.getTime() - remindAfterMs)]);
    const isEsimBalanceLow = await tx.run("update esim.balance_alerts set alerted_at = $1 where alerted_at is null", [at]) > 0;
    if (tickets.length + cases.length + payouts + waitingPayouts === 0 && !isEsimBalanceLow) return;
    const result = await inTime(sendAlert({
      requests: countOf(tickets.map(({ category }) => category)).map(([category, count]) => ({ category, isUrgent: isUrgent(category), count }))
        .sort((a, b) => Number(b.isUrgent) - Number(a.isUrgent)),
      problems: countOf(cases.map(({ reason }) => reason)).map(([reason, count]) => ({ reason, count })),
      payouts, waitingPayouts, isEsimBalanceLow,
    }));
    // Undoes the marks, so the next run tries again. While the mail service is too slow to confirm, staff can get it every minute, which is better than never.
    if (!result.sent) throw new Error(`Staff alert not sent: ${result.errorCode}`);
  });
}
