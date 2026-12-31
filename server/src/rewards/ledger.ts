import type { ComponentStatus } from "../booking/checkout.ts";
import { titleOf } from "../booking/contracts.ts";
import { isStopped } from "../booking/customer-messages.ts";
import { loadCheckouts } from "../booking/store.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { lockMember } from "./members.ts";
import { textProblem } from "./settings.ts";

export interface Balance { available: number; pending: number; reserved: number }
/** Points a payout holds are `Reserved`, and then `Released` or `Redeemed`. */
export type EntryKind = "Pending" | "Available" | "Reversed" | "Adjusted" | "Reserved" | "Released" | "Redeemed";
export interface Entry {
  customerId: string;
  kind: EntryKind;
  /** What it adds to, or takes from, each part of the balance. */
  pending?: number;
  available?: number;
  reserved?: number;
  awardId?: number;
  /** For the kinds of a payout, and only those. */
  payoutId?: string;
  componentBookingId?: string | null;
  reason?: string;
  actorSubject?: string;
  /** Names the thing that happened, so that recording it twice changes nothing. */
  dedupeKey: string;
  createdAt: Date;
}
export interface Activity {
  /** The entry's number among the customer's own, not its ID. */
  id: number;
  kind: EntryKind;
  points: number;
  createdAt: Date;
  booking: { checkoutId: string; title: string } | null;
}
export interface Adjustment { customerId: string; points: number; reason: string; componentBookingId: string | null }
export type AdjustResult = { ok: true; id: number } | { ok: false; code: string };

export const balanceOf = async (db: Db, customerId: string): Promise<Balance> => {
  const balance = (await db.one<Balance>(
    `select coalesce(sum(available), 0) as available, coalesce(sum(pending), 0) as pending, coalesce(sum(reserved), 0) as reserved
       from rewards.entries where customer_id = $1`, [customerId]))!;
  if (!Object.values(balance).every(Number.isSafeInteger)) throw new RangeError("not a whole number of points");
  return balance;
};

const payoutKinds: readonly EntryKind[] = ["Reserved", "Released", "Redeemed"];

/**
 * Adds an entry in the caller's transaction and returns its ID, or null when it was there already. Whether the available balance allows it
 * is for the caller to say. Held points never go below zero.
 */
export const addEntry = async (tx: Db, entry: Entry): Promise<number | null> => {
  const { customerId, kind, pending = 0, available = 0, reserved = 0, awardId = null, payoutId = null, componentBookingId = null, reason = null, actorSubject = null, dedupeKey, createdAt } = entry;
  const parts = [pending, available, reserved];
  if (!parts.every(Number.isSafeInteger) || parts.every((part) => part === 0)) throw new RangeError("not a change in points");
  if (payoutKinds.includes(kind) !== (payoutId !== null)) throw new Error(`a ${kind} entry ${payoutId ? "is not for" : "needs"} a payout`);
  if (!(await lockMember(tx, customerId))) throw new Error(`customer ${customerId} never joined the points programme`);
  if (reserved < 0 && (await balanceOf(tx, customerId)).reserved + reserved < 0) {
    if (await tx.one("select 1 from rewards.entries where dedupe_key = $1", [dedupeKey])) return null;
    throw new RangeError("more points than are held");
  }
  // The lock makes entries of one customer take turns, so no two get the same number.
  return (await tx.one<{ id: number }>(
    `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, award_id, payout_id, component_booking_id, reason, actor_subject, dedupe_key, created_at)
     values ($1, (select coalesce(max(number), 0) + 1 from rewards.entries where customer_id = $1), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (dedupe_key) do nothing returning id`,
    [customerId, kind, pending, available, reserved, awardId, payoutId, componentBookingId, reason, actorSubject, dedupeKey, createdAt]))?.id ?? null;
};

/** A customer's entries as they may see them, newest first. `next` is where the following page starts, or null. */
export const activityOf = async (db: Db, customerId: string, before: number | null, limit: number): Promise<{ items: Activity[]; next: number | null }> => {
  const rows = await db.query<Omit<Activity, "booking"> & { componentId: string | null; checkoutId: string | null }>(
    `select e.number as id, e.kind, case when e.kind = 'Pending' then e.pending when e.kind in ('Reversed', 'Adjusted') then e.pending + e.available else e.available end as points,
            e.created_at as "createdAt", s.id as "checkoutId", e.component_booking_id as "componentId"
       from rewards.entries e
       left join booking.component_bookings c on c.id = e.component_booking_id
       left join booking.checkout_sessions s on s.id = c.checkout_session_id and s.customer_id = e.customer_id
      where e.customer_id = $1 and ($2::bigint is null or e.number < $2) order by e.number desc limit $3`, [customerId, before, limit + 1]);
  const page = rows.slice(0, limit);
  const checkouts = await loadCheckouts(db, "where s.id = any($1::uuid[])", [page.flatMap(({ checkoutId }) => checkoutId ?? [])]);
  const items = page.map(({ componentId, checkoutId, ...entry }) => {
    const checkout = checkouts.find(({ id }) => id === checkoutId);
    return { ...entry, booking: checkout ? { checkoutId: checkout.id, title: titleOf(checkout, componentId!) } : null };
  });
  return { items, next: rows.length > limit ? items.at(-1)!.id : null };
};

const greatestAdjustment = 1_000_000;

export interface HeldAward {
  id: number;
  /** What its own entries still hold. */
  pending: number;
  available: number;
  /** Whether its points still have to become available. */
  isWaiting: boolean;
  /** Null when it earned nothing and nobody corrected it. */
  newestEntryId: number | null;
}
/** The award of a booking, or undefined when it was not judged. Lock the member first to act on it. */
export const awardOf = (db: Db, componentId: string): Promise<HeldAward | undefined> => db.one<HeldAward>(
  `select a.id, coalesce(sum(e.pending), 0) as pending, coalesce(sum(e.available), 0) as available, max(e.id) as "newestEntryId",
          exists (select 1 from rewards.due_awards d where d.award_id = a.id) as "isWaiting"
     from rewards.awards a left join rewards.entries e on e.award_id = a.id where a.component_booking_id = $1 group by a.id`, [componentId]);

export interface AdjustmentPlan { awardId: number | null; before: Balance; pending: number; available: number }
/**
 * What an adjustment would change as things stand, or why it cannot be made. The staff pages ask the same before a preview.
 * One that names a booking belongs to the booking's award, and goes back with it.
 */
export const planAdjustment = async (
  db: Db, staffSubject: string, { customerId, points, reason, componentBookingId }: Adjustment,
): Promise<{ ok: true; plan: AdjustmentPlan } | { ok: false; code: string }> => {
  const member = isUuid(customerId) ? await db.one<{ subject: string }>(
    "select c.subject from rewards.members m join consumer.customers c on c.id = m.customer_id where m.customer_id = $1", [customerId]) : undefined;
  if (!member) return refused("rewards_member_not_found");
  if (member.subject === staffSubject) return refused("rewards_own_points");
  if (!Number.isInteger(points) || points === 0 || Math.abs(points) > greatestAdjustment) return refused("rewards_points_invalid");
  const problem = textProblem("reason", reason, 500);
  if (problem) return refused(problem);
  const status = componentBookingId === null ? null : await statusOf(db, customerId, componentBookingId);
  if (status === undefined) return refused("rewards_booking_not_found");
  const award = componentBookingId === null ? null : await awardOf(db, componentBookingId);
  if (award === undefined || (status !== null && isStopped(status))) return refused("rewards_booking_not_adjustable");
  if (award && award.pending + award.available + points < 0) return refused("rewards_booking_points_too_low");
  const pending = award?.isWaiting ? Math.max(points, -award.pending) : 0;
  const available = points - pending;
  const before = await balanceOf(db, customerId);
  if (available < 0 && before.available + available < 0) return refused("rewards_balance_too_low");
  return { ok: true, plan: { awardId: award?.id ?? null, before, pending, available } };
};
const refused = (code: string) => ({ ok: false, code }) as const;

const adjustmentKey = (requestId: string): string => `adjustment:${requestId.toLowerCase()}`;
/** Whether a request ID already made an adjustment, whatever its values. */
export const isAdjusted = async (db: Db, requestId: string): Promise<boolean> =>
  await db.one("select 1 from rewards.entries where dedupe_key = $1", [adjustmentKey(requestId)]) !== undefined;

/** Staff give or take points. A request ID is used once: sending it again gets the first answer. */
export const adjust = async (
  { db, now }: Pick<Services, "db" | "now">, staffSubject: string, { points, reason, ...input }: Adjustment, requestId: string,
): Promise<AdjustResult> => {
  if (!isUuid(requestId)) return refused("rewards_request_invalid");
  const dedupeKey = adjustmentKey(requestId);
  const customerId = input.customerId.toLowerCase();
  const componentBookingId = input.componentBookingId?.toLowerCase() ?? null;
  const asked = { customerId, points, componentBookingId, reason: reason.trim(), actorSubject: staffSubject };
  return db.transaction(async (tx) => {
    const answerBefore = async (): Promise<AdjustResult | null> => {
      const earlier = await tx.one<Record<string, unknown> & { id: number }>(
        `select id, customer_id as "customerId", pending + available as points, reason, actor_subject as "actorSubject", component_booking_id as "componentBookingId"
           from rewards.entries where dedupe_key = $1`, [dedupeKey]);
      if (!earlier) return null;
      const isRepeat = Object.entries(asked).every(([name, value]) => earlier[name] === value);
      return isRepeat ? { ok: true, id: earlier.id } : refused("rewards_request_reused");
    };
    if (isUuid(customerId)) await lockMember(tx, customerId);
    const answer = await answerBefore();
    if (answer) return answer;
    const planned = await planAdjustment(tx, staffSubject, { customerId, points, reason, componentBookingId });
    if (!planned.ok) return planned;
    const { awardId, pending, available } = planned.plan;
    const id = await addEntry(tx, { ...asked, kind: "Adjusted", pending, available, awardId: awardId ?? undefined, dedupeKey, createdAt: now() });
    // The same request for another customer, whose row is another lock, came first.
    return id === null ? (await answerBefore())! : { ok: true, id };
  });
};

/** Undefined when this customer has no such booking. */
const statusOf = async (db: Db, customerId: string, componentId: string): Promise<ComponentStatus | undefined> => (isUuid(componentId) ? await db.one<{ status: ComponentStatus }>(
  `select c.status from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id where c.id = $1 and s.customer_id = $2`,
  [componentId, customerId]) : undefined)?.status;

/** What we owe all members together. */
export interface Exposure {
  asOf: Date;
  /** Members now, whether they have points or not. */
  members: number;
  /** A member below zero counts as nothing here, and in `belowZero`. */
  available: number;
  pending: number;
  reserved: number;
  /** How far members are below zero, as a positive number. */
  belowZero: number;
  pointsPerAud: number | null;
}

/** `totals` has the figures of an exposure, `balances` and `current` what they are made of. $1 is the time. */
const exposureSql = `with balances as (
    select customer_id, greatest(sum(available), 0) as available, sum(pending) as pending, sum(reserved) as reserved, greatest(-sum(available), 0) as "belowZero"
      from rewards.entries group by customer_id
  ), current as (
    select customer_id from (select distinct on (customer_id) customer_id, action from rewards.membership_events order by customer_id, created_at desc) newest where action = 'Joined'
  ), totals as (
    select (select count(*) from current) as members, coalesce(sum(available), 0) as available, coalesce(sum(pending), 0) as pending,
           coalesce(sum(reserved), 0) as reserved, coalesce(sum("belowZero"), 0) as "belowZero",
           (select points_per_aud from rewards.point_values where created_at <= $1 order by created_at desc, id desc limit 1) as "pointsPerAud"
      from balances
  )`;

export const exposure = async (db: Db, now: Date): Promise<Exposure> => exact({ asOf: now, ...(await db.one<Omit<Exposure, "asOf">>(`${exposureSql} select * from totals`, [now]))! });

const exact = (found: Exposure): Exposure => {
  const { available, pending, reserved, belowZero } = found;
  if (![available, pending, reserved, belowZero, available + pending + reserved].every(Number.isSafeInteger)) throw new RangeError("not a whole number of points");
  return found;
};

export type Figure = "members" | "available" | "pending" | "reserved" | "owed" | "belowZero";
/** What each member adds to a figure. */
const shares: Record<Figure, string> = {
  members: `select customer_id, coalesce(available + pending + reserved, 0) as points from current left join balances using (customer_id)`,
  available: "select customer_id, available as points from balances where available <> 0",
  pending: "select customer_id, pending as points from balances where pending <> 0",
  reserved: "select customer_id, reserved as points from balances where reserved <> 0",
  owed: "select customer_id, available + pending + reserved as points from balances where available + pending + reserved <> 0",
  belowZero: `select customer_id, "belowZero" as points from balances where "belowZero" <> 0`,
};
export interface Share { customerId: string; email: string | null; points: number }

/** The members who make up a figure, largest first, with the exposure of the same moment. */
export const membersBehind = async (
  db: Db, now: Date, figure: Figure, offset: number, limit: number,
): Promise<{ exposure: Exposure; count: number; members: Share[] }> => {
  const rows = await db.query<Omit<Exposure, "asOf"> & Share & { count: number; customerId: string | null }>(
    `${exposureSql}, shares as (${shares[figure]})
     select totals.*, (select count(*) from shares) as count, page.customer_id as "customerId", u.email, page.points
       from totals left join (select customer_id, points from shares order by points desc, customer_id offset $2 limit $3) page on true
       left join consumer.customers c on c.id = page.customer_id left join auth."user" u on u.id = c.subject
      order by page.points desc, page.customer_id`, [now, offset, limit]);
  const { count, customerId: _, email: __, points: ___, ...totals } = rows[0]!;
  // One row without a member still has the figures.
  const members = rows.flatMap(({ customerId, email, points }) => (customerId === null ? [] : { customerId, email, points }));
  return { exposure: exact({ asOf: now, ...totals }), count, members };
};
