import type { Db } from "../lib/db.ts";
import { toCents } from "../lib/money.ts";
import { forCustomer } from "./cancellation-amounts.ts";
import { acceptCancellation, isCustomersOwn, isUnanswered, readCancellation } from "./cancellations.ts";
import { openCase } from "./cases.ts";
import { type Checkout, type Component, currentRevision, oweRefund, refundOf } from "./checkout.ts";
import { isRefundReported } from "./hotel-events.ts";
import { enqueueCancellationRequested, enqueueRefundKnown } from "./customer-messages.ts";
import type { Execution, FinalRefund } from "./suppliers.ts";
import { saveCheckout } from "./store.ts";

const day = 24 * 60 * 60_000;
const followedFor = 30 * day;
const clockSkewMs = 5 * 60_000;

/** When to ask again about a cancelled flight whose refund is not decided, also when staff have paid what was expected, or a stay whose refund nobody has reported yet. Null when there is nothing to wait for. */
export function nextRefundCheck(checkout: Checkout, component: Component, found: Execution, now: Date): Date | null {
  const refund = refundOf(checkout, component.id);
  const isOpen = component.status === "Cancelled" && refund !== undefined
    && (found.hotel ? !refund.paidAt && refund.amount !== 0 && !isRefundReported(found.hotel) : found.cancelled === null);
  return isOpen && now.getTime() - Date.parse(refund.createdAt) < followedFor ? new Date(now.getTime() + day) : null;
}

/** Puts what a cancellation came to in place of what was quoted for it. Nothing is paid here. */
export async function keepFinalRefund(tx: Db, now: Date, checkout: Checkout, component: Component, final: FinalRefund): Promise<void> {
  const known = refundOf(checkout, component.id);
  if (component.status !== "Cancelled" || !known) return;
  const quote = forCustomer(checkout, component, { canCancel: true, isEstimate: false, ...final, reasonCode: null });
  const { refundAmount: amount, cancellationFee: fee } = quote;
  const currency = quote.currency ?? known.currency;
  const isSame = known.currency === currency && known.amount !== null && amount !== null && toCents(known.amount) === toCents(amount);
  const ask = (reason: string) => openCase(tx, now, { scope: "final-refund", key: [component.id, reason, String(amount), currency], componentId: component.id, category: "FinalRefund", reason });
  // Their points went back by the quote already, and a coupon cannot be taken off other money.
  if (!quote.canCancel || amount === null || (!isSame && currentRevision(checkout).points !== null)) {
    await ask("final_refund_not_applied");
    return;
  }
  if (known.paidAt) {
    if (known.currency !== currency || toCents(known.paidAmount ?? 0) !== toCents(amount)) await ask("final_refund_differs_from_paid");
    return;
  }
  if (isSame && !known.isEstimate) return;
  oweRefund(checkout, component.id, { amount, fee, currency, isEstimate: false }, now);
  await saveCheckout(tx, checkout);
  const request = await readCancellation(tx, component.id);
  const isOwn = isCustomersOwn(request, now);
  if (isOwn && request.refundAmount !== null && (request.currency ?? currency) === currency && toCents(amount) < toCents(request.refundAmount)) await ask("final_refund_below_quote");
  if (!isSame) await enqueueRefundKnown(tx, now, checkout, component.id, { amount, fee, currency });
}

/** Nuitée took a request to cancel although its answer never reached us. */
export async function keepCancelIntent(tx: Db, now: Date, checkout: Checkout, componentId: string, intentAt: Date): Promise<void> {
  const request = await readCancellation(tx, componentId);
  // Nuitée keeps the time of an earlier request too.
  if (!request || !isUnanswered(request) || intentAt.getTime() < Date.parse(request.requestedAt) - clockSkewMs) return;
  const accepted = await acceptCancellation(tx, componentId, request, now);
  if (accepted.refundAcceptedAt === accepted.lastAcceptedAt) await enqueueCancellationRequested(tx, now, checkout, componentId, accepted);
}
