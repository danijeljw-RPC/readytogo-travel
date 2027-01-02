import { addCaseEvent, openCase } from "../booking/cases.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";

// eSIM orders where money, points, the supplier and the delivery do not fit together. It only looks: what can be done about one is on the page that it leads to.

export type Attention =
  | "esim_not_delivered" | "delivery_held" | "payment_not_settled" | "payment_event_failed" | "payment_does_not_fit" | "payment_disputed" | "refunded_at_stripe" | "refund_waiting" | "refund_failed"
  | "refund_not_at_stripe" | "points_held_too_long" | "money_held_too_long" | "stripe_fee_missing" | "asked_for_help";
export interface AttentionItem { kind: Attention; orderId: string; reference: string; unitId: string | null; number: number | null; since: Date }

const minute = 60_000;
const day = 24 * 60 * minute;
// $1 is 15 minutes ago, $2 an hour ago, and $3 a day ago.
const parts = `
  select case when f.status = 'Held' then 'delivery_held' else 'esim_not_delivered' end as kind, f.order_id, f.id as unit_id, f.created_at as since
    from esim.fulfilments f where f.ended_at is null and (f.status = 'Held' or f.created_at < $1)
  union all
  select 'payment_not_settled', p.order_id, null, o.pay_until from esim.payments p join esim.orders o on o.id = p.order_id
   where p.provider_id is not null and (p.status = 'Open' and o.pay_until < $2 or p.status = 'Processing' and p.updated_at < $3)
  union all
  select 'payment_event_failed', p.order_id, null, e.received_at from esim.payment_events e join esim.payments p on p.provider_id = e.provider_id where e.status = 'Failed'
  union all
  select case when p.has_wrong_answer then 'payment_does_not_fit' else 'payment_disputed' end, p.order_id, null, p.updated_at from esim.payments p where p.has_wrong_answer or p.is_disputed
  union all
  select 'refunded_at_stripe', p.order_id, null, p.updated_at from esim.payments p where p.provider_refunded > 0 and esim.refunded_elsewhere(p.order_id) > 0
  union all
  select 'refund_waiting', r.order_id, r.unit_id, r.created_at from esim.refunds r where r.ended_at is null and r.created_at < $3
  union all
  -- Until the same part of the price goes back another way.
  select 'refund_failed', r.order_id, r.unit_id, r.ended_at from esim.refunds r where r.status = 'Failed' and r.cause <> 'Dispute'
     and not exists (select 1 from esim.refunds n where n.unit_id = r.unit_id and n.status <> 'Failed' and n.created_at > r.created_at)
  union all
  select 'refund_not_at_stripe', p.order_id, null, p.updated_at from esim.payments p
    join (select order_id, sum(provider_amount) as amount from esim.refunds where status = 'Succeeded' and cause <> 'Dispute' and ended_at < $2 group by order_id) r on r.order_id = p.order_id
   where p.status = 'Succeeded' and r.amount > p.provider_refunded
  union all
  select 'points_held_too_long', u.order_id, u.id, e.created_at from rewards.entries e join esim.order_units u on u.id = e.esim_unit_id join esim.orders o on o.id = u.order_id left join esim.fulfilments f on f.id = u.id
   where e.kind = 'Reserved' and e.created_at < $2 and (o.status in ('Cancelled', 'Expired') or f.ended_at < $2)
     and not exists (select 1 from rewards.entries n where n.esim_unit_id = u.id and n.kind in ('Released', 'Redeemed'))
  union all
  select 'money_held_too_long', h.order_id, null, h.created_at from esim.fund_holds h join esim.orders o on o.id = h.order_id
   where h.outcome is null and h.created_at < $2 and (o.status in ('Cancelled', 'Expired') or o.status = 'Paid' and not exists (select 1 from esim.fulfilments f where f.order_id = o.id and f.ended_at is null))
  union all
  select 'stripe_fee_missing', p.order_id, null, p.created_at from esim.payments p
   where p.status = 'Succeeded' and p.updated_at < $3 and not exists (select 1 from esim.stripe_movements m where m.payment_id = p.id and m.kind = 'Charge')
  union all
  select 'asked_for_help', x.order_id, null, min(x.created_at) from esim.escalations x join booking.operational_cases c on c.id = x.case_id and c.resolved_at is null group by x.order_id`;

/** The oldest first. */
export const needsAttention = (db: Db, now: Date, limit: number, offset = 0): Promise<AttentionItem[]> => db.query(
  `select a.kind, a.order_id as "orderId", o.reference, a.unit_id as "unitId", u.number, a.since from (${parts}) a join esim.orders o on o.id = a.order_id left join esim.order_units u on u.id = a.unit_id
    order by a.since, o.reference, u.number, a.kind limit $4 offset $5`, [new Date(now.getTime() - 15 * minute), new Date(now.getTime() - 60 * minute), new Date(now.getTime() - day), limit, offset]);

/** Whether Stripe's events only come because we ask for them, which means that they are not sent to us. */
export const areEventsMissing = async (db: Db, now: Date): Promise<boolean> => (await db.one<{ isMissing: boolean }>(
  `select count(*) filter (where source = 'Read') > count(*) filter (where source = 'Webhook') as "isMissing" from esim.payment_events where received_at > $1`, [new Date(now.getTime() - day)]))!.isMissing;

export interface UnknownOrder { id: number; reference: string; sku: string | null; currency: string | null; cost: number | null; orderedAt: Date }
/** Orders at the supplier that none of ours made, and that nobody has explained. */
export const unknownOrders = (db: Db, limit: number): Promise<UnknownOrder[]> => db.query(
  `select u.id, u.reference, u.sku, u.currency, u.cost, u.ordered_at as "orderedAt" from esim.unknown_orders u
    where u.explained_at is null and not exists (select 1 from esim.supplier_orders s where s.account_id = u.account_id and s.reference = u.reference) order by u.ordered_at, u.id limit $1`, [limit]);

/** Asks others to look at an order. They find it among the problem cases too. */
export const escalate = ({ db, now }: Pick<Services, "db" | "now">, orderId: string, { id, reason, by }: { id: string; reason: string; by: string }): Promise<void> => db.transaction(async (tx) => {
  await tx.one("select id from esim.orders where id = $1 for update", [orderId]);
  if (await tx.one("select 1 from esim.escalations where id = $1", [id])) return;
  const at = now();
  // One that is open already has the new reason too.
  const caseId = await openCase(tx, at, { scope: "esim-order", key: [orderId], componentId: null, esimOrderId: orderId, category: "EsimOrder", reason: "esim_order_asked_for_help" }) ?? (await tx.one<{ caseId: string }>(
    `select x.case_id as "caseId" from esim.escalations x join booking.operational_cases c on c.id = x.case_id and c.resolved_at is null where x.order_id = $1 order by x.created_at desc limit 1`, [orderId]))!.caseId;
  await tx.run("insert into esim.escalations (id, order_id, case_id, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6)", [id, orderId, caseId, reason, by, at]);
  await addCaseEvent(tx, at, caseId, by, { action: "comment", note: reason });
});

export interface TimelineEntry { at: Date; number: number | null; what: string; detail: string | null; by: string | null }
/** Everything that happened to an order, the oldest first. It leaves out who the customer is, what installs an eSIM, and where a link went. */
export const timeline = (db: Db, orderId: string): Promise<TimelineEntry[]> => db.query(
  `select t.at, u.number, t.what, t.detail, t.by from (
     select e.created_at as at, null::uuid as unit_id, 'order_' || e.status as what, e.reason::text as detail, e.created_by::text as by, 1 as part, e.id::text as id from esim.order_events e where e.order_id = $1
     union all select p.created_at, null, 'payment_opened', p.currency || ' ' || round(p.amount_minor / 10::numeric ^ c.digits, c.digits), null, 2, p.id::text from esim.payments p join fx.currencies c on c.code = p.currency where p.order_id = $1
     union all select v.received_at, null, 'stripe_' || v.type, concat_ws(', ', v.status, v.error_code, case v.source when 'Read' then 'read by us' end), null, 3, v.id from esim.payment_events v join esim.payments p on p.provider_id = v.provider_id where p.order_id = $1
     union all select r.created_at, null, 'payment_checked', r.reason, r.created_by, 4, r.id::text from esim.payment_replays r join esim.payments p on p.id = r.payment_id where p.order_id = $1
     union all select m.created_at, null, 'stripe_balance_' || m.kind, m.currency || ' ' || round(m.amount, 2) || ', fee ' || round(m.fee, 2), null, 5, m.id from esim.stripe_movements m join esim.payments p on p.id = m.payment_id where p.order_id = $1
     union all select h.created_at, null, 'supplier_money_held', h.currency || ' ' || round(h.amount, 2), null, 6, '' from esim.fund_holds h where h.order_id = $1
     union all select h.ended_at, null, 'supplier_money_' || h.outcome, h.currency || ' ' || round(h.amount, 2), null, 7, '' from esim.fund_holds h where h.order_id = $1 and h.ended_at is not null
     union all select e.created_at, coalesce(e.esim_unit_id, e.earned_unit_id), 'points_' || e.kind, trim_scale(greatest(abs(e.pending), abs(e.available), abs(e.reserved)))::text, null, 8, lpad(e.id::text, 20, '0') from rewards.entries e
       join esim.order_units u on u.id = coalesce(e.esim_unit_id, e.earned_unit_id) where u.order_id = $1
     union all select s.started_at, s.unit_id, 'supplier_asked', s.sku, null, 9, s.id::text from esim.supplier_orders s join esim.order_units u on u.id = s.unit_id where u.order_id = $1
     union all select s.ended_at, s.unit_id, 'supplier_' || s.status, concat_ws(', ', s.reference, s.currency || ' ' || trim_scale(s.cost), s.failure), null, 10, s.id::text from esim.supplier_orders s join esim.order_units u on u.id = s.unit_id where u.order_id = $1 and s.ended_at is not null
     union all select f.ended_at, f.id, 'delivery_' || f.status, f.reason, null, 11, '' from esim.fulfilments f where f.order_id = $1 and f.ended_at is not null
     union all select a.created_at, a.unit_id, 'decision_' || a.action, a.reason, a.created_by, 12, a.id::text from esim.fulfilment_actions a join esim.order_units u on u.id = a.unit_id where u.order_id = $1
     union all select r.created_at, r.unit_id, 'refund_asked', concat_ws(', ', q.currency || ' ' || round(r.money_minor / 10::numeric ^ c.digits, c.digits), r.points || ' points', r.cause, r.reason), r.created_by, 13, r.id::text
       from esim.refunds r join esim.orders o on o.id = r.order_id join esim.quotes q on q.id = o.quote_id join fx.currencies c on c.code = q.currency where r.order_id = $1
     union all select r.ended_at, r.unit_id, 'refund_' || r.status, concat_ws(', ', r.provider_id, r.failure), null, 14, r.id::text from esim.refunds r where r.order_id = $1 and r.ended_at is not null
     union all select k.created_at, k.unit_id, 'supplier_credit', concat_ws(', ', k.currency || ' ' || trim_scale(k.amount), k.reference, k.reason), k.created_by, 15, k.id::text from esim.supplier_credits k join esim.order_units u on u.id = k.unit_id where u.order_id = $1
     union all select e.created_at, e.unit_id, 'installation_' || e.type, null, e.actor, 16, lpad(e.id::text, 20, '0') from esim.unit_events e join esim.order_units u on u.id = e.unit_id where u.order_id = $1
     union all select x.created_at, null, 'asked_for_help', x.reason, x.created_by, 17, x.id::text from esim.escalations x where x.order_id = $1
   ) t left join esim.order_units u on u.id = t.unit_id order by t.at, t.part, u.number, t.id`, [orderId]);
