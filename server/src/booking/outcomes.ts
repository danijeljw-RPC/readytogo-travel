import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { changeCase } from "./cases.ts";
import { type Checkout, type Component, inDoubt, isNeverSent, lastPayment, recordFoundBooking, recordNotBooked, recordPaymentFate, unknownPayment } from "./checkout.ts";
import { enqueuePaymentChecked } from "./customer-messages.ts";
import { foundCategory } from "./lost-orders.ts";
import { isOurs } from "./matching.ts";
import { type BookingServices, fateOf } from "./payment.ts";
import { findPrebookByBooking, findPrebookByPayment, markBooked, releaseOrder } from "./prebooks.ts";
import { bookingReference } from "./service.ts";
import { findOffer, parseBinding } from "../search/offers.ts";
import { StaleCheckout } from "./stale.ts";
import { enqueueCheck, loadCheckout, saveCheckout } from "./store.ts";
import { logSupplierFailure, supplierCheckout } from "./suppliers.ts";

// How bookings and payments end when no answer ever told: by asking again, and at last by staff.

const askAgainMs = 15 * 60_000;

/** Asks again about payments of bookings that were not made, for as long as their details are kept. Nothing is owed until one is known to be taken. */
export async function settlePayments(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now();
  const unknown = await db.query<{ checkoutId: string }>(
    `update booking.supplier_prebooks set looked_up_at = $1 where id in (
       select p.id from booking.supplier_prebooks p join booking.payment_attempts a on a.provider_payment_reference = p.payment_reference
        where p.protected_details is not null and a.status = 'OutcomeUnknown' and (p.looked_up_at is null or p.looked_up_at <= $2)
          and exists (select 1 from booking.component_bookings c where c.checkout_session_id = p.checkout_id and c.status = 'RefundRequired')
          and not exists (select 1 from booking.refunds r where r.checkout_session_id = p.checkout_id and r.paid_at is not null)
        order by p.looked_up_at nulls first limit 25 for update of p skip locked)
     returning checkout_id as "checkoutId"`, [now, new Date(now.getTime() - askAgainMs)]);
  for (const { checkoutId } of unknown) {
    try {
      await settlePayment(services, checkoutId);
    } catch (error) {
      // Whoever changed it meanwhile was first, and it is asked about again.
      if (!(error instanceof StaleCheckout)) console.error(JSON.stringify({ message: "payment could not be settled", checkoutId, error: String(error) }));
    }
  }
}

async function settlePayment(services: BookingServices, checkoutId: string): Promise<void> {
  const checkout = (await loadCheckout(services.db, checkoutId))!;
  const payment = lastPayment(checkout)!;
  const fate = await fateOf(services, payment);
  const now = services.now();
  if (!recordPaymentFate(checkout, fate, now)) return;
  await services.db.transaction(async (tx) => {
    await saveCheckout(tx, checkout);
    await releaseOrder(tx, payment.providerPaymentReference, true);
    for (const { componentBookingId } of checkout.refunds) await enqueuePaymentChecked(tx, now, checkout, componentBookingId, fate === "Taken");
    for (const item of checkout.recoveryCases) {
      if (item.reason !== unknownPayment) continue;
      await changeCase(tx, now, item.id, "payment-check", { action: "resolve", note: fate === "Taken" ? "The payment was taken." : "The payment was not taken." });
    }
  });
}

export interface Outcome {
  /** The supplier's reference of the booking, or null when there is none. */
  reference: string | null;
  note: string;
}

/** Staff end a booking that stayed in doubt. Returns the code of what stopped it, or null. */
export async function settleOutcome(
  services: BookingServices, staffSubject: string, checkoutId: string, componentId: string, outcome: Outcome,
): Promise<string | null> {
  const note = outcome.note.trim();
  if (!note || note.length > 2000) return "booking_note_required";
  for (let attempt = 1; ; attempt++) {
    const checkout = await loadCheckout(services.db, checkoutId);
    if (!checkout || !inDoubt(checkout).some(({ id }) => id === componentId)) return "booking_not_in_doubt";
    const owner = await services.db.one<{ subject: string }>("select subject from consumer.customers where id = $1", [checkout.customerId]);
    if (owner?.subject === staffSubject) return "booking_is_your_own";
    try {
      return outcome.reference === null ? await settleAsNotBooked(services, staffSubject, checkout, componentId, note)
        : await settleAsBooked(services, staffSubject, checkout, componentId, outcome.reference.trim(), note);
    } catch (error) {
      if (error instanceof SupplierError) {
        logSupplierFailure(error);
        return "supplier_unavailable";
      }
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
    }
  }
}

async function settleAsBooked(services: BookingServices, staff: string, checkout: Checkout, componentId: string, reference: string, note: string): Promise<string | null> {
  const { db, suppliers } = services;
  const component = checkout.components.find(({ id }) => id === componentId)!;
  if (isNeverSent(checkout, component)) return "booking_never_sent";
  if (!reference || reference.length > 200) return "booking_reference_not_found";
  const prebook = await findPrebookByPayment(db, lastPayment(checkout)!.providerPaymentReference);
  if (!prebook) return "booking_never_sent";
  const isUsed = async () => {
    const other = await findPrebookByBooking(db, reference);
    return (other && other.id !== prebook.id)
      || await db.one("select 1 from booking.component_bookings where provider_booking_reference = $1 and id <> $2", [reference, componentId]) !== undefined;
  };
  if (await isUsed()) return "booking_reference_used";
  const found = await supplierCheckout(suppliers, prebook.provider).retrieve(component.product, reference).catch((error: unknown) => {
    if (error instanceof SupplierError && (error.kind === "NotFound" || error.kind === "Rejected")) return null;
    throw error;
  });
  if (found?.reference !== reference) return "booking_reference_not_found";
  const isMatch = isOurs(checkout, componentId, bookingReference(componentId), prebook, found);
  if (!isMatch) return isMatch === null ? "booking_reference_unclear" : "booking_reference_of_another";
  if (found.status !== "Confirmed" && found.status !== "Pending") return "booking_not_active";
  const now = services.now();
  const code = recordFoundBooking(checkout, componentId, found, now);
  if (code) return code;
  return db.transaction(async (tx) => {
    // One at a time for each reference, so that two bookings can never get the same one.
    await tx.run("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`booking-reference:${reference}`]);
    if (await isUsed()) return "booking_reference_used";
    await saveCheckout(tx, checkout);
    await markBooked(tx, services.payments.dataKeys, prebook.id, reference, found.status === "Confirmed");
    await enqueueCheck(tx, component, "Staff", `checkout:${checkout.id.replaceAll("-", "")}`, now);
    await closeCases(tx, now, staff, checkout, componentId, note);
    return null;
  });
}

/** Nuitée can only be asked about a flight by its own reference, which never arrived. */
export const cannotBeLookedUp = ({ product, providerBinding, providerBookingReference }: Component): boolean =>
  product === "Flight" && providerBookingReference === null && parseBinding(providerBinding)?.provider === LITEAPI;

async function settleAsNotBooked(services: BookingServices, staff: string, checkout: Checkout, componentId: string, note: string): Promise<string | null> {
  const { db, suppliers } = services;
  const component = checkout.components.find(({ id }) => id === componentId)!;
  const payment = lastPayment(checkout)!;
  const prebook = await findPrebookByPayment(db, payment.providerPaymentReference);
  if (prebook && !isNeverSent(checkout, component)) {
    const supplier = supplierCheckout(suppliers, prebook.provider);
    const found = await (prebook.bookingReference ? supplier.retrieve(component.product, prebook.bookingReference)
      : supplier.findOrder({ product: component.product, offer: await findOffer(db, prebook.offerId) ?? null, reference: bookingReference(componentId) }));
    if (found?.reference && found.status !== "Failed") return "booking_found";
  }
  const fate = await fateOf(services, payment);
  const now = services.now();
  const code = recordNotBooked(checkout, componentId, fate, now);
  if (code) return code;
  await db.transaction(async (tx) => {
    await saveCheckout(tx, checkout);
    await releaseOrder(tx, payment.providerPaymentReference, fate !== "Unknown");
    await closeCases(tx, now, staff, checkout, componentId, note);
  });
  return null;
}

/** Closes what the decision has answered. A payment that nobody knows about stays with staff. */
async function closeCases(tx: BookingServices["db"], now: Date, staff: string, checkout: Checkout, componentId: string, note: string): Promise<void> {
  const doubts = checkout.recoveryCases.filter((item) => item.reason === unknownPayment || (item.componentBookingId === componentId && item.reason !== "refund_required"));
  const isPaymentKnown = lastPayment(checkout)?.status !== "OutcomeUnknown";
  const found = await tx.query<{ id: string }>("select id from booking.operational_cases where component_booking_id = $1 and category = $2 and resolved_at is null", [componentId, foundCategory]);
  const answered = [...doubts.filter((item) => item.reason !== unknownPayment || isPaymentKnown), ...found];
  let isNoted = false;
  for (const { id } of answered) if (await changeCase(tx, now, id, staff, { action: "resolve", note })) isNoted = true;
  const last = doubts.at(-1);
  if (!isNoted && last) await changeCase(tx, now, last.id, staff, { action: "comment", note });
}
