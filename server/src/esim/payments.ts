import { randomBytes } from "node:crypto";
import { openCase } from "../booking/cases.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { seal, unseal } from "../lib/protect.ts";
import { SupplierError } from "../suppliers/http.ts";
import { concernsPlan, recheckSupply, releaseUnpaidFunds } from "./funds.ts";
import { askForMovements } from "./movements.ts";
import { addEvent, type OrderStatus } from "./order-events.ts";
import { stripeAmount } from "./payable.ts";
import { readRefunds, recordDisputes } from "./refunds.ts";
import type { Intent, StripeClient, StripeDispute } from "./stripe.ts";

// One payment for each order, in our own Stripe account. Only what Stripe tells our server counts, never what a browser says.

export interface EsimPaymentSettings {
  /** Null without keys. Nothing can be paid then. */
  stripe: StripeClient | null;
  /** Named places that a customer goes back to; "{orderId}" is replaced. */
  returnTargets: Record<string, string>;
}
export type PaymentServices = Pick<Services, "db" | "now" | "esims" | "payments" | "esimPayments">;
type Status = "Open" | "Processing" | "Succeeded" | "Cancelled";
export interface EsimPayment {
  id: string; orderId: string; status: Status; providerId: string | null; isLive: boolean; currency: string; amountMinor: number; providerAmount: number; protectedToken: string; returnTo: string;
  reference: string; orderStatus: OrderStatus; locale: string; payUntil: Date; customerId: string;
}
const select = `select p.id, p.order_id as "orderId", p.status, p.provider_id as "providerId", p.is_live as "isLive", p.currency, p.amount_minor as "amountMinor", p.provider_amount as "providerAmount",
    p.protected_token as "protectedToken", p.return_to as "returnTo", o.reference, o.status as "orderStatus", o.locale, o.pay_until as "payUntil", o.customer_id as "customerId"
  from esim.payments p join esim.orders o on o.id = p.order_id`;
const findPayment = (db: Db, id: string) => db.one<EsimPayment>(`${select} where p.id = $1`, [id]);
/** The one that is not given up. */
const paymentOf = (db: Db, orderId: string) => db.one<EsimPayment>(`${select} where p.order_id = $1 and p.status <> 'Cancelled'`, [orderId]);
export const findPaymentByProvider = (db: Db, providerId: string) => db.one<EsimPayment>(`${select} where p.provider_id = $1`, [providerId]);
export const findPaymentByToken = (db: Db, token: string) => db.one<EsimPayment>(`${select} where p.token_hash = $1`, [sha256Hex(token)]);
const purpose = "esim-payment";

export type PaymentRefusal = { ok: false; status: 400 | 404 | 409; code: string };
const refused = (status: PaymentRefusal["status"], code: string): PaymentRefusal => ({ ok: false, status, code });
const unavailable = refused(409, "payment_unavailable");
const failed = (error: unknown): null => {
  if (!(error instanceof SupplierError)) throw error;
  logSupplierFailure(error);
  return null;
};

/** Opens the payment page for an order, or finds the one that is open. What is charged comes from the order. */
export async function startPayment(services: PaymentServices, customerId: string, orderId: string, returnTo: string): Promise<{ ok: true; paymentUrl: string; expiresAt: Date } | PaymentRefusal> {
  const { db, now, payments: { baseUrl, dataKeys }, esimPayments: { stripe, returnTargets } } = services;
  if (!Object.hasOwn(returnTargets, returnTo)) return refused(400, "return_target_invalid");
  const order = await db.one<{ status: OrderStatus; payUntil: Date; currency: string; due: number; reference: string }>(
    `select o.status, o.pay_until as "payUntil", q.currency, o.reference, (select sum(money_minor) from esim.order_units where order_id = o.id) as due
       from esim.orders o join esim.quotes q on q.id = o.quote_id where o.id = $1 and o.customer_id = $2`, [orderId, customerId]);
  if (!order) return refused(404, "order_not_found");
  const canBePaid = () => order.status === "AwaitingPayment" && now() < order.payUntil;
  if (!canBePaid()) return refused(409, "order_not_payable");
  if (!stripe) return unavailable;
  const answer = ({ id, protectedToken }: Pick<EsimPayment, "id" | "protectedToken">) =>
    ({ ok: true as const, paymentUrl: new URL(`/pay/esims/${unseal<string>(dataKeys, purpose, id, protectedToken)}`, baseUrl).href, expiresAt: order.payUntil });
  const open = await paymentOf(db, orderId);
  // The bank may still say yes, so nothing is asked for twice. The page says so.
  if (open?.status === "Processing" || open?.status === "Succeeded") return answer(open);

  const problem = await recheckSupply(services, orderId, "Payment");
  if (problem) {
    // The page that is open already could still take the money, so it is closed before the supplier's money is let go.
    if (open && await closePayment(services, orderId) !== "closed") {
      const left = await paymentOf(db, orderId);
      if (left?.status === "Processing" || left?.status === "Succeeded") return answer(left);
    } else if (open) {
      await db.transaction(async (tx) => {
        const { status } = (await tx.one<{ status: OrderStatus }>("select status from esim.orders where id = $1 for update", [orderId]))!;
        if (status === "AwaitingPayment") await releaseUnpaidFunds(tx, orderId, now());
      });
    }
    return refused(409, concernsPlan(problem) ? "plan_unavailable" : "supply_unavailable");
  }

  const payment = open ?? await db.transaction(async (tx) => {
    const { status } = (await tx.one<{ status: OrderStatus }>("select status from esim.orders where id = $1 for update", [orderId]))!;
    if (status !== "AwaitingPayment") return undefined;
    // Another tab may have found since that the eSIMs cannot be had.
    if (!(await tx.one("select 1 from esim.fund_holds where order_id = $1 and outcome is null", [orderId]))) return null;
    const at = now();
    const id = uuidv7(at);
    const token = randomBytes(32).toString("hex");
    await tx.run(
      `insert into esim.payments (id, order_id, status, is_live, currency, amount_minor, provider_amount, token_hash, protected_token, return_to, created_at, updated_at)
       values ($1, $2, 'Open', $3, $4, $5, $6, $7, $8, $9, $10, $10) on conflict (order_id) where status <> 'Cancelled' do nothing`,
      [id, orderId, stripe.isLive, order.currency, order.due, stripeAmount(order.currency, order.due), sha256Hex(token), seal(dataKeys[0], purpose, id, token), returnTo, at]);
    return paymentOf(tx, orderId);
  });
  if (payment === null) return refused(409, "supply_unavailable");
  if (!payment) return refused(409, "order_not_payable");
  if (payment.providerId) return answer(payment);
  const intent = await stripe.create({ id: payment.id, orderId, reference: payment.reference, currency: payment.currency, amount: payment.providerAmount }).catch(async (error: unknown) => {
    failed(error);
    // Stripe repeats its own failures and refusals for the same key, so the next try needs a payment of its own. No customer has seen this one.
    // Without an answer, or while it still works on a double tap, the same key is right.
    const { status, kind } = error as SupplierError;
    if (status !== null && kind !== "Conflict") await giveUp(db, payment.id, now());
    return null;
  });
  if (!intent) {
    const other = await findPayment(db, payment.id);
    return other?.providerId && other.status === "Open" ? answer(other) : unavailable;
  }
  const isKept = await db.run("update esim.payments set provider_id = $2, updated_at = $3 where id = $1 and status = 'Open' and (provider_id is null or provider_id = $2)", [payment.id, intent.id, now()]) > 0;
  if (!isKept) {
    // The order ended meanwhile.
    await stripe.cancel(intent.id).catch(failed);
    return refused(409, "order_not_payable");
  }
  return answer(payment);
}
const giveUp = (db: Db, id: string, at: Date) => db.run("update esim.payments set status = 'Cancelled', updated_at = $2 where id = $1 and status = 'Open' and provider_id is null", [id, at]);

const statuses: Record<string, Status> = {
  succeeded: "Succeeded", processing: "Processing", canceled: "Cancelled", requires_payment_method: "Open", requires_confirmation: "Open", requires_action: "Open",
};
const fits = (intent: Intent, { id, providerId, isLive, currency, providerAmount }: EsimPayment) =>
  intent.id === providerId && intent.paymentId === id && intent.isLive === isLive && intent.currency === currency && intent.amount === providerAmount && (intent.status !== "succeeded" || intent.received === providerAmount);

/** For staff. Each payment has one of each kind until it is resolved. */
export const paymentCase = ({ id, orderId }: Pick<EsimPayment, "id" | "orderId">, reason: string, more: string[] = []) => ({ scope: "esim-payment", key: [id, ...more], componentId: null, esimOrderId: orderId, category: "EsimPayment", reason });

/**
 * Counts the answers that are asked for. Every change at Stripe has an event, and is asked about after it happened. So the answer that was asked for last
 * knows the most, whichever arrives first.
 */
const nextRead = async (db: Db, id: string): Promise<number> => (await db.one<{ reads: number }>("update esim.payments set reads = reads + 1 where id = $1 returning reads", [id]))!.reads;

/** Every other status, also one that is new to us, means that the bank has not decided. */
const closedDisputes = new Set(["won", "lost", "warning_closed", "prevented"]);
/** Saves what Stripe says about a payment, and lets the order go on once it is paid. False when it is not about this payment. */
async function save({ db, now }: Pick<Services, "db" | "now">, payment: EsimPayment, intent: Intent, read: number, disputes: StripeDispute[] = []): Promise<boolean> {
  const status = statuses[intent.status];
  if (!status || !fits(intent, payment)) {
    console.error(JSON.stringify({ message: "a Stripe payment does not fit its eSIM order", paymentId: payment.id, orderId: payment.orderId, status: intent.status }));
    await db.transaction(async (tx) => {
      await tx.run("update esim.payments set has_wrong_answer = true, updated_at = $2 where id = $1 and not has_wrong_answer", [payment.id, now()]);
      await openCase(tx, now(), paymentCase(payment, "esim_payment_does_not_fit"));
    });
    return false;
  }
  await db.transaction(async (tx) => {
    const order = (await tx.one<{ status: OrderStatus }>("select status from esim.orders where id = $1 for update", [payment.orderId]))!;
    const at = now();
    // An answer that took longer never undoes a later one.
    const isNew = await tx.run("update esim.payments set status = $2, updated_at = $3 where id = $1 and status in ('Open', 'Processing') and status <> $2", [payment.id, status, at]) > 0;
    if (isNew && status === "Succeeded" && order.status === "AwaitingPayment") {
      await tx.run("update esim.orders set status = 'Paid' where id = $1", [payment.orderId]);
      await addEvent(tx, payment.orderId, "Paid", "paid", "stripe", at);
    }
    if (isNew && status === "Succeeded") await askForMovements(tx, payment.id, at);
    await tx.run("update esim.payments set has_wrong_answer = false where id = $1 and has_wrong_answer", [payment.id]);
    if (!intent.charge || await tx.run("update esim.payments set saved_read = $2 where id = $1 and saved_read < $2", [payment.id, read]) === 0) return;
    const { refunded } = intent.charge;
    const isDisputed = disputes.some(({ status }) => !closedDisputes.has(status));
    const before = (await tx.one<{ refunded: number; isDisputed: boolean }>(`select provider_refunded as refunded, is_disputed as "isDisputed" from esim.payments where id = $1`, [payment.id]))!;
    if (refunded === before.refunded && before.isDisputed === isDisputed) return;
    await tx.run("update esim.payments set provider_refunded = $2, is_disputed = $3, updated_at = $4 where id = $1", [payment.id, refunded, isDisputed, at]);
    // Somebody sent money back in Stripe's dashboard, and we do not know for which eSIM.
    if (refunded > before.refunded && await tx.one("select 1 where esim.refunded_elsewhere($1) > 0", [payment.orderId])) await openCase(tx, at, paymentCase(payment, "esim_payment_refunded_at_stripe", [String(refunded)]));
    // It was taken back, and the customer is still without it.
    if (refunded < before.refunded) await openCase(tx, at, paymentCase(payment, "esim_payment_refund_failed"));
    if (isDisputed && !before.isDisputed) await openCase(tx, at, paymentCase(payment, "esim_payment_disputed"));
  });
  return true;
}

/** Asks Stripe what became of a payment. The intent is null when it could not be asked. */
export async function settlePayment(services: PaymentServices, payment: EsimPayment): Promise<{ payment: EsimPayment; intent: Intent | null; outcome: "saved" | "wrong_answer" | "unanswered" }> {
  const { db, esimPayments: { stripe } } = services;
  // A test key cannot see live payments, nor the other way round.
  if (!stripe || !payment.providerId || stripe.isLive !== payment.isLive) return { payment, intent: null, outcome: "unanswered" };
  const read = await nextRead(db, payment.id);
  let intent: Intent | null;
  let disputes: StripeDispute[] = [];
  try {
    intent = await stripe.read(payment.providerId);
    // Once a payment was disputed its charge says so for good.
    if (intent.charge?.isDisputed) disputes = await stripe.disputesOf(payment.providerId);
  } catch (error) {
    intent = failed(error);
  }
  const isSaved = intent !== null && await save(services, payment, intent, read, disputes);
  if (isSaved) {
    if (!await readRefunds(services, payment.orderId, payment.providerId).then(() => true, failed)) return { payment: (await findPayment(db, payment.id))!, intent, outcome: "unanswered" };
    await recordDisputes(services, payment.orderId, disputes);
  }
  return { payment: (await findPayment(db, payment.id))!, intent: isSaved ? intent : null, outcome: isSaved ? "saved" : intent ? "wrong_answer" : "unanswered" };
}

/**
 * Makes sure that nobody can pay for an order any more, before it ends.
 * Paid: the money came first. Busy: nobody knows yet, so the order and its points have to wait.
 */
export async function closePayment(services: PaymentServices, orderId: string): Promise<"closed" | "paid" | "busy"> {
  const { db, now, esimPayments: { stripe } } = services;
  const payment = await paymentOf(db, orderId);
  if (!payment) return "closed";
  if (payment.status === "Succeeded") return "paid";
  // No customer has seen it. If Stripe is being asked for it just now, its answer finds it given up.
  if (!payment.providerId && await giveUp(db, payment.id, now()) > 0) return "closed";
  if (!stripe || stripe.isLive !== payment.isLive || !payment.providerId) return "busy";
  // Refused when it is paid or the bank is busy with it. Then its state says which.
  const read = await nextRead(db, payment.id);
  const ended = await stripe.cancel(payment.providerId).catch(failed);
  if (ended) await save(services, payment, ended, read);
  const { payment: { status } } = ended ? { payment: (await findPayment(db, payment.id))! } : await settlePayment(services, payment);
  return status === "Cancelled" ? "closed" : status === "Succeeded" ? "paid" : "busy";
}

/** Staff have one payment looked at again. Null when there is no such payment. */
export async function checkPaymentAgain(services: PaymentServices, id: string, replay: { id: string; by: string }): Promise<"saved" | "wrong_answer" | "unanswered" | null> {
  const payment = await findPayment(services.db, id);
  if (!payment) return null;
  await services.db.run(
    "insert into esim.payment_replays (id, payment_id, reason, created_by, created_at) values ($1, $2, 'Checked by hand', $3, $4) on conflict (id) do nothing", [replay.id, id, replay.by, services.now()]);
  const { outcome, payment: { status } } = await settlePayment(services, payment);
  if (status === "Succeeded") await askForMovements(services.db, id, services.now());
  return outcome;
}
