import { endsOn } from "../booking/experience-trip.ts";
import { readCancellation } from "../booking/cancellations.ts";
import { pointsCheckCategory } from "../booking/cases.ts";
import { addOnsTotal, chargedFor, type Checkout, type Component, currentRevision, isPaid } from "../booking/checkout.ts";
import { isBooked, isStopped } from "../booking/customer-messages.ts";
import { loadCheckouts } from "../booking/store.ts";
import { isUnfinished } from "../booking/unfinished-cancellations.ts";
import type { Services } from "../lib/api.ts";
import { causeOf, type Db } from "../lib/db.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { parseBinding } from "../search/offers.ts";
import { countedOf, earningSettingsAt } from "./earning-settings.ts";
import { addEntry, awardOf } from "./ledger.ts";
import { isClosed, lockMember, wasMemberAt } from "./members.ts";
import { pointsFor } from "./points.ts";
import { isRunningAt, pointValueAt, ruleAt } from "./settings.ts";

// Gives points for paid bookings. It only reads bookings, and each one is worked on by itself, so nothing here can stop a booking or another's points.

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
/** Time for clocks and commits that lag, so that who was a member then can no longer change. */
const settledAfterMs = 10 * minute;
/** When a booking that was taken, and not finished, may be taken again. */
const againAfterMs = hour;
const atOnce = 50;
/** Most bookings are confirmed this soon after payment. The rest are looked for once an hour. */
const newForMs = 7 * day;
const fullLookEveryMs = hour;
/** A note this long past its time belongs to a booking that nothing looks for any more. */
const oldNoteMs = 3 * day;

type EarnServices = Pick<Services, "db" | "now" | "rewardsEnabled">;
export type AwardOutcome = "Earned" | "NotMember" | "NotRunning" | "NoRule" | "NoValue" | "NotAud" | "TooSmall" | "NoBreakdown";

/** Paid bookings without an award, as id and since, whose payment was opened by then. Group it by c.id. */
export const unjudgedSql = (openedBy: string): string => `select c.id, min(p.created_at) as since
   from booking.payment_attempts p join booking.component_bookings c on c.checkout_session_id = p.checkout_session_id
  where p.status in ('Authorised', 'Captured') and p.is_collected and p.created_at <= ${openedBy}
    and p.created_at >= (select min(created_at) from rewards.programme_changes where is_running)
    and c.status in ('Confirmed', 'Completed') and not exists (select 1 from rewards.awards a where a.component_booking_id = c.id)
    and not exists (select 1 from booking.checkout_sessions s join consumer.customers u on u.id = s.customer_id where s.id = c.checkout_session_id and u.status = 'Closed')`;

/** Judges each paid booking once: what it earns goes by the moment its payment was opened. */
export async function awardPoints({ db, now, rewardsEnabled }: EarnServices): Promise<void> {
  if (!rewardsEnabled) return;
  const at = now();
  const judge = async (openedFrom: Date, limit: number): Promise<{ taken: number; found: number }> => {
    const { ids, found } = await take(db, at, limit,
      `${unjudgedSql("$4")} and p.created_at >= $5 group by c.id`, [new Date(at.getTime() - settledAfterMs), openedFrom]);
    await each(db, ids, "points could not be awarded", async (tx, id) => {
      await award(tx, now, id);
      await letGo(tx, id);
    });
    return { taken: ids.length, found };
  };
  const left = atOnce - (await judge(new Date(at.getTime() - newForMs), atOnce)).taken;
  // Another Worker's clock may have been ahead.
  if (await db.one("select 1 from rewards.full_looks where at > $1 and at <= $2", [new Date(at.getTime() - fullLookEveryMs), at])) return;
  // Written last, and only when there was room for every booking, so that a look that fails, dies or is full is made again in the next run.
  // Bookings found and left to another run count too: they may have filled the places of others.
  if ((await judge(new Date(0), left)).found < left) {
    await db.run("insert into rewards.full_looks (at) values ($1) on conflict (is_only) do update set at = excluded.at", [at]);
  }
}

/**
 * Takes the bookings that waited longest, of those that `candidates` finds as id and since. The note is saved first, so that one that
 * fails, or a run that dies, keeps nobody else waiting. Overlapping runs never take the same one, so `found` can be more than were taken.
 */
const take = async (db: Db, now: Date, limit: number, candidates: string, values: unknown[] = []): Promise<{ ids: string[]; found: number }> => (await db.one<{ ids: string[]; found: number }>(
  `with found as (
     select f.id, f.since from (${candidates}) f
      where not exists (select 1 from rewards.looks o where o.component_booking_id = f.id and o.next_at > $1) order by f.since, f.id limit $3
   ), taken as (
     insert into rewards.looks as l (component_booking_id, next_at) select id, $2::timestamptz from found order by id
     on conflict (component_booking_id) do update set next_at = excluded.next_at where l.next_at <= $1 returning component_booking_id as id
   )
   select (select count(*) from found) as found, coalesce(array_agg(id::text order by since, id), '{}') as ids from found join taken using (id)`,
  [now, new Date(now.getTime() + againAfterMs), limit, ...values]))!;
const letGo = (tx: Db, componentId: string) => tx.run("delete from rewards.looks where component_booking_id = $1", [componentId]);

/** Works on each booking in a transaction of its own. */
async function each(db: Db, componentIds: readonly string[], failure: string, work: (tx: Db, componentId: string) => Promise<void>): Promise<void> {
  for (const componentId of componentIds) {
    await db.transaction((tx) => work(tx, componentId)).catch((error: unknown) =>
      console.error(JSON.stringify({ message: failure, componentId, ...causeOf(error) })));
  }
}

/** Reads a booking once its customer's points are locked, so that it is as it stands now. Null when the account is closed, and its points stay as they are. */
async function lockBooking(tx: Db, componentId: string): Promise<{ checkout: Checkout; component: Component } | null> {
  const { customerId } = (await tx.one<{ customerId: string }>(
    `select s.customer_id as "customerId" from booking.checkout_sessions s join booking.component_bookings c on c.checkout_session_id = s.id where c.id = $1`, [componentId]))!;
  await lockMember(tx, customerId);
  if (await isClosed(tx, customerId)) return null;
  const [checkout] = await loadCheckouts(tx, "join booking.component_bookings c on c.checkout_session_id = s.id where c.id = $1", [componentId]);
  return { checkout: checkout!, component: checkout!.components.find(({ id }) => id === componentId)! };
}

async function award(tx: Db, now: () => Date, componentId: string): Promise<void> {
  const booking = await lockBooking(tx, componentId);
  if (!booking) return;
  const { checkout, component } = booking;
  // Nothing is set for these, so they earn nothing.
  const { product } = component;
  if (product === "Experience") return;
  const payment = checkout.payments.findLast((item) => isPaid(item) && item.isCollected);
  if (!payment || !isBooked(component.status)) return;
  const { customerId } = checkout;
  const at = new Date(payment.createdAt);
  const provider = parseBinding(component.providerBinding)?.provider ?? "";
  const rule = await ruleAt(tx, product, provider, at);
  const settings = await earningSettingsAt(tx, product, provider, at);
  const value = await pointValueAt(tx, at);
  // An eSIM or a voucher sold with a stay earns nothing.
  const { minimumTotal, breakdown = null, facts } = currentRevision(checkout).components.find(({ offerId }) => offerId === component.offerId)!;
  const addOns = toCents(addOnsTotal(facts));
  const [price, paid] = [minimumTotal, chargedFor(checkout, componentId)].map((amount) => fromCents(toCents(amount) - addOns)) as [number, number];
  const discount = fromCents(toCents(price) - toCents(paid));
  const [coupon, pointsValue] = currentRevision(checkout).points === null ? [discount, 0] : [0, discount];
  let points = 0;
  let counted: number | null = null;
  let outcome: AwardOutcome;
  if (!(await wasMemberAt(tx, customerId, at))) outcome = "NotMember";
  else if (!(await isRunningAt(tx, at))) outcome = "NotRunning";
  else if (!rule || rule.percentage === 0) outcome = "NoRule";
  else if (!value) outcome = "NoValue";
  else if (payment.currency !== "AUD") outcome = "NotAud";
  else {
    counted = countedOf(settings, price, breakdown, coupon, pointsValue);
    points = pointsFor(counted ?? 0, rule.percentage, value.pointsPerAud, rule.maximumPoints, settings.rounding);
    outcome = counted === null ? "NoBreakdown" : points > 0 ? "Earned" : "TooSmall";
  }
  const createdAt = now();
  const saved = await tx.one<{ id: number }>(
    `insert into rewards.awards (component_booking_id, customer_id, outcome, rule_id, value_id, settings_id, price, taxes, fees, coupon, points_value, paid, counted, points, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (component_booking_id) do nothing returning id`,
    [componentId, customerId, outcome, rule?.id ?? null, value?.id ?? null, settings.id, price, breakdown?.taxes ?? null, breakdown?.fees ?? null, coupon, pointsValue, paid, counted, points, createdAt]);
  if (!saved || points === 0) return;
  await addEntry(tx, { customerId, kind: "Pending", pending: points, awardId: saved.id, componentBookingId: componentId, dedupeKey: `award:${saved.id}`, createdAt });
  await tx.run("insert into rewards.due_awards (award_id, due_at) values ($1, $2)", [saved.id, nextLook(endOfTrip(checkout, componentId), createdAt)]);
}

/** Noon UTC, when the whole day after the last day of the trip is over everywhere, also in Honolulu. NaN, which no time reaches, when that is not known or not a date. */
export const availableAt = (end: string | null): number => (end === null ? NaN : Date.parse(end) + 2 * day + 12 * hour);
/** At least daily, because dates can move. */
const nextLook = (end: string | null, now: Date): Date => {
  const [available, tomorrow] = [availableAt(end), now.getTime() + day];
  return new Date(available < tomorrow ? available : tomorrow);
};

/** Takes points back when a booking has stopped, and makes the others available after the trip. It goes on while the programme is paused or switched off. */
export async function settlePoints({ db, now }: Pick<Services, "db" | "now">): Promise<void> {
  const at = now();
  const { ids: stopped } = await take(db, at, atOnce,
    `select c.id, a.created_at as since from booking.component_bookings c join rewards.awards a on a.component_booking_id = c.id
       join consumer.customers u on u.id = a.customer_id and u.status <> 'Closed'
      where c.status in ('Cancelled', 'Failed', 'RefundRequired')
        and (exists (select 1 from rewards.due_awards d where d.award_id = a.id)
          or (select sum(e.pending) <> 0 or sum(e.available) <> 0 from rewards.entries e where e.award_id = a.id))`);
  await each(db, stopped, "points could not be reversed", async (tx, id) => {
    await reverse(tx, now, id);
    await letGo(tx, id);
  });
  // Each look is moved on first, so that a booking that fails or is held keeps nobody else waiting.
  const due = await db.query<{ id: string }>(
    `with due as materialized (select award_id from rewards.due_awards where due_at <= $1 order by due_at, award_id limit $3 for update skip locked)
     update rewards.due_awards r set due_at = $2 from due join rewards.awards a on a.id = due.award_id where r.award_id = due.award_id
      returning a.component_booking_id as id`, [at, new Date(at.getTime() + againAfterMs), atOnce]);
  await each(db, due.map(({ id }) => id), "points could not be made available", (tx, id) => makeAvailable(tx, now, id));
  await db.run("delete from rewards.looks where component_booking_id in (select component_booking_id from rewards.looks where next_at < $1 for update skip locked)",
    [new Date(at.getTime() - oldNoteMs)]);
}

const forget = (tx: Db, awardId: number) => tx.run("delete from rewards.due_awards where award_id = $1", [awardId]);

async function makeAvailable(tx: Db, now: () => Date, componentId: string): Promise<void> {
  const booking = await lockBooking(tx, componentId);
  const { id: awardId, pending } = (await awardOf(tx, componentId))!;
  if (!booking) {
    await forget(tx, awardId);
    return;
  }
  const { checkout, component } = booking;
  const createdAt = now();
  const end = endOfTrip(checkout, componentId);
  const isOver = createdAt.getTime() >= availableAt(end);
  if (!isOver || !isBooked(component.status) || await hasOpenCase(tx, checkout, componentId) || isUnfinished(component.status, await readCancellation(tx, componentId))) {
    // Once the trip is over there is no date to wait for, so it is looked at daily.
    await tx.run("update rewards.due_awards set due_at = $2 where award_id = $1", [awardId, nextLook(isOver ? null : end, createdAt)]);
    return;
  }
  // Another run may have been first, or staff took it all.
  if (pending !== 0) {
    await addEntry(tx, {
      customerId: checkout.customerId, kind: "Available", pending: -pending, available: pending, awardId, componentBookingId: componentId, dedupeKey: `release:${awardId}`, createdAt,
    });
  }
  await forget(tx, awardId);
}

/** Takes back all the award holds, and again if staff gave it points since: a booking that comes back to life gets none by itself. */
async function reverse(tx: Db, now: () => Date, componentId: string): Promise<void> {
  const booking = await lockBooking(tx, componentId);
  if (!booking || !isStopped(booking.component.status)) return;
  const { checkout } = booking;
  const { id: awardId, pending, available, newestEntryId } = (await awardOf(tx, componentId))!;
  // Another run may have been first.
  if (pending !== 0 || available !== 0) {
    await addEntry(tx, {
      customerId: checkout.customerId, kind: "Reversed", pending: -pending, available: -available, awardId, componentBookingId: componentId,
      dedupeKey: `reversal:${awardId}:${newestEntryId}`, createdAt: now(),
    });
  }
  await forget(tx, awardId);
}

/** Whether staff still have a problem to solve with this booking, or with its checkout as a whole. */
export const hasOpenCase = async (tx: Db, { recoveryCases }: Checkout, componentId: string): Promise<boolean> =>
  recoveryCases.some((item) => !item.resolvedAt && (item.componentBookingId === null || item.componentBookingId === componentId))
  || await tx.one("select 1 from booking.operational_cases where component_booking_id = $1 and resolved_at is null and category <> $2", [componentId, pointsCheckCategory]) !== undefined;

/** The local date a booking's trip ends, as the supplier last described it, or else as it was booked. Null when neither says. */
export const endOfTrip = (checkout: Checkout, componentId: string): string | null => {
  const latest = checkout.trips.find((trip) => trip.componentId === componentId)?.latest;
  const { offerId } = checkout.components.find(({ id }) => id === componentId)!;
  const booked = currentRevision(checkout).components.find((item) => item.offerId === offerId)?.facts;
  if (booked?.product === "Experience") return endsOn(latest?.experience ?? booked);
  return latest?.hotel?.checkOut ?? lastDay(latest?.flights.map(({ scheduledArrival }) => scheduledArrival))
    ?? (booked?.product === "Hotel" ? booked.checkOut : lastDay(booked?.ways.flat().map(({ arrival }) => arrival)));
};

/** The local date of the last of these moments, which are written with their own offset. */
const lastDay = (moments: readonly string[] = []): string | null =>
  moments.toSorted((a, b) => Date.parse(a) - Date.parse(b)).at(-1)?.slice(0, 10) ?? null;
