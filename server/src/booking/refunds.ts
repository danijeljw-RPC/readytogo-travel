import type { Db } from "../lib/db.ts";
import type { Services } from "../lib/api.ts";
import { isCustomersOwn, readCancellation } from "./cancellations.ts";
import { chargedWithoutExtraRefunds, type Checkout, type ComponentStatus, type ExtraSale, currentRevision, hasPaid, lastPayment, oweRefund, recordRefundPaid, refundOf } from "./checkout.ts";
import { recordExtraFailed, recordExtraRefundPaid } from "./extra-sales.ts";
import { enqueueExtraRefundPaid, enqueueExtrasFailed, enqueuePaymentChecked, enqueueRefundNone, enqueueRefundPaid, isBooked, isStopped } from "./customer-messages.ts";
import { arePointsKept } from "../rewards/redemptions.ts";
import { StaleCheckout } from "./stale.ts";
import { loadCheckout, saveCheckout } from "./store.ts";

/** Called with every save of a checkout: keeps what is owed for a booking that has just stopped. */
export async function oweRefunds(db: Db, checkout: Checkout, before: ReadonlyMap<string, ComponentStatus>): Promise<void> {
  const payment = lastPayment(checkout);
  const isUnknown = payment?.status === "OutcomeUnknown";
  if (!payment?.isCollected || !(hasPaid(payment) || isUnknown)) return;
  const now = new Date(checkout.updatedAt);
  for (const component of checkout.components) {
    const earlier = before.get(component.id) ?? component.status;
    if (!isStopped(component.status) || isStopped(earlier) || (isUnknown && isBooked(earlier))) continue;
    const request = await readCancellation(db, component.id);
    const currency = currentRevision(checkout).transactionCurrency;
    if (component.status === "Cancelled" && isCustomersOwn(request, now)) {
      oweRefund(checkout, component.id, {
        amount: request.refundAmount, fee: request.cancellationFee, currency: request.currency ?? currency, isEstimate: request.isEstimate,
      }, now);
    } else {
      // A booking that was never made is owed in full, once the money is known to be taken. What a supplier's own cancellation gives back is not known yet.
      const isTaken = payment.status === "Captured" || payment.status === "RefundRequired";
      oweRefund(checkout, component.id, { amount: isBooked(earlier) || component.status === "Cancelled" || !isTaken ? null : chargedWithoutExtraRefunds(checkout, component.id) || null, fee: null, currency, isEstimate: false }, now);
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
        if (amount > 0) await enqueueRefundPaid(tx, now(), checkout, componentId);
        else if (lastPayment(checkout)?.status === "OutcomeUnknown") await enqueuePaymentChecked(tx, now(), checkout, componentId, false);
        else {
          // Staff still decide about the points of a refund in another currency.
          const isDecided = refundOf(checkout, componentId)?.currency === currentRevision(checkout).transactionCurrency;
          await enqueueRefundNone(tx, now(), checkout, componentId, isDecided && await arePointsKept(tx, checkoutId));
        }
      });
      return null;
    } catch (error) {
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
    }
  }
}

/** Changes one seat or bag for staff, and tells the customer. Returns the code of what stopped it, or null. */
async function changeExtra({ db, now }: Pick<Services, "db" | "now">, checkoutId: string, saleId: string, change: (checkout: Checkout) => string | null, tell: (tx: Db, checkout: Checkout, sale: ExtraSale) => Promise<unknown>) {
  for (let attempt = 1; ; attempt++) {
    const checkout = await loadCheckout(db, checkoutId);
    const sale = checkout?.extraSales.find(({ id }) => id === saleId);
    if (!checkout || !sale) return "extra_not_found";
    const refused = change(checkout);
    if (refused) return refused;
    checkout.updatedAt = now().toISOString();
    try {
      await db.transaction(async (tx) => {
        await saveCheckout(tx, checkout);
        await tell(tx, checkout, sale);
      });
      return null;
    } catch (error) {
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
    }
  }
}
export const payExtraRefund = (services: Pick<Services, "db" | "now">, checkoutId: string, saleId: string, amount: number, staffSubject: string): Promise<string | null> => changeExtra(
  services, checkoutId, saleId, (checkout) => recordExtraRefundPaid(checkout, saleId, amount, staffSubject, services.now()),
  async (tx, checkout, sale) => { if (amount > 0) await enqueueExtraRefundPaid(tx, services.now(), checkout, sale); });
export const failExtra = (services: Pick<Services, "db" | "now">, checkoutId: string, saleId: string, staffSubject: string): Promise<string | null> => changeExtra(
  services, checkoutId, saleId, (checkout) => recordExtraFailed(checkout, saleId, staffSubject, services.now()),
  (tx, checkout, sale) => enqueueExtrasFailed(tx, services.now(), checkout, sale.componentBookingId, [sale]));
