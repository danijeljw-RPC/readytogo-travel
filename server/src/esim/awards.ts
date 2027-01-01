import type { Services } from "../lib/api.ts";
import { causeOf, type Db } from "../lib/db.ts";
import { digitsOf } from "../lib/currencies.ts";
import { countedOf, earningSettingsAt } from "../rewards/earning-settings.ts";
import { addPoints } from "../rewards/exact.ts";
import { addEntry } from "../rewards/ledger.ts";
import { isClosed, lockMember, wasMemberAt } from "../rewards/members.ts";
import { pointsFor } from "../rewards/points.ts";
import { isRunningAt, pointValueAt, ruleAt } from "../rewards/settings.ts";
import { ESIM_GO } from "./esim-go.ts";
import { share } from "./points.ts";

// Gives points for the money that was paid for eSIMs. The buyer earns them, whoever uses the eSIM. What points paid for never earns any.

const minute = 60_000;
const day = 24 * 60 * minute;
/** Time for clocks and commits that lag, so that who was a member then can no longer change. */
const settledAfterMs = 10 * minute;
/** Until then an eSIM is likely to be refunded, if it is at all. */
export const availableAfterMs = 30 * day;
const atOnce = 50;

export type EsimAwardOutcome = "Earned" | "NotMember" | "NotRunning" | "NoRule" | "NoValue" | "TooSmall" | "NoBreakdown";
type AwardServices = Pick<Services, "db" | "now" | "rewardsEnabled">;

export async function awardEsims(services: AwardServices): Promise<void> {
  const { db, now, rewardsEnabled } = services;
  const at = now();
  // Points that were earned already go on while the programme is switched off.
  if (rewardsEnabled) {
    await each(await db.query(
      `select o.id from esim.orders o join consumer.customers c on c.id = o.customer_id and c.status <> 'Closed'
        where o.status = 'Paid' and o.created_at <= $1 and not exists (select 1 from rewards.esim_awards a where a.order_id = o.id) order by o.created_at, o.id limit ${atOnce}`, [new Date(at.getTime() - settledAfterMs)]),
    "an eSIM order could not be judged for points", (id) => judge(services, id));
  }
  await each(await db.query(
    `select u.unit_id as id from rewards.esim_award_units u join rewards.esim_awards a on a.id = u.award_id join esim.fulfilments f on f.id = u.unit_id and f.status = 'Delivered'
       join consumer.customers c on c.id = a.customer_id and c.status <> 'Closed'
      where u.points > 0 and not exists (select 1 from rewards.entries e where e.earned_unit_id = u.unit_id) order by f.ended_at, u.unit_id limit ${atOnce}`),
  "points of an eSIM could not be given", (id) => give(services, id));
  // Moved on first, so that one that fails keeps nobody else waiting.
  await each(await db.query(
    `with due as materialized (select unit_id from rewards.due_esim_awards where due_at <= $1 order by due_at, unit_id limit ${atOnce} for update skip locked)
     update rewards.due_esim_awards d set due_at = $2 from due where d.unit_id = due.unit_id returning d.unit_id as id`, [at, new Date(at.getTime() + day)]),
  "points of an eSIM could not be made available", (id) => release(services, id));
}
async function each(found: { id: string }[], failure: string, work: (id: string) => Promise<void>): Promise<void> {
  for (const { id } of found) {
    await work(id).catch((error: unknown) => console.error(JSON.stringify({ message: failure, id, ...causeOf(error) })));
  }
}

/** Decides once what an order earns, by the rules and the exchange rate of its quote. */
const judge = ({ db, now }: AwardServices, orderId: string): Promise<void> => db.transaction(async (tx) => {
  const { customerId, orderedAt, quotedAt, currency, rate } = (await tx.one<{ customerId: string; orderedAt: Date; quotedAt: Date; currency: string; rate: string }>(
    `select o.customer_id as "customerId", o.created_at as "orderedAt", q.created_at as "quotedAt", q.currency, q.aud_rate::text as rate from esim.orders o join esim.quotes q on q.id = o.quote_id where o.id = $1`, [orderId]))!;
  await lockMember(tx, customerId);
  if (await isClosed(tx, customerId) || await tx.one("select 1 from rewards.esim_awards where order_id = $1", [orderId])) return;
  const units = await tx.query<{ id: string; money: number }>("select id, money_minor as money from esim.order_units where order_id = $1 order by number", [orderId]);
  const { paid } = (await tx.one<{ paid: number }>("select round($1::bigint * power(10::numeric, -$2::integer) * $3::numeric, 2) as paid", [units.reduce((sum, { money }) => sum + money, 0), digitsOf(currency), rate]))!;
  const rule = await ruleAt(tx, "Esim", ESIM_GO, quotedAt);
  const value = await pointValueAt(tx, quotedAt);
  const settings = await earningSettingsAt(tx, "Esim", ESIM_GO, quotedAt);
  let [points, counted, outcome]: [number, number | null, EsimAwardOutcome] = [0, null, "TooSmall"];
  if (!(await wasMemberAt(tx, customerId, orderedAt))) outcome = "NotMember";
  else if (!(await isRunningAt(tx, quotedAt))) outcome = "NotRunning";
  else if (!rule || rule.percentage === 0) outcome = "NoRule";
  else if (!value) outcome = "NoValue";
  else {
    // Our prices do not say which part of them is tax.
    counted = countedOf(settings, paid, null, 0);
    points = pointsFor(counted ?? 0, rule.percentage, value.pointsPerAud, rule.maximumPoints, settings.rounding);
    outcome = counted === null ? "NoBreakdown" : points > 0 ? "Earned" : "TooSmall";
  }
  const { id } = (await tx.one<{ id: number }>(
    `insert into rewards.esim_awards (order_id, customer_id, outcome, rule_id, value_id, settings_id, paid_aud, counted, points, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
    [orderId, customerId, outcome, rule?.id ?? null, value?.id ?? null, settings.id, paid, counted, points, now()]))!;
  const scale = scaleOf(points);
  const shares = share(Math.round(points * scale), units.map(({ money }) => money)).map((part) => part / scale);
  await tx.run("insert into rewards.esim_award_units (unit_id, award_id, points) select u.id, $1, u.points from jsonb_to_recordset($2::jsonb) as u (id uuid, points numeric)",
    [id, JSON.stringify(units.map((unit, index) => ({ id: unit.id, points: shares[index] })))]);
});
/** Whole points are shared out as whole ones, and others as thousandths. */
const scaleOf = (points: number): number => (Number.isInteger(points) ? 1 : 1000);

const customerOf = async (tx: Db, unitId: string): Promise<{ customerId: string; points: number }> => (await tx.one<{ customerId: string; points: number }>(
  `select a.customer_id as "customerId", u.points from rewards.esim_award_units u join rewards.esim_awards a on a.id = u.award_id where u.unit_id = $1`, [unitId]))!;
const give = ({ db, now }: AwardServices, unitId: string): Promise<void> => db.transaction(async (tx) => {
  const { customerId, points } = await customerOf(tx, unitId);
  await lockMember(tx, customerId);
  if (await isClosed(tx, customerId)) return;
  const at = now();
  if (await addEntry(tx, { customerId, kind: "Pending", pending: points, earnedUnitId: unitId, dedupeKey: `esim:${unitId}:earned`, createdAt: at }) === null) return;
  await tx.run("insert into rewards.due_esim_awards (unit_id, due_at) select id, ended_at + $2 * interval '1 millisecond' from esim.fulfilments where id = $1", [unitId, availableAfterMs]);
  // Some of the money may have gone back first.
  await reverseEarned(tx, unitId, at);
});

const heldBy = async (tx: Db, unitId: string): Promise<{ pending: number; available: number }> => (await tx.one<{ pending: number; available: number }>(
  "select coalesce(sum(pending), 0) as pending, coalesce(sum(available), 0) as available from rewards.entries where earned_unit_id = $1", [unitId]))!;
/** Entries so far, which makes the key of the next one its own. The member is locked. */
const countOf = async (tx: Db, unitId: string): Promise<number> => (await tx.one<{ count: number }>("select count(*) as count from rewards.entries where earned_unit_id = $1", [unitId]))!.count;
const release = ({ db, now }: AwardServices, unitId: string): Promise<void> => db.transaction(async (tx) => {
  const { customerId } = await customerOf(tx, unitId);
  await lockMember(tx, customerId);
  if (!(await isClosed(tx, customerId))) {
    // Money that is disputed, or went back in a way that nobody has written down here yet, may still take the points with it.
    if (await tx.one("select 1 from esim.order_units where id = $1 and not esim.payment_is_sound(order_id)", [unitId])) return;
    const { pending } = await heldBy(tx, unitId);
    if (pending !== 0) await addEntry(tx, { customerId, kind: "Available", pending: -pending, available: pending, earnedUnitId: unitId, dedupeKey: `esim:${unitId}:available`, createdAt: now() });
  }
  await tx.run("delete from rewards.due_esim_awards where unit_id = $1", [unitId]);
});

/**
 * Takes back what an eSIM earned on money that went back to the customer, counting all that has gone back for it so far. So calling it again changes nothing.
 * Points that were spent meanwhile leave the balance below zero, as they do for hotels.
 */
export async function reverseEarned(tx: Db, unitId: string, at: Date): Promise<number> {
  const unit = await tx.one<{ customerId: string; points: number; paidMinor: number; refundedMinor: number }>(
    `select a.customer_id as "customerId", u.points, o.money_minor as "paidMinor",
            (select coalesce(sum(r.money_minor), 0) from esim.refunds r where r.unit_id = u.unit_id and r.status = 'Succeeded') as "refundedMinor" from rewards.esim_award_units u join rewards.esim_awards a on a.id = u.award_id join esim.order_units o on o.id = u.unit_id where u.unit_id = $1`, [unitId]);
  if (!unit || unit.points === 0) return 0;
  const { customerId, points, paidMinor, refundedMinor } = unit;
  await lockMember(tx, customerId);
  if (await isClosed(tx, customerId) || !(await tx.one("select 1 from rewards.entries where earned_unit_id = $1", [unitId]))) return 0;
  const scale = scaleOf(points);
  const [kept] = share(Math.round(points * scale), [paidMinor - refundedMinor, refundedMinor]);
  const { pending, available } = await heldBy(tx, unitId);
  const back = addPoints(pending, available, -kept! / scale);
  if (back <= 0) return 0;
  const ofPending = Math.min(back, pending);
  await addEntry(tx, { customerId, kind: "Reversed", pending: -ofPending, available: addPoints(ofPending, -back), earnedUnitId: unitId, dedupeKey: `esim:${unitId}:refunded:${refundedMinor}:${await countOf(tx, unitId)}`, createdAt: at });
  return back;
}
