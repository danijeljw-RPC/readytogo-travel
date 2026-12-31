import { findOffer } from "../search/offers.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { changeCase, openCase } from "./cases.ts";
import { type Product, recordFoundBooking } from "./checkout.ts";
import type { BookingServices } from "./payment.ts";
import { markBooked } from "./prebooks.ts";
import { bookingReference } from "./service.ts";
import { enqueueCheck, loadCheckout, saveCheckout } from "./store.ts";
import { logSupplierFailure, supplierCheckout } from "./suppliers.ts";

const minute = 60_000;
const lookEveryMs = 15 * minute;
/** Duffel says an order can take a couple of hours to show up. */
const lookForMs = 12 * 60 * minute;
const actor = "lost-order-search";
/** Why staff have a booking whose order may still turn up. */
const reasons = ["booking_outcome_unknown", "booking_reference_unavailable"];
export const foundCategory = "LostOrder";

/**
 * Whether the order `p` of the booking `c` may still turn up, when it was sent at `since` or later. Points that such a booking holds wait for it too.
 * No longer once staff have been told that it was found.
 */
const isLookedFor = (since: string): string => `(p.status = 'Booked' or p.provider = '${DUFFEL}' or (p.provider = '${LITEAPI}' and p.product = 'Hotel')) and p.ordered_at >= ${since}
  and c.checkout_session_id = p.checkout_id and c.offer_id = p.offer_id and c.status = 'RequiresSupport'
  and c.failure_code in (${reasons.map((reason) => `'${reason}'`).join(", ")}) and c.provider_booking_reference is null
  and not exists (select 1 from booking.operational_cases o where o.component_booking_id = c.id and o.category = '${foundCategory}')`;
/** The same for the booking `c` at the moment `now`, both as they are called in the query. */
export const isLookedForNow = (now: string): string =>
  `exists (select 1 from booking.supplier_prebooks p where ${isLookedFor(`${now} - interval '${lookForMs} milliseconds'`)})`;

interface LostOrder { id: string; checkout_id: string; offer_id: string; provider: string; product: Product; booking_reference: string | null }

/** Looks again for orders whose answer never reached the checkout. One that turns up is confirmed, unless staff have closed its case. */
export async function findLostOrders(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now();
  const lost = await db.query<LostOrder>(
    `update booking.supplier_prebooks set looked_up_at = $1 where id in (
       select p.id from booking.supplier_prebooks p
        where (p.looked_up_at is null or p.looked_up_at <= $3) and exists (select 1 from booking.component_bookings c where ${isLookedFor("$2")})
        order by p.looked_up_at nulls first, p.ordered_at limit 25 for update skip locked)
     returning id, checkout_id, offer_id, provider, product, booking_reference`,
    [now, new Date(now.getTime() - lookForMs), new Date(now.getTime() - lookEveryMs)]);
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
  if (!checkout || !component) return;
  const { product } = lost;
  const supplier = supplierCheckout(services.suppliers, lost.provider);
  const found = await (lost.booking_reference ? supplier.retrieve(product, lost.booking_reference)
    : supplier.findOrder({ product, offer: await findOffer(db, lost.offer_id) ?? null, reference: bookingReference(component.id) }));
  // An order that has since been cancelled is left to staff.
  if (!found?.reference || found.status === "Failed") return;
  const { reference } = found;
  const now = services.now();
  if (recordFoundBooking(checkout, component.id, found, now)) return;
  const note = `The supplier has the order: ${reference}`;
  await db.transaction(async (tx) => {
    let isOpen = false;
    for (const item of checkout.recoveryCases) {
      if (item.componentBookingId !== component.id || !reasons.includes(item.reason)) continue;
      if (await changeCase(tx, now, item.id, actor, { action: "resolve", note })) isOpen = true;
    }
    if (!isOpen) {
      // Staff may have refunded the customer or booked something else.
      const id = await openCase(tx, now, {
        scope: "lost-order", key: [component.id], componentId: component.id, category: foundCategory, reason: "order_found_after_case_closed",
      });
      if (id) await changeCase(tx, now, id, actor, { action: "comment", note });
      return;
    }
    await saveCheckout(tx, checkout);
    await markBooked(tx, services.payments.dataKeys, lost.id, reference, found.status === "Confirmed");
    await enqueueCheck(tx, component, "LostOrder", `checkout:${checkout.id.replaceAll("-", "")}`, now);
  });
}
