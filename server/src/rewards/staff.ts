import { currentRevision } from "../booking/checkout.ts";
import { titleOf } from "../booking/contracts.ts";
import { loadCheckouts } from "../booking/store.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import type { AwardOutcome } from "./earn.ts";
import type { EntryKind } from "./ledger.ts";
import type { Product } from "./settings.ts";

// What staff see of the points programme and customers do not.

/** A row that counts from later than now, because the clock that added it was ahead. */
const upcoming = <T>(db: Db, table: "programme_changes" | "point_values", column: string, now: Date) => db.one<{ value: T; from: Date }>(
  `select ${column} as value, created_at as "from" from rewards.${table} where created_at > $1 order by created_at desc, id desc limit 1`, [now]);
export const upcomingRunning = (db: Db, now: Date) => upcoming<boolean>(db, "programme_changes", "is_running", now);
export const upcomingValue = (db: Db, now: Date) => upcoming<number>(db, "point_values", "points_per_aud", now);

export interface ListedRule { product: Product; provider: string | null; percentage: number | null; maximumPoints: number | null; startsAt: Date }
/** The rules that apply now, and every one still to start. */
export const listRules = (db: Db, now: Date): Promise<ListedRule[]> => db.query<ListedRule>(
  `select product, provider, percentage, maximum_points as "maximumPoints", starts_at as "startsAt" from (
     select * from (select distinct on (product, provider) * from rewards.earning_rules where starts_at <= $1 order by product, provider, starts_at desc, id desc) newest
      where percentage is not null
     union all
     select distinct on (product, provider, starts_at) * from rewards.earning_rules where starts_at > $1 order by product, provider, starts_at, id desc
   ) r order by product desc, provider nulls first, starts_at`, [now]);

export type SettingsChange = { reason: string; actor: string; createdAt: Date } & (
  | { kind: "Programme"; values: { is_running: boolean } }
  | { kind: "Point value"; values: { points_per_aud: number } }
  | { kind: "Terms"; values: { version: number; body: string } }
  | { kind: "Rule"; values: { product: Product; provider: string | null; percentage: number | null; maximum_points: number | null; starts_at: string } });
/** Who signed a change, as staff know them. */
const actorSql = (subject: string) => `coalesce(nullif(trim(u.name), ''), u.email, ${subject})`;
export const settingsHistory = (db: Db, offset: number, limit: number): Promise<SettingsChange[]> => db.query<SettingsChange>(
  `select h.kind, h.values, h.reason, ${actorSql("h.created_by")} as actor, h.created_at as "createdAt" from (
     select 'Programme' as kind, id, to_jsonb(p) as values, reason, created_by, created_at from rewards.programme_changes p
     union all select 'Point value', id, to_jsonb(v), reason, created_by, created_at from rewards.point_values v
     union all select 'Terms', id, to_jsonb(t), reason, created_by, created_at from rewards.terms t
     union all select 'Rule', id, to_jsonb(r), reason, created_by, created_at from rewards.earning_rules r
   ) h left join auth."user" u on u.id = h.created_by order by h.created_at desc, h.kind, h.id desc offset $1 limit $2`, [offset, limit]);

export interface Customer {
  id: string;
  /** Null once the account is gone. */
  email: string | null;
  /** Whether they were ever a member, and so can have points. */
  hasJoined: boolean;
}
const customerSql = `select c.id, u.email, exists (select 1 from rewards.members m where m.customer_id = c.id) as "hasJoined"
  from consumer.customers c left join auth."user" u on u.id = c.subject`;
export const findCustomer = async (db: Db, id: string): Promise<Customer | null> => (await db.one<Customer>(`${customerSql} where c.id = $1`, [id])) ?? null;
/** The customer with this ID or exactly this email. Accounts keep emails in small letters. */
export const lookUpCustomer = async (db: Db, query: string): Promise<Customer | null> =>
  (isUuid(query) ? findCustomer(db, query) : (await db.one<Customer>(`${customerSql} where u.email = $1`, [query.toLowerCase()])) ?? null);

export interface MembershipEvent { action: "Joined" | "Left"; termsVersion: number | null; createdAt: Date }
/** The newest joins and leaves, and how many there are. */
export const membershipHistory = async (db: Db, customerId: string, limit: number): Promise<{ total: number; events: MembershipEvent[] }> => {
  const rows = await db.query<MembershipEvent & { total: number }>(
    `select action, terms_version as "termsVersion", created_at as "createdAt", count(*) over () as total
       from rewards.membership_events where customer_id = $1 order by created_at desc limit $2`, [customerId, limit]);
  return { total: rows[0]?.total ?? 0, events: rows };
};

export interface StaffEntry {
  number: number;
  kind: EntryKind | "Reserved" | "Released" | "Redeemed";
  pending: number;
  available: number;
  reserved: number;
  componentId: string | null;
  reason: string | null;
  actor: string | null;
  createdAt: Date;
  /** Of the award it belongs to. What was paid while they were no member stays unread. */
  percentage: number | null;
  paid: number | null;
}
export const memberEntries = (db: Db, customerId: string, offset: number, limit: number): Promise<StaffEntry[]> => db.query<StaffEntry>(
  `select e.number, e.kind, e.pending, e.available, e.reserved, e.component_booking_id as "componentId", e.reason, ${actorSql("e.actor_subject")} as actor,
          e.created_at as "createdAt", r.percentage, a.paid
     from rewards.entries e left join auth."user" u on u.id = e.actor_subject
     left join rewards.awards a on a.id = e.award_id and a.outcome <> 'NotMember' left join rewards.earning_rules r on r.id = a.rule_id
    where e.customer_id = $1 order by e.number desc offset $2 limit $3`, [customerId, offset, limit]);

export interface JudgedBooking { componentId: string; outcome: AwardOutcome; percentage: number | null; paid: number | null; points: number | null; createdAt: Date }
/** The paid bookings of a customer and what each earned. What was paid while they were no member stays unread. Found through their checkouts, which have an index by customer. */
export const judgedBookings = (db: Db, customerId: string, offset: number, limit: number): Promise<JudgedBooking[]> => db.query<JudgedBooking>(
  `select a.component_booking_id as "componentId", a.outcome, r.percentage, a.created_at as "createdAt",
          case when a.outcome <> 'NotMember' then a.paid end as paid, case when a.outcome <> 'NotMember' then a.points end as points
     from booking.checkout_sessions s join booking.component_bookings c on c.checkout_session_id = s.id join rewards.awards a on a.component_booking_id = c.id
     left join rewards.earning_rules r on r.id = a.rule_id and a.outcome <> 'NotMember'
    where s.customer_id = $1 order by a.id desc offset $2 limit $3`, [customerId, offset, limit]);

export interface BookingName { checkoutId: string; title: string; currency: string }
/**
 * What these bookings of a customer are called in English, by booking ID. Those that are gone, or another's, are left out, and so are
 * those that were not judged, or from when they were no member.
 */
export const bookingNames = async (db: Db, customerId: string, componentIds: readonly string[]): Promise<Map<string, BookingName>> => {
  const found = componentIds.length === 0 ? [] : await db.query<{ id: string; checkoutId: string }>(
    `select c.id, s.id as "checkoutId" from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id
      where c.id = any($2::uuid[]) and s.customer_id = $1
        and exists (select 1 from rewards.awards a where a.component_booking_id = c.id and a.outcome <> 'NotMember')`, [customerId, componentIds]);
  const checkouts = found.length === 0 ? [] : await loadCheckouts(db, "where s.id = any($1::uuid[])", [found.map(({ checkoutId }) => checkoutId)]);
  return new Map(found.flatMap(({ id, checkoutId }) => {
    const checkout = checkouts.find((each) => each.id === checkoutId);
    return checkout ? [[id, { checkoutId, title: titleOf({ ...checkout, customerLocale: "en-AU" }, id), currency: currentRevision(checkout).transactionCurrency }] as const] : [];
  }));
};
