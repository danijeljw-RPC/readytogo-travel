import { openCase } from "../booking/cases.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { type Json, text } from "../suppliers/json.ts";

// Cloudflare accepts an email first and finds out later whether it arrived. It reports the ones that
// did not to a queue, which may repeat a report or deliver it late.

const reasons: Record<string, string> = {
  "cf.email.sending.message.bounced": "email_bounced", "cf.email.sending.message.failed": "email_delivery_failed",
  "cf.email.sending.message.rejected": "email_rejected",
};
/** Sign-in codes and alerts to staff are not kept, so nothing matches theirs. */
const attemptsToMatch = 3;
const matchAgainSeconds = 60;

interface Report { readonly body: unknown; readonly attempts: number; ack(): void; retry(options?: { delaySeconds?: number }): void }

export async function recordBounces(services: Pick<Services, "db" | "now">, reports: readonly Report[]): Promise<void> {
  for (const report of reports) {
    try {
      const isKnown = await recordBounce(services.db, services.now(), report.body as Json);
      // The report can be faster than we are at saving the message's reference.
      if (isKnown || report.attempts >= attemptsToMatch) report.ack();
      else report.retry({ delaySeconds: matchAgainSeconds });
    } catch (error) {
      console.error(JSON.stringify({ message: "email bounce could not be recorded", error: error instanceof Error ? error.name : "unknown" }));
      report.retry({ delaySeconds: matchAgainSeconds });
    }
  }
}

/** Marks the message as not delivered. Returns false when no message has the report's reference. */
async function recordBounce(db: Db, now: Date, report: Json): Promise<boolean> {
  const reason = reasons[text(report, "type") ?? ""];
  const reference = text(report, "payload", "messageId");
  if (!reason || !reference) return true;
  // The server's answer can repeat the address, so only its code is kept.
  const code = /^[245]\.\d{1,3}\.\d{1,3}$/.exec(text(report, "payload", "delivery", "smtpEnhancedStatusCode") ?? "")?.[0]
    ?? /^\d{3}$/.exec(text(report, "payload", "delivery", "smtpStatusCode") ?? "")?.[0];
  const errorCode = code ? `${reason}_${code}` : reason;
  const mark = <T>(tx: Db, table: string, returning: string) => tx.query<T>(
    `update ${table} set status = 'Bounced', error_code = $2, updated_at = $3 where delivery_reference = $1 and status = 'Sent' returning ${returning}`,
    [reference, errorCode, now]);
  return db.transaction(async (tx) => {
    const booking = await mark<{ id: string; versionId: string | null; componentId: string | null }>(
      tx, "booking.notification_outbox", `id, booking_version_id as "versionId", component_booking_id as "componentId"`);
    for (const { id, versionId, componentId } of booking) {
      await openCase(tx, now, { scope: "notification", key: [versionId ?? id], componentId, category: "Notification", reason });
    }
    const support = booking.length > 0 ? [] : await mark(tx, "support.support_notification_outbox", "id");
    if (booking.length + support.length > 0) return true;
    return Boolean(await tx.one(
      `select 1 from booking.notification_outbox where delivery_reference = $1
       union all select 1 from support.support_notification_outbox where delivery_reference = $1`, [reference]));
  });
}
