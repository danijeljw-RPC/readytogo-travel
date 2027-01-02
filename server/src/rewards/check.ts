import type { CancellationRequest } from "../booking/cancellations.ts";
import { caseKey, openCase, pointsCheckCategory as category } from "../booking/cases.ts";
import type { Checkout, ComponentStatus } from "../booking/checkout.ts";
import { isBooked, isStopped } from "../booking/customer-messages.ts";
import { loadCheckouts } from "../booking/store.ts";
import { isUnfinished } from "../booking/unfinished-cancellations.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { availableAfterMs } from "../esim/awards.ts";
import { availableAt, endOfTrip, hasOpenCase, unjudgedSql } from "./earn.ts";

// Compares awards with their entries, and bookings with their awards, once a day. It changes no points: what does not fit goes to staff.

const day = 24 * 60 * 60_000;
const atOnce = 50;
/** The jobs that give, release and take back points run every minute, and try again every hour. What is still wrong by then stays wrong. */
const settledAfterMs = day;
const lateReleaseMs = 3 * day;
/** Staff may close a case before the points are corrected. */
const reportAgainMs = 7 * day;

interface HeldAward {
  id: number; componentId: string; checkoutId: string; points: number; createdAt: Date; status: ComponentStatus; updatedAt: Date; request: CancellationRequest | null;
  pending: number; available: number; given: number; isWaiting: boolean;
}

/** Looks at the next awards of today's round. Runs may overlap: one of them does the work. */
export async function checkAwards({ db, now, rewardsEnabled }: Pick<Services, "db" | "now" | "rewardsEnabled">): Promise<void> {
  const at = now();
  await db.transaction(async (tx) => {
    const isFirst = await tx.run("insert into rewards.award_checks (started_at) values ($1) on conflict do nothing", [at]) > 0;
    const round = await tx.one<{ startedAt: Date; last: number | null }>(
      `select started_at as "startedAt", last_award_id as last from rewards.award_checks for update skip locked`);
    if (!round || (round.last === null && at.getTime() - round.startedAt.getTime() < day)) return;
    const isNew = isFirst || round.last === null;
    if (isNew && rewardsEnabled) await findUnjudged(tx, at);
    if (isNew) await checkEsimPoints(tx, at);
    const awards = await nextAwards(tx, round.last ?? 0);
    const checkouts = await loadCheckouts(tx, "where s.id = any($1::uuid[])", [awards.map(({ checkoutId }) => checkoutId)]);
    for (const award of awards) {
      const reason = await problemOf(tx, award, checkouts.find(({ id }) => id === award.checkoutId)!, at);
      if (reason) await report(tx, at, award.componentId, reason);
    }
    await tx.run("update rewards.award_checks set started_at = $1, last_award_id = $2",
      [isNew ? at : round.startedAt, awards.length < atOnce ? null : awards.at(-1)!.id]);
  });
}

/** Awards that still hold something they may not, or whose points were never written down. The points of a closed account stay as they are. */
const nextAwards = (tx: Db, after: number) => tx.query<HeldAward>(
  `select a.id, a.component_booking_id as "componentId", c.checkout_session_id as "checkoutId", a.points, a.created_at as "createdAt",
          c.status, c.updated_at as "updatedAt", c.cancellation_request as request, h.pending, h.available, h.given,
          exists (select 1 from rewards.due_awards d where d.award_id = a.id) as "isWaiting"
     from rewards.awards a
     join booking.component_bookings c on c.id = a.component_booking_id
     join consumer.customers u on u.id = a.customer_id and u.status <> 'Closed'
     cross join lateral (select coalesce(sum(e.pending), 0) as pending, coalesce(sum(e.available), 0) as available,
                                coalesce(sum(e.pending) filter (where e.kind = 'Pending'), 0) as given
                           from rewards.entries e where e.award_id = a.id) h
    where a.id > $1 and (h.pending <> 0 or h.given <> a.points or (h.available <> 0 and c.status in ('Cancelled', 'Failed', 'RefundRequired')))
    order by a.id limit ${atOnce}`, [after]);

async function problemOf(tx: Db, award: HeldAward, checkout: Checkout, now: Date): Promise<string | null> {
  const { componentId, status, pending, available } = award;
  const isOld = (since: Date, ms = settledAfterMs) => now.getTime() - since.getTime() >= ms;
  if (award.given !== award.points) return "points_do_not_match_award";
  if (isStopped(status)) return (pending !== 0 || available !== 0) && isOld(award.updatedAt) ? "points_left_on_ended_booking" : null;
  if (pending === 0 || !isBooked(status) || !isOld(award.createdAt)) return null;
  const releasedAt = availableAt(endOfTrip(checkout, componentId));
  const reason = Number.isNaN(releasedAt) ? "trip_end_unknown_for_points"
    : award.isWaiting && !isOld(new Date(releasedAt), lateReleaseMs) ? null : "points_pending_after_trip";
  // Staff already have the others.
  return reason === null || isUnfinished(status, award.request) || await hasOpenCase(tx, checkout, componentId) ? null : reason;
}

/** Paid bookings that a look through all payments has passed over, which only happens when they cannot be judged. */
async function findUnjudged(tx: Db, now: Date): Promise<void> {
  const reason = "booking_not_judged_for_points";
  const found = await tx.query<{ id: string }>(
    `${unjudgedSql("$1")} and c.updated_at <= $1 and exists (select 1 from rewards.full_looks f where f.at >= greatest(p.created_at, c.updated_at) + interval '1 day')
        and not exists (select 1 from booking.operational_cases o where o.component_booking_id = c.id and o.category = $2 and o.reason = $3 and (o.resolved_at is null or o.resolved_at > $4))
      group by c.id order by min(p.created_at), c.id limit ${atOnce}`,
    [new Date(now.getTime() - settledAfterMs), category, reason, new Date(now.getTime() - reportAgainMs)]);
  for (const { id } of found) await report(tx, now, id, reason);
}

/** The same for eSIMs: what one earned against its delivery and its refunds, and what it has to give back. */
async function checkEsimPoints(tx: Db, now: Date): Promise<void> {
  const found = await tx.query<{ id: string; orderId: string; reason: string }>(
    `select * from (
       select u.id, u.order_id as "orderId", case
           when e.given = 0 and f.ended_at < $1 then 'esim_points_not_given'
           when e.held > 0 and r.money = u.money_minor then 'esim_points_left_after_refund'
           when e.pending > 0 and f.ended_at + $2 * interval '1 millisecond' < $3 and esim.payment_is_sound(u.order_id) then 'esim_points_pending_too_long'
         end as reason
         from rewards.esim_award_units w join esim.order_units u on u.id = w.unit_id join esim.fulfilments f on f.id = u.id and f.status = 'Delivered'
         join rewards.esim_awards a on a.id = w.award_id join consumer.customers c on c.id = a.customer_id and c.status <> 'Closed'
         cross join lateral (select count(*) as given, coalesce(sum(pending), 0) as pending, coalesce(sum(pending + available), 0) as held from rewards.entries where earned_unit_id = u.id) e
         cross join lateral (select coalesce(sum(money_minor), 0) as money from esim.refunds where unit_id = u.id and status = 'Succeeded') r
        where w.points > 0
       union all
       select r.unit_id, r.order_id, 'esim_points_not_returned' from esim.refunds r join esim.orders o on o.id = r.order_id join consumer.customers c on c.id = o.customer_id and c.status <> 'Closed'
        where r.status = 'Succeeded' and r.points > 0
        group by r.unit_id, r.order_id having sum(r.points) > (select coalesce(sum(e.available), 0) from rewards.entries e where e.esim_unit_id = r.unit_id and e.kind = 'Returned')
     ) x where reason is not null order by id limit 500`,
    [new Date(now.getTime() - settledAfterMs), availableAfterMs + lateReleaseMs, now]);
  for (const { id, orderId, reason } of found) {
    const problem = { scope: "esim-points-check", key: [id], componentId: null, esimOrderId: orderId, category, reason };
    if (!(await tx.one("select 1 from booking.operational_cases where dedupe_key = $1 and resolved_at > $2", [caseKey(problem), new Date(now.getTime() - reportAgainMs)]))) await openCase(tx, now, problem);
  }
}

async function report(tx: Db, now: Date, componentId: string, reason: string): Promise<void> {
  const isKnown = await tx.one("select 1 from booking.operational_cases where component_booking_id = $1 and category = $2 and reason = $3 and resolved_at > $4",
    [componentId, category, reason, new Date(now.getTime() - reportAgainMs)]);
  if (!isKnown) await openCase(tx, now, { scope: "points-check", key: [componentId], componentId, category, reason });
}
