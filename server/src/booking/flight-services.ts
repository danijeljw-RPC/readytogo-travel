import { randomBytes } from "node:crypto";
import { fingerprint, once } from "../lib/idempotency.ts";
import { uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import type { SelectedService } from "../search/facts.ts";
import { SupplierError } from "../suppliers/http.ts";
import { openCase } from "./cases.ts";
import { beginPayment, type Checkout, currentRevision, isOpenToChange, isPriceHeld, lastPayment, replaceHeldPrice } from "./checkout.ts";
import { type CheckoutResult, failure } from "./contracts.ts";
import { type BookingServices, checkPayment, paymentIntentId, sessionOf } from "./payment.ts";
import { addPrebook, answerServices, askServices, findHeld, findPrebook, findPrebookByOperation, hashToken, listReplaced, markPaidLate, markReplaced, paymentOperation, type Prebook, protect, readDetails } from "./prebooks.ts";
import { completed, type Reply, released, resultOf, type Stored, waitingValue } from "./replies.ts";
import { StaleCheckout } from "./stale.ts";
import { loadCheckout, saveCheckout } from "./store.ts";
import { type HeldPrice, logSupplierFailure, supplierCheckout } from "./suppliers.ts";

// Seats and bags are attached to a flight while it is held. Nuitée then takes the whole set that is sent, and makes a new payment for the new total.
// So the customer accepts again, and the payment that they may still have open in another window must never pay for a booking.

/** Longer than both attempts to change a selection may take. */
export const changeLeaseMs = 4 * 60_000;
const giveUpAfterMs = 24 * 60 * 60_000;
const maximumServices = 60;

const ordered = (services: readonly SelectedService[]) => services.map(({ travellerId, serviceId, quantity }) => ({ travellerId, serviceId, quantity }))
  .sort((a, b) => (`${a.travellerId} ${a.serviceId}` < `${b.travellerId} ${b.serviceId}` ? -1 : 1));
const isSame = (a: readonly SelectedService[], b: readonly SelectedService[]) => JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
const isValid = (services: readonly SelectedService[]) => services.length <= maximumServices
  && new Set(services.map(({ travellerId, serviceId }) => `${travellerId} ${serviceId}`)).size === services.length
  && services.every(({ serviceId, quantity }) => serviceId.trim() !== "" && serviceId.length <= 4000 && Number.isInteger(quantity) && quantity >= 1 && quantity <= 20);

/**
 * Replaces everything that is attached to a held flight. An empty list takes all of it off. The revision is the one that the customer was looking at,
 * so that two windows cannot overwrite each other. On success the checkout has a new total to accept, and payment opens again with a new page.
 */
export async function changeServices(services: BookingServices, checkout: Checkout, revisionNumber: number, wanted: readonly SelectedService[], key: string): Promise<CheckoutResult> {
  if (!isValid(wanted)) return failure(400, "flight_services_invalid");
  return resultOf(await once<Stored>(services.db, {
    customerId: checkout.customerId, operation: `flight-services:${checkout.id.replaceAll("-", "")}`, key, now: services.now,
    fingerprint: fingerprint({ revisionNumber, wanted: ordered(wanted) }), pending: { status: 202, value: waitingValue(checkout) }, leaseMs: changeLeaseMs,
  }, async () => {
    const { db, suppliers, payments, now } = services;
    if (currentRevision(checkout).number !== revisionNumber) return released(409, checkout, "checkout_revision_changed");
    let held = await findHeld(db, checkout.id);
    if (held?.askedServices) {
      const settled = await settleServices(services, held);
      if (settled === "Unknown") return released(409, checkout, "flight_services_changing");
      if (settled === "Changed") return released(409, (await loadCheckout(db, checkout.id))!, "checkout_revision_changed");
      held = await findHeld(db, checkout.id);
      checkout = (await loadCheckout(db, checkout.id))!;
      // Another window may have chosen again in the meantime.
      if (currentRevision(checkout).number !== revisionNumber) return released(409, checkout, "checkout_revision_changed");
    }
    const supplier = held && supplierCheckout(suppliers, held.provider);
    const party = held && readDetails(payments.dataKeys, held)?.party;
    // A payment that is not made in the supplier's own form would not be replaced by it, so those are left alone.
    if (!held || !supplier?.changeServices || held.product !== "Flight" || !held.supplierPrebookId || !held.supplierTransactionId || !party
      || held.orderedAt || held.expiresAt <= now() || !isHeldFor(checkout, held)) return released(409, checkout, "flight_not_held");
    // The voucher of a coupon or of points was made for the price without these.
    if (currentRevision(checkout).discount !== 0) return completed(409, checkout, "flight_services_with_discount");
    if (isSame(wanted, held.services)) return completed(200, checkout);
    const passengers = party.passengers.map(({ travellerId }) => travellerId);
    if (wanted.some(({ travellerId }) => !passengers.includes(travellerId))) return completed(400, checkout, "flight_services_invalid");
    try {
      const { status } = await checkPayment(services, held.paymentReference, null);
      if (status !== "ActionRequired") return released(409, checkout, "payment_already_started");
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      return released(502, checkout, "payment_check_unavailable");
    }

    const asked = { ...held, askedServices: ordered(wanted), askedAt: now() };
    try {
      await db.transaction(async (tx) => {
        // From here on, until the supplier's answer is known, nobody can pay or book with what was held.
        if (!(await askServices(tx, asked.id, asked.askedServices, asked.askedAt))) throw new StaleCheckout();
        await saveCheckout(tx, checkout);
      });
    } catch (error) {
      if (!(error instanceof StaleCheckout)) throw error;
      return released(409, (await loadCheckout(db, checkout.id))!, "checkout_revision_changed");
    }
    const items = wanted.map(({ travellerId, serviceId, quantity }) => ({ passengerIndex: passengers.indexOf(travellerId), serviceId, quantity }));
    for (const isLast of [false, true]) {
      try {
        return completed(200, await replaceHeld(services, asked, await supplier.changeServices(held.supplierPrebookId, items)));
      } catch (error) {
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(error);
        // A refusal the second time says nothing about the first.
        if (error.kind !== "Unavailable" && !isLast) {
          await answerServices(db, asked);
          return released(409, checkout, error.kind === "Rejected" || error.kind === "Conflict" ? "flight_services_unavailable" : "checkout_offer_unavailable");
        }
        // It may have been done all the same. If it was not, sending the whole set once more does no harm.
        const found = await supplier.heldPrice!(held.supplierPrebookId).catch((failed: unknown) => {
          if (!(failed instanceof SupplierError)) throw failed;
          return null;
        });
        if (found && found.transactionId !== held.supplierTransactionId) return completed(200, await replaceHeld(services, asked, found));
        if (isLast) break;
      }
    }
    return released(502, checkout, "supplier_unavailable");
  }));
}

const isHeldFor = (checkout: Checkout, held: Prebook): boolean => checkout.status === "PaymentPending"
  ? lastPayment(checkout)?.providerPaymentReference === held.paymentReference && lastPayment(checkout)?.status === "ActionRequired"
  : isOpenToChange(checkout) && isPriceHeld(checkout) && held.operationKey === paymentOperation(checkout.id, currentRevision(checkout).number);

/** Saves the new total, selection and payment together, or none of them. */
async function replaceHeld(services: BookingServices, asked: Prebook, found: HeldPrice): Promise<Checkout> {
  const { db, payments } = services;
  const details = readDetails(payments.dataKeys, asked);
  const isNew = found.transactionId !== asked.supplierTransactionId && found.paymentSecret !== details?.paymentSecret;
  if (!details?.party || !isNew || paymentIntentId(found.paymentSecret) === null) {
    throw new SupplierError(asked.provider, "flight services", "Unavailable", 200, "payment_not_replaced");
  }
  const passengers = details.party.passengers.map(({ travellerId }) => travellerId);
  // What the supplier says is attached counts. Only when it does not say is it what was asked for.
  const attached = found.services?.map(({ passengerIndex, serviceId, quantity }) => ({ travellerId: passengers[passengerIndex] ?? "", serviceId, quantity })) ?? asked.askedServices!;
  const now = services.now();
  const total = fromCents(toCents(found.total));
  for (;;) {
    const checkout = (await loadCheckout(db, asked.checkoutId))!;
    const browserToken = randomBytes(32).toString("hex");
    const paymentReference = `rtgtpay_${uuidv7(now).replaceAll("-", "")}`;
    try {
      await db.transaction(async (tx) => {
        // Someone else has found out the same.
        if (!(await markReplaced(tx, asked, now))) return;
        // Nobody can pay for what is not wanted any more.
        if (!isHeldFor(checkout, asked)) return;
        replaceHeldPrice(checkout, { total, currency: found.currency, breakdown: found.breakdown, services: attached, expiresAt: asked.expiresAt.toISOString() }, now);
        await addPrebook(tx, {
          ...asked, id: uuidv7(now), operationKey: paymentOperation(checkout.id, currentRevision(checkout).number), paymentReference,
          supplierTransactionId: found.transactionId, protectedDetails: protect(payments.dataKeys[0], paymentReference, { browserToken, paymentSecret: found.paymentSecret, party: details.party }),
          browserTokenHash: hashToken(browserToken), amount: total, currency: found.currency, createdAt: now,
          services: attached, askedServices: null, askedAt: null, replacedAt: null, paidLateAt: null,
        });
        await saveCheckout(tx, checkout);
      });
      return (await loadCheckout(db, asked.checkoutId))!;
    } catch (error) {
      if (!(error instanceof StaleCheckout)) throw error;
    }
  }
}

/** Finds out what became of a change whose answer never arrived. "Unknown" while it may still be on its way, or the supplier cannot be asked. */
export async function settleServices(services: BookingServices, held: Prebook): Promise<"Changed" | "Unchanged" | "Unknown"> {
  const { db, now, suppliers } = services;
  const current = await findPrebook(db, held.id);
  if (!current?.askedServices || !current.askedAt) return stateOf(current);
  const waited = now().getTime() - current.askedAt.getTime();
  if (waited < changeLeaseMs) return "Unknown";
  try {
    const found = await supplierCheckout(suppliers, current.provider).heldPrice!(current.supplierPrebookId!);
    if (found.transactionId !== current.supplierTransactionId) {
      await replaceHeld(services, current, found);
      return stateOf(await findPrebook(db, held.id));
    }
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    // After a day nothing can be booked with it in any case.
    if (error.kind !== "NotFound" && waited <= giveUpAfterMs) return "Unknown";
  }
  // While we looked, someone else may have found out, and the customer may have chosen again.
  return await answerServices(db, current) ? "Unchanged" : stateOf(await findPrebook(db, held.id));
}
const stateOf = (held: Prebook | undefined) => (held?.askedServices ? "Unknown" : held?.replacedAt ? "Changed" : "Unchanged");

/** Whether money arrived in a payment that another one has replaced. It pays for nothing, so staff get it back. */
export async function isPaidLate(services: BookingServices, replaced: Prebook): Promise<boolean> {
  if (replaced.paidLateAt) return true;
  // Its details are gone, a day after it was opened.
  if (!readDetails(services.payments.dataKeys, replaced)) return false;
  const { status } = await checkPayment(services, replaced.paymentReference, null);
  // Nobody knows yet, but it may be.
  if (status === "Processing") return true;
  if (status !== "Captured" && status !== "Authorised" && status !== "OutcomeUnknown") return false;
  const { components } = (await loadCheckout(services.db, replaced.checkoutId))!;
  await services.db.transaction(async (tx) => {
    await markPaidLate(tx, replaced.id, services.now());
    await openCase(tx, services.now(), { scope: "replaced-payment", key: [replaced.paymentReference], componentId: components[0]!.id, category: "Payment", reason: "replaced_payment_taken" });
  });
  return true;
}

/** Opens payment of the price that is held already. Nothing is asked of the customer again, and nothing else is held. */
export async function payHeld(services: BookingServices, checkout: Checkout): Promise<Reply> {
  const { db, now, payments } = services;
  const held = await findPrebookByOperation(db, paymentOperation(checkout.id, currentRevision(checkout).number));
  const session = held && sessionOf(payments, held);
  if (!held || !session) return completed(409, checkout, "checkout_expired");
  if (held.askedServices) return released(409, checkout, "flight_services_changing");
  try {
    // Whoever paid in an old window must not pay a second time.
    for (const replaced of await listReplaced(db, checkout.id)) if (await isPaidLate(services, replaced)) return released(409, checkout, "replaced_payment_taken");
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return released(502, checkout, "payment_check_unavailable");
  }
  const code = beginPayment(checkout, session.paymentReference, true, now());
  if (code) return completed(409, checkout, code);
  await saveCheckout(db, checkout);
  return completed(200, checkout, null, session);
}
