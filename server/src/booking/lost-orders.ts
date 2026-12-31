import { findOffer } from "../search/offers.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { SupplierError } from "../suppliers/http.ts";
import { changeCase } from "./cases.ts";
import { recordFoundBooking } from "./checkout.ts";
import type { BookingServices } from "./payment.ts";
import { markBooked } from "./prebooks.ts";
import { bookingReference } from "./service.ts";
import { enqueueCheck, loadCheckout, saveCheckout } from "./store.ts";
import { logSupplierFailure, supplierCheckout } from "./suppliers.ts";

const minute = 60_000;
const lookEveryMs = 15 * minute;
/** Duffel says an order can take a couple of hours to show up. */
const lookForMs = 12 * 60 * minute;

interface LostOrder { id: string; checkout_id: string; offer_id: string; provider: string }

/** Looks again for Duffel orders whose answer never arrived. One that turns up is confirmed without staff. */
export async function findLostOrders(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now();
  const lost = await db.query<LostOrder>(
    `update booking.supplier_prebooks set last_checked_at = $1 where id in (
       select p.id from booking.supplier_prebooks p
        where p.status = 'AwaitingPayment' and p.provider = $4 and p.ordered_at >= $2
          and (p.last_checked_at is null or p.last_checked_at <= $3)
          and exists (select 1 from booking.component_bookings c
                       where c.checkout_session_id = p.checkout_id and c.offer_id = p.offer_id and c.status = 'RequiresSupport'
                         and c.failure_code = 'booking_outcome_unknown' and c.provider_booking_reference is null)
        order by p.last_checked_at nulls first, p.ordered_at limit 25)
     returning id, checkout_id, offer_id, provider`,
    [now, new Date(now.getTime() - lookForMs), new Date(now.getTime() - lookEveryMs), DUFFEL]);
  for (const order of lost) {
    try {
      await settle(services, order);
    } catch (error) {
      if (error instanceof SupplierError) logSupplierFailure(error);
      else console.error(JSON.stringify({ message: "lost order could not be settled", checkoutId: order.checkout_id, error: String(error) }));
    }
  }
}

async function settle(services: BookingServices, lost: LostOrder): Promise<void> {
  const { db } = services;
  const checkout = await loadCheckout(db, lost.checkout_id);
  const component = checkout?.components.find((item) => item.offerId === lost.offer_id);
  const offer = await findOffer(db, lost.offer_id);
  if (!checkout || !component || !offer) return;
  const found = await supplierCheckout(services.suppliers, lost.provider).findOrder?.({ offer, reference: bookingReference(component.id) });
  // An order that has since been cancelled is left to staff.
  if (!found?.reference || found.status === "Failed") return;
  const { reference } = found;
  const now = services.now();
  if (recordFoundBooking(checkout, component.id, found, now)) return;
  await db.transaction(async (tx) => {
    await saveCheckout(tx, checkout);
    await markBooked(tx, lost.id, reference);
    for (const item of checkout.recoveryCases) {
      if (item.resolvedAt || item.componentBookingId !== component.id || item.reason !== "booking_outcome_unknown") continue;
      await changeCase(tx, now, item.id, "lost-order-search", { action: "resolve", note: `The supplier has the order: ${reference}` });
    }
    await enqueueCheck(tx, component, "LostOrder", `checkout:${checkout.id.replaceAll("-", "")}`, now);
  });
}
