import { openCase } from "../booking/cases.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { claimNext, retryAt } from "../lib/queue.ts";
import { addEntry } from "../rewards/ledger.ts";
import { isClosed, lockMember } from "../rewards/members.ts";
import { SupplierError } from "../suppliers/http.ts";
import { reverseEarned } from "./awards.ts";
import { stripeAmount } from "./payable.ts";
import { share } from "./points.ts";
import type { StripeDispute, StripeRefund } from "./stripe.ts";

// What goes back to a customer for one eSIM: its money to the payment it came from, the points that paid for it, and not the points that the money earned.

type RefundServices = Pick<Services, "db" | "now" | "esimPayments">;
export type Cause = "NotDelivered" | "Staff" | "AtStripe" | "Dispute";
const hour = 60 * 60_000;
/** Staff hear of one that has not gone out by then. */
const tellAfterMs = 24 * hour;

export interface Unit {
  id: string; orderId: string; customerId: string; currency: string; money: number; worth: number; points: number; delivery: string | null;
  /** What went back already, or is on its way. */
  moneyBack: number; valueBack: number; pointsBack: number;
}
const unitSql = `
  select u.id, u.order_id as "orderId", o.customer_id as "customerId", q.currency, u.money_minor as money, u.points_minor as worth, u.points, f.status as delivery,
         coalesce(r.money, 0) as "moneyBack", coalesce(r.value, 0) as "valueBack",
         (select coalesce(sum(e.available), 0) from rewards.entries e where e.esim_unit_id = u.id and e.kind = 'Returned')
           + (select coalesce(sum(w.points), 0) from esim.refunds w where w.unit_id = u.id and w.ended_at is null) as "pointsBack"
    from esim.order_units u join esim.orders o on o.id = u.order_id join esim.quotes q on q.id = o.quote_id left join esim.fulfilments f on f.id = u.id
    left join lateral (select sum(money_minor) as money, sum(value_minor) as value from esim.refunds r where r.unit_id = u.id and r.status <> 'Failed') r on true`;
export const findUnit = (db: Db, id: string) => db.one<Unit>(`${unitSql} where u.id = $1`, [id]);

export interface Plan { value: number; money: number; points: number }
/** What a part of the price is in money and points. The parts of several refunds always add up to what was paid. Null when it is more than is left. */
export function planRefund(unit: Unit, value: number): Plan | null {
  const { money, points, moneyBack, pointsBack, delivery } = unit;
  // The points of one that was never delivered went back at once, so only its money is left.
  const [worth, valueBack] = delivery === "Delivered" ? [unit.worth, unit.valueBack] : [0, moneyBack];
  const price = money + worth;
  if (!Number.isSafeInteger(value) || value < 1 || valueBack + value > price) return null;
  const upTo = (all: number) => share(all, [valueBack + value, price - valueBack - value])[0]!;
  const back = Math.min(Math.max(upTo(money) - moneyBack, 0), money - moneyBack, value);
  return { value, money: back, points: delivery === "Delivered" ? Math.max(upTo(points) - pointsBack, 0) : 0 };
}
/** The same for a part of the money alone, which was sent back elsewhere. */
function planMoney(unit: Unit, money: number): Plan | null {
  if (!Number.isSafeInteger(money) || money < 1 || unit.moneyBack + money > unit.money) return null;
  const upTo = (all: number) => share(all, [unit.moneyBack + money, unit.money - unit.moneyBack - money])[0]!;
  const points = unit.delivery === "Delivered" ? Math.max(upTo(unit.points) - unit.pointsBack, 0) : 0;
  const worth = points === 0 ? 0 : Math.min(Math.max(upTo(unit.worth) - (unit.valueBack - unit.moneyBack), 0), unit.money + unit.worth - unit.valueBack - money);
  return { value: money + worth, money, points };
}

interface Why { id: string; cause: Cause; reason: string; by: string; providerId?: string }
/** Writes a refund down. One without money is done at once. The caller has locked the member and the order. */
async function add(tx: Db, unit: Unit, { value, money, points }: Plan, { id, cause, reason, by, providerId }: Why, at: Date): Promise<void> {
  // What was sent elsewhere, or taken by the bank, has gone.
  const isDone = money === 0 || providerId !== undefined;
  await tx.run(
    `insert into esim.refunds (id, unit_id, order_id, cause, status, value_minor, money_minor, points, provider_amount, provider_id, reason, created_by, created_at, next_attempt_at, ended_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [id, unit.id, unit.orderId, cause, isDone ? "Succeeded" : "Pending", value, money, points, stripeAmount(unit.currency, money), providerId ?? null, reason, by, at, isDone ? null : at, isDone ? at : null]);
  if (isDone) await settlePoints(tx, { id, unitId: unit.id, points }, at);
}
/** Gives the used points back, and takes those that the returned money earned. */
async function settlePoints(tx: Db, { id, unitId, points }: { id: string; unitId: string; points: number }, at: Date): Promise<void> {
  const { customerId } = (await findUnit(tx, unitId))!;
  if (points > 0 && !(await isClosed(tx, customerId))) {
    await addEntry(tx, { customerId, kind: "Returned", available: points, esimUnitId: unitId, dedupeKey: `esim:${unitId}:returned:${id}`, createdAt: at });
  }
  await reverseEarned(tx, unitId, at);
}
/** Locks in the order that everything else does. */
async function lockOrder(tx: Db, orderId: string): Promise<void> {
  const { customerId } = (await tx.one<{ customerId: string }>(`select customer_id as "customerId" from esim.orders where id = $1`, [orderId]))!;
  await lockMember(tx, customerId);
  await tx.one("select id from esim.orders where id = $1 for update", [orderId]);
}
/** What Stripe was never asked for can still be replaced by what really happened. */
const dropUnsent = (tx: Db, unitId: string, at: Date) => tx.run(
  "update esim.refunds set status = 'Failed', failure = 'replaced', next_attempt_at = null, lease_owner = null, lease_expires_at = null, ended_at = $2 where unit_id = $1 and sent_at is null and ended_at is null", [unitId, at]);

/** The money of an eSIM that the customer never gets. The caller has locked the member and the order, and given the points back. */
export async function refundUndelivered(tx: Db, unitId: string, at: Date): Promise<void> {
  const unit = (await findUnit(tx, unitId))!;
  const money = unit.money - unit.moneyBack;
  if (money > 0) await add(tx, unit, { value: money, money, points: 0 }, { id: uuidv7(at), cause: "NotDelivered", reason: "Not delivered", by: "system" }, at);
}

const refundCase = (id: string, orderId: string, reason: string) => ({ scope: "esim-refund", key: [id], componentId: null, esimOrderId: orderId, category: "EsimRefund", reason });
interface Item { id: string; unit_id: string; order_id: string; provider_amount: number; points: number; attempts: number; created_at: Date; provider_id: string | null; sent_at: Date | null }

/** Sends the money back that is owed, and looks at what is on its way. */
export async function sendRefunds(services: RefundServices, limit = 50): Promise<void> {
  const { db, now, esimPayments: { stripe } } = services;
  if (!stripe) return;
  for (let count = 0; count < limit; count++) {
    const item = await claimNext<Item>(db, "esim.refunds", "next_attempt_at", now());
    if (!item) return;
    await send(services, item).catch((error: unknown) => console.error(JSON.stringify({ message: "eSIM refund failed", refundId: item.id, error: error instanceof Error ? error.name : "unknown" })));
  }
}
async function send(services: RefundServices, item: Item): Promise<void> {
  const { db, now, esimPayments: { stripe } } = services;
  const wait = (failure: string, at = retryAt(item.attempts, now())) => db.transaction(async (tx) => {
    const isOurs = await tx.run(
      "update esim.refunds set status = 'Retrying', failure = $3, next_attempt_at = $4, lease_owner = null, lease_expires_at = null where id = $1 and status = 'Processing' and attempts = $2", [item.id, item.attempts, failure, at]) > 0;
    if (isOurs && now().getTime() - item.created_at.getTime() >= tellAfterMs) await openCase(tx, now(), refundCase(item.id, item.order_id, "esim_refund_waiting"));
  });
  const payment = await db.one<{ providerId: string; isLive: boolean }>(`select provider_id as "providerId", is_live as "isLive" from esim.payments where order_id = $1 and status = 'Succeeded'`, [item.order_id]);
  if (!payment || payment.isLive !== stripe!.isLive) return wait("payment_out_of_reach");
  try {
    if (item.provider_id) return await settle(services, item.id, await stripe!.readRefund(item.provider_id));
    // It may have arrived although no answer did. Stripe remembers our key for a day only, so its list is what counts.
    const known = item.sent_at ? (await stripe!.refundsOf(payment.providerId)).find(({ refundId }) => refundId === item.id) : undefined;
    if (known) return await settle(services, item.id, known);
    const mayGo = await db.transaction(async (tx) => {
      await lockOrder(tx, item.order_id);
      // Staff first say what the rest was for, so that nothing goes back twice. Stripe takes no refund while a bank has the payment.
      if (await tx.one("select 1 from esim.payments where order_id = $1 and status = 'Succeeded' and (is_disputed or has_wrong_answer)", [item.order_id])
        || await tx.one("select 1 where esim.refunded_elsewhere($1, $2) > 0", [item.order_id, item.id])) return false;
      return await tx.run("update esim.refunds set sent_at = coalesce(sent_at, $3) where id = $1 and status = 'Processing' and attempts = $2", [item.id, item.attempts, now()]) > 0;
    });
    if (!mayGo) return await wait("payment_unclear", new Date(now().getTime() + hour));
    await settle(services, item.id, await stripe!.refund({ id: item.id, paymentIntent: payment.providerId, amount: item.provider_amount }));
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    if (error.kind !== "Rejected") return wait("unanswered");
    await end(db, item.id, item.order_id, "refused", now());
  }
}
/** It did not reach the customer, who is still owed the money. */
const end = (db: Db, id: string, orderId: string, failure: string, at: Date) => db.transaction(async (tx) => {
  const isNew = await tx.run(
    "update esim.refunds set status = 'Failed', failure = $2, next_attempt_at = null, lease_owner = null, lease_expires_at = null, ended_at = $3 where id = $1 and status <> 'Failed'", [id, failure, at]) > 0;
  if (isNew) await openCase(tx, at, refundCase(id, orderId, "esim_refund_failed"));
});

/** Saves how a refund stands at Stripe. */
async function settle({ db, now }: RefundServices, id: string, { id: providerId, status, amount }: StripeRefund): Promise<void> {
  const row = (await db.one<{ orderId: string; unitId: string; points: number; amount: number; attempts: number }>(
    `select order_id as "orderId", unit_id as "unitId", points, provider_amount as amount, attempts from esim.refunds where id = $1`, [id]))!;
  if (!providerId || amount !== row.amount) throw new Error("Stripe's refund is not the one that we asked for");
  if (status === "failed" || status === "canceled") {
    await db.run("update esim.refunds set provider_id = $2 where id = $1 and provider_id is null", [id, providerId]);
    return end(db, id, row.orderId, status, now());
  }
  await db.transaction(async (tx) => {
    await lockOrder(tx, row.orderId);
    const at = now();
    if (status !== "succeeded") {
      await tx.run(
        "update esim.refunds set status = 'Retrying', provider_id = $2, failure = 'on_its_way', next_attempt_at = $3, lease_owner = null, lease_expires_at = null where id = $1 and ended_at is null", [id, providerId, new Date(at.getTime() + 6 * hour)]);
      return;
    }
    const isNew = await tx.run(
      "update esim.refunds set status = 'Succeeded', provider_id = $2, failure = null, next_attempt_at = null, lease_owner = null, lease_expires_at = null, ended_at = $3 where id = $1 and ended_at is null", [id, providerId, at]) > 0;
    if (isNew) await settlePoints(tx, { id, unitId: row.unitId, points: row.points }, at);
  });
}

/** One from the dashboard can have been for several eSIMs, and none of them has it now. */
const endRecorded = ({ db, now }: RefundServices, orderId: string, { id, status }: StripeRefund) => db.transaction(async (tx) => {
  await lockOrder(tx, orderId);
  const isNew = await tx.run("update esim.refunds set status = 'Failed', failure = $3, ended_at = $4 where order_id = $1 and provider_id = $2 and cause = 'AtStripe' and status <> 'Failed'", [orderId, id, status, now()]) > 0;
  if (isNew) await openCase(tx, now(), refundCase(id, orderId, "esim_refund_failed"));
});

/** Brings our refunds of a payment up to date with Stripe's, for example when a bank sent one back. */
export async function readRefunds(services: RefundServices, orderId: string, paymentIntent: string): Promise<void> {
  const { db, esimPayments: { stripe } } = services;
  const open = await db.query<{ id: string; providerId: string | null; isOurs: boolean }>(
    `select id, provider_id as "providerId", sent_at is not null as "isOurs" from esim.refunds where order_id = $1 and (sent_at is not null or cause = 'AtStripe') and status <> 'Failed'`, [orderId]);
  if (open.length === 0) return;
  const ours = new Set(open.flatMap(({ id, isOurs }) => (isOurs ? id : [])));
  const recorded = new Set(open.flatMap(({ providerId, isOurs }) => (isOurs ? [] : providerId ?? [])));
  for (const refund of await stripe!.refundsOf(paymentIntent)) {
    if (refund.refundId && ours.has(refund.refundId)) await settle(services, refund.refundId, refund);
    else if (recorded.has(refund.id) && (refund.status === "failed" || refund.status === "canceled")) await endRecorded(services, orderId, refund);
  }
}

/**
 * A dispute that the bank decided against us took the money back, so it counts as gone for the eSIMs of the order that still have some. One that we win later is for staff.
 * A refund on its way counts as gone first. If it fails after all, the bank's part grows by it. So bring the refunds up to date before.
 */
export async function recordDisputes({ db, now }: RefundServices, orderId: string, disputes: StripeDispute[]): Promise<void> {
  for (const { id, status, amount, currency } of disputes) {
    const isLost = status === "lost";
    if (!isLost && status !== "won") continue;
    await db.transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const at = now();
      if (!isLost) {
        if (await tx.run("update esim.refunds set status = 'Failed', failure = 'dispute_won', ended_at = $2 where provider_id = $1 and status <> 'Failed'", [id, at]) > 0) await openCase(tx, at, refundCase(id, orderId, "esim_dispute_won_later"));
        return;
      }
      const { known, wasWon, counted } = (await tx.one<{ known: number; wasWon: boolean; counted: number }>(
        `select count(*) as known, coalesce(bool_or(status = 'Failed'), false) as "wasWon", coalesce(sum(money_minor), 0) as counted from esim.refunds where provider_id = $1`, [id]))!;
      if (wasWon) return;
      const numbers = await tx.query<{ id: string; money: number; currency: string }>(
        "select u.id, u.money_minor as money, q.currency from esim.order_units u join esim.orders o on o.id = u.order_id join esim.quotes q on q.id = o.quote_id where u.order_id = $1 order by u.number", [orderId]);
      const unitCurrency = numbers[0]!.currency;
      const paid = numbers.reduce((sum, { money }) => sum + money, 0);
      const missing = (currency === unitCurrency && amount !== null ? Math.min(Math.round(amount / stripeAmount(unitCurrency, 1)), paid) : paid) - counted;
      if (missing <= 0) return;
      for (const unit of numbers) await dropUnsent(tx, unit.id, at);
      const units = await Promise.all(numbers.map(async (unit) => (await findUnit(tx, unit.id))!));
      const left = units.map(({ money, moneyBack }) => money - moneyBack);
      const taken = Math.min(missing, left.reduce((sum, one) => sum + one, 0));
      for (const [index, money] of share(taken, left).entries()) {
        if (money > 0) await add(tx, units[index]!, { value: money, money, points: 0 }, { id: uuidv7(at), cause: "Dispute", reason: "Dispute lost", by: "stripe", providerId: id }, at);
      }
      if (known === 0) await openCase(tx, at, refundCase(id, orderId, "esim_dispute_lost"));
    });
  }
}

export type RefundProblem = "unknown" | "not_ended" | "amount_invalid" | "payment_disputed" | "refund_unknown" | "refund_used" | "not_connected" | "not_answered" | "nothing_elsewhere";
interface Asked { id: string; reason: string; by: string }
const isRepeated = async (db: Db, id: string): Promise<boolean> => await db.one("select 1 from esim.refunds where id = $1", [id]) !== undefined;

/** What a refund by staff would be. */
export async function previewRefund(db: Db, unitId: string, value: number): Promise<Plan | RefundProblem> {
  const unit = await findUnit(db, unitId);
  if (!unit) return "unknown";
  // While it is on its way, staff first decide about the delivery.
  if (unit.delivery !== "Delivered" && unit.delivery !== "Failed") return "not_ended";
  if (await db.one("select 1 from esim.payments where order_id = $1 and status = 'Succeeded' and is_disputed", [unit.orderId])) return "payment_disputed";
  const plan = planRefund(unit, value);
  return plan && (plan.money > 0 || plan.points > 0) ? plan : "amount_invalid";
}
/** Staff give a part of an eSIM's price back, in the money and points that paid for it. */
export async function refundByStaff({ db, now }: RefundServices, unitId: string, value: number, { id, reason, by }: Asked): Promise<RefundProblem | null> {
  const found = await findUnit(db, unitId);
  if (!found) return "unknown";
  return db.transaction(async (tx) => {
    await lockOrder(tx, found.orderId);
    if (await isRepeated(tx, id)) return null;
    const plan = await previewRefund(tx, unitId, value);
    if (typeof plan === "string") return plan;
    await add(tx, (await findUnit(tx, unitId))!, plan, { id, cause: "Staff", reason, by }, now());
    return null;
  });
}
/** Staff say which eSIM a refund was for that somebody sent in Stripe's dashboard, so that its points follow and nothing goes back twice. */
export async function recordRefund({ db, now, esimPayments: { stripe } }: RefundServices, unitId: string, providerId: string, money: number, { id, reason, by }: Asked): Promise<RefundProblem | null> {
  const found = await findUnit(db, unitId);
  if (!found) return "unknown";
  if (await isRepeated(db, id)) return null;
  if (!stripe) return "not_connected";
  let refund: StripeRefund;
  try {
    refund = await stripe.readRefund(providerId);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return error.kind === "NotFound" || error.kind === "Rejected" ? "refund_unknown" : "not_answered";
  }
  const payment = await db.one<{ providerId: string }>(`select provider_id as "providerId" from esim.payments where order_id = $1 and status = 'Succeeded'`, [found.orderId]);
  if (!payment || refund.id !== providerId || refund.paymentIntent !== payment.providerId || refund.status !== "succeeded") return "refund_unknown";
  return db.transaction(async (tx) => {
    await lockOrder(tx, found.orderId);
    if (await isRepeated(tx, id)) return null;
    const at = now();
    const { used, own } = (await tx.one<{ used: number; own: boolean }>(
      "select coalesce(sum(provider_amount) filter (where status <> 'Failed'), 0) as used, coalesce(bool_or(cause <> 'AtStripe' or unit_id = $2), false) as own from esim.refunds where provider_id = $1", [providerId, unitId]))!;
    if (own || refund.refundId) return "refund_used";
    const asked = stripeAmount(found.currency, money);
    if (used + asked > (refund.amount ?? 0)) return "amount_invalid";
    await dropUnsent(tx, unitId, at);
    const unit = (await findUnit(tx, unitId))!;
    const plan = planMoney(unit, money);
    if (!plan) throw new TooMuch();
    await add(tx, unit, plan, { id, cause: "AtStripe", reason, by, providerId }, at);
    if (unit.delivery === "Failed") await refundUndelivered(tx, unitId, at);
    return null;
  }).catch((error: unknown) => {
    if (error instanceof TooMuch) return "amount_invalid" as const;
    throw error;
  });
}
/** Undoes what was dropped for it. */
class TooMuch extends Error {}

/** What the supplier gave back to us for an eSIM. It changes nothing for the customer. */
export const recordCredit = async ({ db, now }: Pick<Services, "db" | "now">, unitId: string, { currency, amount, reference }: { currency: string; amount: number; reference: string }, { id, reason, by }: Asked): Promise<"credit_too_high" | null> => db.transaction(async (tx) => {
  await tx.one("select id from esim.order_units where id = $1 for key share", [unitId]);
  const bought = await tx.one<{ id: number }>("select id from esim.supplier_orders where unit_id = $1 and status = 'Ordered' for update", [unitId]);
  if (!bought) return "credit_too_high";
  if (await tx.one("select 1 from esim.supplier_credits where id = $1", [id])) return null;
  // Without a cost that we could read there is nothing to compare it with.
  const fits = await tx.one(
    `select 1 from esim.supplier_orders s where s.id = $1 and (s.cost is null or s.currency = $2 and s.cost >= $3 + (select coalesce(sum(c.amount), 0) from esim.supplier_credits c where c.unit_id = s.unit_id))`, [bought.id, currency, amount]);
  if (!fits) return "credit_too_high";
  await tx.run("insert into esim.supplier_credits (id, unit_id, currency, amount, reference, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)", [id, unitId, currency, amount, reference, reason, by, now()]);
  return null;
});
