import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { maximumAttempts, retryAt } from "../lib/queue.ts";
import { SupplierError } from "../suppliers/http.ts";
import { fromStripe } from "./payable.ts";

// What each payment did to our balance at Stripe, with the fees. Only the reports use it.

/** Has the movements of a payment read, because there is news of it. */
export const askForMovements = (db: Db, paymentId: string, at: Date): Promise<number> =>
  db.run("insert into esim.movement_reads (payment_id, due_at) values ($1, $2) on conflict (payment_id) do update set due_at = $2, attempts = 0", [paymentId, at]);

const atOnce = 20;
/** Two runs at the same time read the same, and save it once. */
export async function readMovements({ db, now, esimPayments: { stripe } }: Pick<Services, "db" | "now" | "esimPayments">): Promise<void> {
  if (!stripe) return;
  const due = await db.query<{ paymentId: string; providerId: string; dueAt: Date; attempts: number }>(
    `select r.payment_id as "paymentId", p.provider_id as "providerId", r.due_at as "dueAt", r.attempts from esim.movement_reads r join esim.payments p on p.id = r.payment_id
      where r.due_at <= $1 and r.attempts < $2 and p.is_live = $3 and p.provider_id is not null order by r.due_at, r.payment_id limit ${atOnce}`, [now(), maximumAttempts, stripe.isLive]);
  for (const { paymentId, providerId, dueAt, attempts } of due) {
    const found = await stripe.movementsOf(providerId).catch((error: unknown) => {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      return null;
    });
    await db.transaction(async (tx) => {
      for (const { id, kind, source, currency, amount, fee, paidCurrency, paidAmount, createdAt } of found?.movements ?? []) {
        await tx.run(
          "insert into esim.stripe_movements (id, payment_id, kind, source, currency, amount, fee, paid_amount, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (id) do nothing",
          [id, paymentId, kind, source, currency, fromStripe(currency, amount), fromStripe(currency, fee), fromStripe(paidCurrency, paidAmount), createdAt]);
      }
      // News that came meanwhile has another time, and stays.
      if (found?.isComplete) await tx.run("delete from esim.movement_reads where payment_id = $1 and due_at = $2", [paymentId, dueAt]);
      else await tx.run("update esim.movement_reads set due_at = $3, attempts = attempts + 1 where payment_id = $1 and due_at = $2", [paymentId, dueAt, retryAt(attempts + 1, now())]);
    });
  }
}
