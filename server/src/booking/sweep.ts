import { sweepUses } from "../coupons/apply.ts";
import { settlePayments } from "./outcomes.ts";
import { abandonPayment, completePayment } from "./service.ts";
import type { BookingServices } from "./payment.ts";
import { detailRetentionMs, latePaymentMs } from "./prebooks.ts";

const minute = 60_000;
/** Time for the customer's own browser to finish first. */
const returnGraceMs = 3 * minute;
/** How often an expired checkout is asked about. Its payment form may still be open in a browser. */
const askLateMs = 15 * minute;

/**
 * Finishes bookings for customers who paid but closed the page before returning, or whose booking was cut short.
 * Then frees coupon uses that never reached payment, and erases supplier offers, personal details and kept
 * responses once they are no longer needed. Safe to run at any time.
 */
export async function sweepCheckouts(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now().getTime();
  const waiting = await db.query<{ checkout_id: string; payment_reference: string }>(
    `update booking.supplier_prebooks set last_checked_at = $3 where id in (
       select p.id from booking.supplier_prebooks p
        where p.created_at <= $1 and (
          (p.status = 'AwaitingPayment' and p.protected_details is not null and p.expires_at >= $2)
          -- Cut short while booking, however long ago. An attempt that is still running keeps everyone else out.
          or exists (select 1 from booking.component_bookings c
                      where c.checkout_session_id = p.checkout_id and c.status = 'BookingPending' and c.provider_booking_reference is null)
          -- Paid and not begun, however long ago.
          or exists (select 1 from booking.payment_attempts a join booking.checkout_sessions s on s.id = a.checkout_session_id
                      where s.id = p.checkout_id and s.status = 'PaymentPending'
                        and a.provider_payment_reference = p.payment_reference and a.status in ('Authorised', 'Captured')))
        order by p.last_checked_at nulls first, p.expires_at limit 50)
     returning checkout_id, payment_reference`,
    [new Date(now - returnGraceMs), new Date(now - latePaymentMs), new Date(now)]);
  // Paid after the checkout expired. Apart from those above, so that many of these never hold them up.
  const late = await db.query<{ checkout_id: string; payment_reference: string }>(
    `update booking.supplier_prebooks set last_checked_at = $3 where id in (
       select p.id from booking.supplier_prebooks p
         join booking.checkout_sessions s on s.id = p.checkout_id
         join booking.payment_attempts a on a.provider_payment_reference = p.payment_reference
        where p.status = 'AwaitingPayment' and p.protected_details is not null and p.expires_at < $1 and (p.last_checked_at is null or p.last_checked_at <= $2)
          and s.status = 'Expired' and a.status = 'ActionRequired' and a.is_collected
        order by p.last_checked_at nulls first limit 50 for update of p skip locked)
     returning checkout_id, payment_reference`,
    [new Date(now - latePaymentMs), new Date(now - askLateMs), new Date(now)]);
  for (const { checkout_id: checkoutId, payment_reference: reference } of [...waiting, ...late]) {
    try {
      await completePayment(services, checkoutId, reference, "recovery-sweep");
    } catch (error) {
      console.error(JSON.stringify({ message: "checkout could not be completed by the sweep", checkoutId, error: String(error) }));
    }
  }
  // The price is no longer held, so an unpaid booking stops waiting. Without its details nobody can tell any more whether it was paid, and staff get it.
  const overdue = await db.query<{ checkout_id: string; payment_reference: string }>(
    `update booking.supplier_prebooks set last_checked_at = $2 where id in (
       select p.id from booking.supplier_prebooks p join booking.checkout_sessions s on s.id = p.checkout_id
        where p.status = 'AwaitingPayment' and p.expires_at < $1 and s.status = 'PaymentPending'
        order by p.expires_at desc limit 50)
     returning checkout_id, payment_reference`, [new Date(now - latePaymentMs), new Date(now)]);
  for (const { checkout_id: checkoutId, payment_reference: reference } of overdue) {
    try {
      await abandonPayment(services, checkoutId, reference);
    } catch (error) {
      console.error(JSON.stringify({ message: "unpaid checkout could not be cleared", checkoutId, error: String(error) }));
    }
  }
  await settlePayments(services);
  await sweepUses(services);
  const cutoff = new Date(now - detailRetentionMs);
  await db.run("update booking.supplier_prebooks set protected_details = null where expires_at < $1 and protected_details is not null", [cutoff]);
  await db.run("delete from booking.supplier_offers where expires_at < $1", [cutoff]);
  await db.run("delete from booking.idempotency_records where expires_at < $1", [new Date(now)]);
}
