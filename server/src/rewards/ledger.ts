import { titleOf } from "../booking/contracts.ts";
import { loadCheckouts } from "../booking/store.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { lockMember } from "./members.ts";
import { textProblem } from "./settings.ts";

export interface Balance { available: number; pending: number; reserved: number }
/** The rest of the kinds in the database are for payouts. */
export type EntryKind = "Pending" | "Available" | "Reversed" | "Adjusted";
export interface Entry {
  customerId: string;
  kind: EntryKind;
  /** What it adds to, or takes from, each part of the balance. */
  pending?: number;
  available?: number;
  awardId?: number;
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

/** Adds an entry in the caller's transaction and returns its ID, or null when it was there already. Whether the balance allows it is for the caller to say. */
export const addEntry = async (tx: Db, entry: Entry): Promise<number | null> => {
  const { customerId, kind, pending = 0, available = 0, awardId = null, componentBookingId = null, reason = null, actorSubject = null, dedupeKey, createdAt } = entry;
  if (!Number.isSafeInteger(pending) || !Number.isSafeInteger(available) || (pending === 0 && available === 0)) throw new RangeError("not a change in points");
  if (!(await lockMember(tx, customerId))) throw new Error(`customer ${customerId} never joined the points programme`);
  // The lock makes entries of one customer take turns, so no two get the same number.
  return (await tx.one<{ id: number }>(
    `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, award_id, component_booking_id, reason, actor_subject, dedupe_key, created_at)
     values ($1, (select coalesce(max(number), 0) + 1 from rewards.entries where customer_id = $1), $2, $3, $4, 0, $5, $6, $7, $8, $9, $10) on conflict (dedupe_key) do nothing returning id`,
    [customerId, kind, pending, available, awardId, componentBookingId, reason, actorSubject, dedupeKey, createdAt]))?.id ?? null;
};

/** A customer's entries as they may see them, newest first. `next` is where the following page starts, or null. */
export const activityOf = async (db: Db, customerId: string, before: number | null, limit: number): Promise<{ items: Activity[]; next: number | null }> => {
  const rows = await db.query<Omit<Activity, "booking"> & { componentId: string | null; checkoutId: string | null }>(
    `select e.number as id, e.kind, case e.kind when 'Pending' then e.pending when 'Reversed' then e.pending + e.available else e.available end as points,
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

/** Staff give or take available points. A request ID is used once: sending it again gets the first answer. */
export const adjust = async (
  { db, now }: Pick<Services, "db" | "now">, staffSubject: string, { points, reason, ...input }: Adjustment, requestId: string,
): Promise<AdjustResult> => {
  const refused = (code: string) => ({ ok: false, code }) as const;
  if (!isUuid(requestId)) return refused("rewards_request_invalid");
  const dedupeKey = `adjustment:${requestId.toLowerCase()}`;
  const customerId = input.customerId.toLowerCase();
  const componentBookingId = input.componentBookingId?.toLowerCase() ?? null;
  const entry = { customerId, available: points, componentBookingId, reason: reason.trim(), actorSubject: staffSubject };
  return db.transaction(async (tx) => {
    const answerBefore = async (): Promise<AdjustResult | null> => {
      const earlier = await tx.one<Record<string, unknown> & { id: number }>(
        `select id, customer_id as "customerId", available, reason, actor_subject as "actorSubject", component_booking_id as "componentBookingId"
           from rewards.entries where dedupe_key = $1`, [dedupeKey]);
      if (!earlier) return null;
      const isRepeat = Object.entries(entry).every(([name, value]) => earlier[name] === value);
      return isRepeat ? { ok: true, id: earlier.id } : refused("rewards_request_reused");
    };
    const isMember = isUuid(customerId) && await lockMember(tx, customerId);
    const answer = await answerBefore();
    if (answer) return answer;
    if (!isMember) return refused("rewards_member_not_found");
    if (!Number.isInteger(points) || points === 0 || Math.abs(points) > greatestAdjustment) return refused("rewards_points_invalid");
    const problem = textProblem("reason", reason, 500);
    if (problem) return refused(problem);
    if (componentBookingId !== null && !(await isBookingOf(tx, customerId, componentBookingId))) return refused("rewards_booking_not_found");
    if (points < 0 && (await balanceOf(tx, customerId)).available + points < 0) return refused("rewards_balance_too_low");
    const id = await addEntry(tx, { ...entry, kind: "Adjusted", dedupeKey, createdAt: now() });
    // The same request for another customer, whose row is another lock, came first.
    return id === null ? (await answerBefore())! : { ok: true, id };
  });
};

const isBookingOf = async (db: Db, customerId: string, componentId: string): Promise<boolean> => isUuid(componentId) && await db.one(
  `select 1 from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id where c.id = $1 and s.customer_id = $2`,
  [componentId, customerId]) !== undefined;
