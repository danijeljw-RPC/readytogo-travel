import type { CancellationRequest } from "../booking/cancellations.ts";
import type { ComponentStatus } from "../booking/checkout.ts";
import { titleOf } from "../booking/contracts.ts";
import { wordsFor } from "../lib/words.ts";
import { isStopped } from "../booking/customer-messages.ts";
import { loadCheckouts } from "../booking/store.ts";
import { isUnfinished } from "../booking/unfinished-cancellations.ts";
import { versionsOf } from "../esim/shop-plans.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { addPoints, exactPoints, wholePoints } from "./exact.ts";
import { lockMember } from "./members.ts";
import { audFor } from "./points.ts";
import { textProblem } from "./settings.ts";

/** Exact, to three decimals. Customers see and spend `wholePoints` of it. */
export interface Balance { available: number; pending: number; reserved: number }
/**
 * Points that a payout or a redemption holds are `Reserved`, and then `Released` or `Redeemed`. What a cancelled booking gives back of those is
 * `Returned`, and so is a payout that was not paid after all. Those left when the account is closed are `Forfeited`.
 */
export type EntryKind = "Pending" | "Available" | "Reversed" | "Adjusted" | "Reserved" | "Released" | "Redeemed" | "Forfeited" | "Returned";
export interface Entry {
  customerId: string;
  kind: EntryKind;
  /** What it adds to, or takes from, each part of the balance. */
  pending?: number;
  available?: number;
  reserved?: number;
  awardId?: number;
  /** Every entry about held points names the payout, the redemption or the eSIM they were held for, and no other entry does. */
  payoutId?: string;
  redemptionId?: string;
  esimUnitId?: string;
  /** The eSIM that earned them. */
  earnedUnitId?: string;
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
  /** The whole ones, toward zero. Older apps cannot read a fraction. */
  points: number;
  exactPoints: number;
  /** The points of a booking that was cancelled. Entries that are `Returned` are told as `Released`, because older clients do not know them. */
  isFromCancelledBooking: boolean;
  createdAt: Date;
  booking: { checkoutId: string; title: string } | null;
  /** The eSIM that the points were for, or that earned them. */
  esim: { orderId: string; name: string } | null;
}
export interface Adjustment {
  customerId: string; points: number; reason: string; componentBookingId: string | null;
  /** Staff chose that it may take the available balance below zero. It is not saved. */
  mayGoBelowZero?: boolean;
}
export type AdjustResult = { ok: true; id: number } | { ok: false; code: string };

export const balanceOf = async (db: Db, customerId: string): Promise<Balance> => {
  const balance = (await db.one<Balance>(
    `select coalesce(sum(available), 0) as available, coalesce(sum(pending), 0) as pending, coalesce(sum(reserved), 0) as reserved
       from rewards.entries where customer_id = $1`, [customerId]))!;
  Object.values(balance).forEach(exactPoints);
  return balance;
};

/** Whether a booking's points go back: it has stopped, or the supplier has accepted its cancellation and not finished it. */
export const isGoing = (status: ComponentStatus, request: CancellationRequest | null): boolean => isStopped(status) || isUnfinished(status, request);
/** The available points that awards still hold and are about to lose, because their booking is going. None once the account is closed. */
export const goingBack = async (db: Db, customerId: string): Promise<number> => {
  const held = await db.query<{ available: number; status: ComponentStatus; request: CancellationRequest | null }>(
    `select e.available, c.status, c.cancellation_request as request
       from (select award_id, sum(available) as available from rewards.entries where customer_id = $1 and award_id is not null group by award_id having sum(available) <> 0) e
       join rewards.awards a on a.id = e.award_id join booking.component_bookings c on c.id = a.component_booking_id
       join consumer.customers u on u.id = a.customer_id and u.status <> 'Closed'`, [customerId]);
  return addPoints(...held.filter(({ status, request }) => isGoing(status, request)).map(({ available }) => available));
};

const heldKinds: readonly EntryKind[] = ["Reserved", "Released", "Redeemed", "Returned"];

/**
 * Adds an entry in the caller's transaction and returns its ID, or null when it was there already. Whether the available balance allows it
 * is for the caller to say. Held points never go below zero.
 */
export const addEntry = async (tx: Db, entry: Entry): Promise<number | null> => {
  const { customerId, kind, pending = 0, available = 0, reserved = 0, awardId = null, payoutId = null, redemptionId = null, esimUnitId = null, earnedUnitId = null, componentBookingId = null, reason = null, actorSubject = null, dedupeKey, createdAt } = entry;
  const parts = [pending, available, reserved];
  if (parts.map(exactPoints).every((part) => part === 0)) throw new RangeError("not a change in points");
  const isHeld = payoutId !== null || redemptionId !== null || esimUnitId !== null;
  if (heldKinds.includes(kind) !== isHeld) throw new Error(`a ${kind} entry ${isHeld ? "is not for" : "needs"} a payout, redemption or eSIM`);
  if (!(await lockMember(tx, customerId))) throw new Error(`customer ${customerId} never joined the points programme`);
  if (reserved < 0 && addPoints((await balanceOf(tx, customerId)).reserved, reserved) < 0) {
    if (await tx.one("select 1 from rewards.entries where dedupe_key = $1", [dedupeKey])) return null;
    throw new RangeError("more points than are held");
  }
  // The lock makes entries of one customer take turns, so no two get the same number.
  return (await tx.one<{ id: number }>(
    `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, award_id, payout_id, redemption_id, component_booking_id, reason, actor_subject, dedupe_key, created_at, esim_unit_id, earned_unit_id)
     values ($1, (select coalesce(max(number), 0) + 1 from rewards.entries where customer_id = $1), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (dedupe_key) do nothing returning id`,
    [customerId, kind, pending, available, reserved, awardId, payoutId, redemptionId, componentBookingId, reason, actorSubject, dedupeKey, createdAt, esimUnitId, earnedUnitId]))?.id ?? null;
};

/**
 * Takes all points for closing the account, once the customer has confirmed how many whole ones. Below one there are none to lose, and pending ones
 * make up for what is missing. `comingBack` are those of a cancelled booking that are still on their way. The caller has locked the customer and
 * the member, ended any payout, and closes the account next.
 */
export const forfeit = async (tx: Db, at: Date, customerId: string, confirmed: number | undefined, comingBack = 0): Promise<{ isConfirmed: boolean; lost: number }> => {
  const { available, pending } = await balanceOf(tx, customerId);
  const total = addPoints(available, pending);
  const lost = Math.max(wholePoints(addPoints(total, comingBack)), 0);
  if (lost > 0 && lost !== confirmed) return { isConfirmed: false, lost };
  if (total > 0 || pending !== 0) {
    await addEntry(tx, {
      customerId, kind: "Forfeited", pending: -pending, available: addPoints(Math.min(total, 0), -available), reason: "Account closed", dedupeKey: `closing:${customerId}:${at.toISOString()}`, createdAt: at,
    });
  }
  return { isConfirmed: true, lost };
};

/** A customer's entries as they may see them, newest first. `next` is where the following page starts, or null. */
export const activityOf = async (db: Db, customerId: string, before: number | null, limit: number, headers?: Headers): Promise<{ items: Activity[]; next: number | null }> => {
  const rows = await db.query<Omit<Activity, "booking" | "esim"> & { componentId: string | null; checkoutId: string | null; orderId: string | null; versionId: number | null }>(
    `select e.number as id, case e.kind when 'Returned' then 'Released' else e.kind end as kind, trunc(change) as points, change as "exactPoints", e.kind = 'Returned' and e.redemption_id is not null as "isFromCancelledBooking",
            e.created_at as "createdAt", s.id as "checkoutId", e.component_booking_id as "componentId", o.id as "orderId", q.version_id as "versionId"
       from rewards.entries e
       cross join lateral (select case when e.kind = 'Pending' then e.pending when e.kind in ('Reversed', 'Adjusted', 'Forfeited') then e.pending + e.available else e.available end as change) changed
       left join booking.component_bookings c on c.id = e.component_booking_id
       left join booking.checkout_sessions s on s.id = c.checkout_session_id and s.customer_id = e.customer_id
       left join esim.order_units n on n.id = coalesce(e.esim_unit_id, e.earned_unit_id) left join esim.orders o on o.id = n.order_id left join esim.quote_units q on q.quote_id = o.quote_id and q.number = n.number
      where e.customer_id = $1 and ($2::bigint is null or e.number < $2) order by e.number desc limit $3`, [customerId, before, limit + 1]);
  const page = rows.slice(0, limit);
  const checkouts = await loadCheckouts(db, "where s.id = any($1::uuid[])", [page.flatMap(({ checkoutId }) => checkoutId ?? [])]);
  const versions = await versionsOf(db, page.flatMap(({ versionId }) => versionId ?? []), wordsFor(headers).locale);
  const items = page.map(({ componentId, checkoutId, orderId, versionId, ...entry }) => {
    const checkout = checkouts.find(({ id }) => id === checkoutId);
    return {
      ...entry, booking: checkout ? { checkoutId: checkout.id, title: titleOf(checkout, componentId!, wordsFor(headers, checkout.customerLocale)) } : null,
      esim: orderId === null ? null : { orderId, name: versions.find((version) => version.versionId === versionId)!.name },
    };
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
  db: Db, staffSubject: string, { customerId, points, reason, componentBookingId, mayGoBelowZero = false }: Adjustment,
): Promise<{ ok: true; plan: AdjustmentPlan } | { ok: false; code: string }> => {
  const member = isUuid(customerId) ? await db.one<{ subject: string; status: string }>(
    "select c.subject, c.status from rewards.members m join consumer.customers c on c.id = m.customer_id where m.customer_id = $1", [customerId]) : undefined;
  if (!member) return refused("rewards_member_not_found");
  if (member.subject === staffSubject) return refused("rewards_own_points");
  if (member.status === "Closed") return refused("rewards_account_closed");
  if (!Number.isInteger(points) || points === 0 || Math.abs(points) > greatestAdjustment) return refused("rewards_points_invalid");
  const problem = textProblem("reason", reason, 500);
  if (problem) return refused(problem);
  const status = componentBookingId === null ? null : await statusOf(db, customerId, componentBookingId);
  if (status === undefined) return refused("rewards_booking_not_found");
  const award = componentBookingId === null ? null : await awardOf(db, componentBookingId);
  if (award === undefined || (status !== null && isStopped(status))) return refused("rewards_booking_not_adjustable");
  if (award && addPoints(award.pending, award.available, points) < 0) return refused("rewards_booking_points_too_low");
  const pending = award?.isWaiting ? Math.max(points, -award.pending) : 0;
  const available = addPoints(points, -pending);
  const before = await balanceOf(db, customerId);
  if (!mayGoBelowZero && available < 0 && addPoints(before.available, available) < 0) return refused("rewards_balance_too_low");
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
    const isLocked = isUuid(customerId) && await lockMember(tx, customerId);
    const answer = await answerBefore();
    if (answer) return answer;
    // Somebody may be joining. Without the lock, what is planned could change before it is saved.
    if (!isLocked) return refused("rewards_member_not_found");
    const planned = await planAdjustment(tx, staffSubject, { customerId, points, reason, componentBookingId, mayGoBelowZero: input.mayGoBelowZero });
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
  /** What the reserved points are worth in AUD, at the value saved with each payout and redemption. */
  reservedAud: number;
  /** How far members are below zero, as a positive number. */
  belowZero: number;
  pointsPerAud: number | null;
}

/** What the reserved points of entries `e` are worth: an entry holds or lets go of all points of its payout `p`, redemption `d` or eSIM `n`. */
const heldAudSql = "coalesce(sum(sign(e.reserved) * coalesce(p.amount + p.fee, d.amount, n.points_aud)), 0)";
const heldForSql = "left join rewards.payouts p on p.id = e.payout_id left join rewards.redemptions d on d.id = e.redemption_id left join esim.order_units n on n.id = e.esim_unit_id";
/** What a customer's reserved points are worth in AUD. */
export const reservedAudOf = async (db: Db, customerId: string): Promise<number> => (await db.one<{ aud: number }>(
  `select ${heldAudSql} as aud from rewards.entries e ${heldForSql} where e.customer_id = $1`, [customerId]))!.aud;

/** `totals` has the figures of an exposure, `balances` and `current` what they are made of. $1 is the time. */
const exposureSql = `with balances as (
    select e.customer_id, greatest(sum(e.available), 0) as available, sum(e.pending) as pending, sum(e.reserved) as reserved, greatest(-sum(e.available), 0) as "belowZero",
           ${heldAudSql} as "reservedAud"
      from rewards.entries e ${heldForSql} group by e.customer_id
  ), current as (
    select customer_id from (select distinct on (customer_id) customer_id, action from rewards.membership_events order by customer_id, created_at desc) newest where action = 'Joined'
  ), totals as (
    select (select count(*) from current) as members, coalesce(sum(available), 0) as available, coalesce(sum(pending), 0) as pending,
           coalesce(sum(reserved), 0) as reserved, coalesce(sum("reservedAud"), 0) as "reservedAud", coalesce(sum("belowZero"), 0) as "belowZero",
           (select points_per_aud from rewards.point_values where created_at <= $1 order by created_at desc, id desc limit 1) as "pointsPerAud"
      from balances
  )`;

export const exposure = async (db: Db, now: Date): Promise<Exposure> => exact({ asOf: now, ...(await db.one<Omit<Exposure, "asOf">>(`${exposureSql} select * from totals`, [now]))! });

const exact = (found: Exposure): Exposure => {
  const { available, pending, reserved, reservedAud, belowZero } = found;
  for (const points of [available, pending, reserved, belowZero]) exactPoints(points);
  addPoints(available, pending, reserved);
  if (!Number.isSafeInteger(toCents(reservedAud))) throw new RangeError("not an exact amount");
  return found;
};

export type Figure = "members" | "available" | "pending" | "reserved" | "owed" | "belowZero";
type Worth = Record<Exclude<Figure, "members">, number | null>;
/**
 * What points are worth in AUD: those held for payouts and redemptions at the value saved with each, all others at today's. Each part is rounded down once,
 * and the total is the sum of the parts.
 */
export const worthOf = ({ available, pending, reservedAud, belowZero }: Pick<Exposure, "available" | "pending" | "reservedAud" | "belowZero">, pointsPerAud: number | null): Worth => {
  if (pointsPerAud === null) return { available: null, pending: null, reserved: null, owed: null, belowZero: null };
  const parts = { available: audFor(available, pointsPerAud), pending: audFor(pending, pointsPerAud), reserved: reservedAud };
  return { ...parts, owed: fromCents(Object.values(parts).reduce((sum, part) => sum + toCents(part), 0)), belowZero: Math.abs(audFor(-belowZero, pointsPerAud)) };
};

/** What each member adds to a figure. */
const shares: Record<Figure, string> = {
  members: `select customer_id, coalesce(available + pending + reserved, 0) as points from current left join balances using (customer_id)`,
  available: "select customer_id, available as points from balances where available <> 0",
  pending: "select customer_id, pending as points from balances where pending <> 0",
  reserved: "select customer_id, reserved as points from balances where reserved <> 0",
  owed: "select customer_id, available + pending + reserved as points from balances where available + pending + reserved <> 0",
  belowZero: `select customer_id, "belowZero" as points from balances where "belowZero" <> 0`,
};
export interface Share {
  customerId: string; email: string | null; points: number;
  /** What those points are worth. Rounded for each member, so a list can add up to less than its figure. */
  aud: number | null;
}

/** The members who make up a figure, largest first, with the exposure of the same moment. */
export const membersBehind = async (
  db: Db, now: Date, figure: Figure, offset: number, limit: number,
): Promise<{ exposure: Exposure; count: number; members: Share[] }> => {
  const rows = await db.query<Omit<Exposure, "asOf"> & Omit<Share, "aud"> & { count: number; customerId: string | null; balance: Parameters<typeof worthOf>[0] | null }>(
    `${exposureSql}, shares as (${shares[figure]})
     select totals.*, (select count(*) from shares) as count, page.customer_id as "customerId", u.email, page.points, to_jsonb(b) as balance
       from totals left join (select customer_id, points from shares order by points desc, customer_id offset $2 limit $3) page on true
       left join balances b on b.customer_id = page.customer_id
       left join consumer.customers c on c.id = page.customer_id left join auth."user" u on u.id = c.subject
      order by page.points desc, page.customer_id`, [now, offset, limit]);
  const { count, customerId: _, email: __, points: ___, balance: ____, ...totals } = rows[0]!;
  const part = figure === "members" ? "owed" : figure;
  // One row without a member still has the figures.
  const members = rows.flatMap(({ customerId, email, points, balance }) => (customerId === null ? []
    : { customerId, email, points, aud: worthOf(balance ?? { available: 0, pending: 0, reservedAud: 0, belowZero: 0 }, totals.pointsPerAud)[part] }));
  return { exposure: exact({ asOf: now, ...totals }), count, members };
};
