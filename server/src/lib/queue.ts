import type { Db } from "./db.ts";

// Work waits in Postgres tables. A worker claims an item for two minutes; if it dies, the item
// becomes claimable again. A result only counts while the worker still holds that claim.

const leaseMs = 2 * 60_000;
export const maximumAttempts = 8;

/** Claims the next item that is due, or returns undefined. Two workers never get the same item. */
export const claimNext = <T>(db: Db, table: string, dueColumn: string, now: Date): Promise<T | undefined> => db.one<T>(
  `update ${table} set status = 'Processing', lease_owner = 'worker', lease_expires_at = $2, attempts = attempts + 1
    where id = (select id from ${table}
                 where ${dueColumn} <= $1 and (status in ('Pending', 'Retrying') or (status = 'Processing' and lease_expires_at <= $1))
                 order by ${dueColumn}, id limit 1 for update skip locked)
    returning *`,
  [now, new Date(now.getTime() + leaseMs)]);

/** Waits longer after each failure: 2, 4, 8, 16, then 32 minutes. */
export const retryAt = (failures: number, now: Date): Date => new Date(now.getTime() + 2 ** Math.min(failures, 5) * 60_000);

export type SendResult = { sent: true; reference: string } | { sent: false; retryable: boolean; errorCode: string };

/** Sends one message. Anything unexpected may be a passing fault, so it is tried again. */
export const attemptSend = (send: () => Promise<SendResult>): Promise<SendResult> =>
  send().catch(() => ({ sent: false, retryable: true, errorCode: "notification_delivery_failed" }));

/** Records what happened to a claimed message. Returns why it was given up, or null. */
export async function settleMessage(
  db: Db, table: string, item: { id: string; attempts: number }, result: SendResult, now: Date,
): Promise<string | null> {
  const isFinal = !result.sent && (!result.retryable || item.attempts >= maximumAttempts);
  await db.run(
    `update ${table}
        set status = $3, delivery_reference = $4, error_code = $5, not_before = coalesce($6, not_before), lease_owner = null,
            lease_expires_at = null, updated_at = $7
      where id = $1 and status = 'Processing' and attempts = $2`,
    [item.id, item.attempts, result.sent ? "Sent" : isFinal ? "Failed" : "Pending", result.sent ? result.reference : null,
      result.sent ? null : result.errorCode, result.sent || isFinal ? null : retryAt(item.attempts, now), now]);
  if (result.sent || !isFinal) return null;
  return result.retryable ? "notification_retry_exhausted" : result.errorCode;
}
