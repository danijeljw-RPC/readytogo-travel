import { completePayment } from "./service.ts";
import type { BookingServices } from "./payment.ts";

const minute = 60_000;
/** Time for the customer's own browser to finish first. */
const returnGraceMs = 3 * minute;
const latePaymentMs = 15 * minute;
const detailRetentionMs = 24 * 60 * minute;

/**
 * Finishes bookings for customers who paid but closed the page before returning, and erases
 * supplier offers, personal details and kept responses once they are no longer needed. Safe to run at any time.
 */
export async function sweepCheckouts(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now().getTime();
  const waiting = await db.query<{ checkout_id: string; payment_reference: string }>(
    `select checkout_id, payment_reference from booking.supplier_prebooks
      where status = 'AwaitingPayment' and protected_details is not null and created_at <= $1 and expires_at >= $2
      order by expires_at limit 50`,
    [new Date(now - returnGraceMs), new Date(now - latePaymentMs)]);
  for (const { checkout_id: checkoutId, payment_reference: reference } of waiting) {
    try {
      await completePayment(services, checkoutId, reference, "recovery-sweep");
    } catch (error) {
      console.error(JSON.stringify({ message: "checkout could not be completed by the sweep", checkoutId, error: String(error) }));
    }
  }
  const cutoff = new Date(now - detailRetentionMs);
  await db.run("update booking.supplier_prebooks set protected_details = null where expires_at < $1 and protected_details is not null", [cutoff]);
  await db.run("delete from booking.supplier_offers where expires_at < $1", [cutoff]);
  await db.run("delete from booking.idempotency_records where expires_at < $1", [new Date(now)]);
}
