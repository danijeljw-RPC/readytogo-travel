import type { Db } from "../lib/db.ts";
import type { Services } from "../lib/api.ts";
import { isCustomersOwn, readCancellation } from "./cancellations.ts";
import { type Checkout, type ComponentStatus, currentRevision, hasPaid, lastPayment, oweRefund, recordRefundPaid } from "./checkout.ts";
import { enqueueRefundPaid, isBooked, isStopped } from "./customer-messages.ts";
import { loadCheckout, saveCheckout, StaleCheckout } from "./store.ts";

/** Called with every save of a checkout: keeps what is owed for a booking that has just stopped. */
export async function oweRefunds(db: Db, checkout: Checkout, before: ReadonlyMap<string, ComponentStatus>): Promise<void> {
  const payment = lastPayment(checkout);
  if (!hasPaid(payment) || !payment!.isCollected) return;
  const now = new Date(checkout.updatedAt);
  const revision = currentRevision(checkout);
  for (const component of checkout.components) {
    const earlier = before.get(component.id) ?? component.status;
    if (!isStopped(component.status) || isStopped(earlier)) continue;
    const request = await readCancellation(db, component.id);
    const currency = revision.transactionCurrency;
    if (component.status === "Cancelled" && isCustomersOwn(request, now)) {
      oweRefund(checkout, component.id, {
        amount: request.refundAmount, fee: request.cancellationFee, currency: request.currency ?? currency, isEstimate: request.isEstimate,
      }, now);
    } else {
      // A booking that was never made is owed in full. What a supplier's own cancellation gives back is not known yet.
      const paid = revision.components.find((item) => item.offerId === component.offerId)?.minimumTotal ?? null;
      oweRefund(checkout, component.id, { amount: isBooked(earlier) ? null : paid, fee: null, currency, isEstimate: false }, now);
    }
  }
}

/** Records that a refund was paid and queues the customer's email. Returns the code of what stopped it, or null. */
export async function payRefund(
  { db, now }: Pick<Services, "db" | "now">, checkoutId: string, componentId: string, amount: number, staffSubject: string,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    const checkout = await loadCheckout(db, checkoutId);
    if (!checkout) return "refund_not_owed";
    const refused = recordRefundPaid(checkout, componentId, amount, staffSubject, now());
    if (refused) return refused;
    try {
      await db.transaction(async (tx) => {
        await saveCheckout(tx, checkout);
        await enqueueRefundPaid(tx, now(), checkout, componentId);
      });
      return null;
    } catch (error) {
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
    }
  }
}
