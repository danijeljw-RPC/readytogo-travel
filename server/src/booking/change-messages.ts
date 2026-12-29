import type { Services } from "../lib/api.ts";
import { withOffset } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { attemptSend, claimNext, type SendResult, settleMessage } from "../lib/queue.ts";
import { openCase } from "./cases.ts";
import type { Checkout } from "./checkout.ts";
import type { Severity } from "./versions.ts";

/** Tells a customer that a supplier changed their booking. */
export interface BookingChangeMessage {
  /** The same for every attempt at one message, so the sender can drop repeats. */
  dedupeKey: string;
  customerId: string;
  checkoutId: string;
  componentBookingId: string;
  bookingVersionId: string;
  template: string;
  locale: string;
  severity: Severity;
  payload: unknown;
}
export type SendBookingChange = (message: BookingChangeMessage) => Promise<SendResult>;

const table = "booking.notification_outbox";
const template = "booking-change-v1";

/** Small changes wait until 7 am where the customer is. Anything that may affect travel goes out at once. */
export function notBefore(severity: Severity, timeZone: string, now: Date): Date {
  if (severity === "Material" || severity === "TravelBlocking") return now;
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" }).format(now);
  const hour = Number(local.slice(11, 13));
  if (hour >= 7 && hour < 22) return now;
  const day = new Date(`${local.slice(0, 10)}T00:00:00Z`);
  if (hour >= 22) day.setUTCDate(day.getUTCDate() + 1);
  return new Date(withOffset(`${day.toISOString().slice(0, 10)}T07:00:00`, timeZone)!);
}

export const enqueueBookingChange = (
  db: Db, now: Date, checkout: Checkout, componentId: string, versionId: string, severity: Severity, payload: object,
): Promise<number> => db.run(
  `insert into ${table}
     (id, customer_id, checkout_id, component_booking_id, booking_version_id, dedupe_key, channel, template, severity, locale, time_zone_id,
      payload_json, status, attempts, not_before, created_at, updated_at)
   values ($1, $2, $3, $4, $5, $6, 'Email', $7, $8, $9, $10, $11, 'Pending', 0, $12, $13, $13)`,
  [uuidv7(now), checkout.customerId, checkout.id, componentId, versionId,
    sha256Hex(`${checkout.customerId}:${componentId}:${versionId}:Email:${template}`).toUpperCase(), template, severity, checkout.customerLocale,
    checkout.notificationTimeZoneId, JSON.stringify(payload), notBefore(severity, checkout.notificationTimeZoneId, now), now]);

interface Item {
  id: string; customer_id: string; checkout_id: string; component_booking_id: string; booking_version_id: string; dedupe_key: string;
  template: string; locale: string; severity: Severity; payload_json: string; attempts: number;
}

/** Sends what is due. Without an email sender everything stays queued, and no attempts are used up. */
export async function deliverBookingChanges(
  { db, now, sendBookingChange: send }: Pick<Services, "db" | "now" | "sendBookingChange">, limit = 50,
): Promise<void> {
  if (!send) return;
  for (let count = 0; count < limit; count++) {
    const item = await claimNext<Item>(db, table, "not_before", now());
    if (!item) return;
    const result = await attemptSend(() => send({
      dedupeKey: item.dedupe_key, customerId: item.customer_id, checkoutId: item.checkout_id, componentBookingId: item.component_booking_id,
      bookingVersionId: item.booking_version_id, template: item.template, locale: item.locale, severity: item.severity,
      payload: JSON.parse(item.payload_json) as unknown,
    }));
    await db.transaction(async (tx) => {
      const reason = await settleMessage(tx, table, item, result, now());
      if (!reason) return;
      await openCase(tx, now(), {
        scope: "notification", key: [item.booking_version_id], componentId: item.component_booking_id, category: "Notification", reason,
      });
    });
  }
}
