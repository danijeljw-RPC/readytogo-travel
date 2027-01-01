import type { CancellationRequest } from "../booking/cancellations.ts";
import { type ComponentStatus, currentRevision } from "../booking/checkout.ts";
import { titleOf } from "../booking/contracts.ts";
import { english } from "../lib/words.ts";
import { isStopped } from "../booking/customer-messages.ts";
import { loadCheckouts } from "../booking/store.ts";
import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import type { EsimAwardOutcome } from "../esim/awards.ts";
import type { AwardOutcome } from "./earn.ts";
import type { Basis, EarningChoices, Rounding } from "./earning-settings.ts";
import { type EntryKind, isGoing } from "./ledger.ts";
import type { MaskedRecipient } from "./payout-recipient.ts";
import type { Channel } from "./payout-settings.ts";
import { type PayoutAction, type PayoutStatus, readReference, versionSql } from "./payouts.ts";
import type { Product } from "./settings.ts";

// What staff see of the points programme and customers do not.

/** A row that counts from later than now, because the clock that added it was ahead. */
const upcoming = <T>(db: Db, table: "programme_changes" | "point_values" | "redemption_settings", column: string, now: Date) => db.one<{ value: T; from: Date }>(
  `select ${column} as value, created_at as "from" from rewards.${table} where created_at > $1 order by created_at desc, id desc limit 1`, [now]);
export const upcomingRunning = (db: Db, now: Date) => upcoming<boolean>(db, "programme_changes", "is_running", now);
export const upcomingValue = (db: Db, now: Date) => upcoming<number>(db, "point_values", "points_per_aud", now);
export const upcomingSmallestUse = (db: Db, now: Date) => upcoming<number | null>(db, "redemption_settings", "minimum_points", now);

export interface ListedRule { product: Product; provider: string | null; percentage: number | null; maximumPoints: number | null; startsAt: Date }
/** The rules that apply now, and every one still to start. */
export const listRules = (db: Db, now: Date): Promise<ListedRule[]> => db.query<ListedRule>(
  `select product, provider, percentage, maximum_points as "maximumPoints", starts_at as "startsAt" from (
     select * from (select distinct on (product, provider) * from rewards.earning_rules where starts_at <= $1 order by product, provider, starts_at desc, id desc) newest
      where percentage is not null
     union all
     select * from (select distinct on (product, provider, starts_at) * from rewards.earning_rules where starts_at > $1 order by product, provider, starts_at, id desc) scheduled
   ) r order by product desc, provider nulls first, starts_at`, [now]);

export type SettingsChange = { reason: string; actor: string; createdAt: Date } & (
  | { kind: "Programme"; values: { is_running: boolean } }
  | { kind: "Point value"; values: { points_per_aud: number } }
  | { kind: "Terms"; values: { version: number; body: string } }
  | { kind: "Rule"; values: { product: Product; provider: string | null; percentage: number | null; maximum_points: number | null; starts_at: string } }
  | { kind: "Earning"; values: { product: Product | null; provider: string | null; basis: Basis | null; rounding: Rounding; without_breakdown: EarningChoices["withoutBreakdown"]; paid_with_points: EarningChoices["paidWithPoints"]; starts_at: string } }
  | { kind: "Points at checkout"; values: { minimum_points: number | null } }
  | { kind: "Payout channel"; values: { channel: Channel; minimum_points: number | null; fee: number | null } });
/** Who signed a change, as staff know them. */
export const actorSql = (subject: string, user = "u") => `coalesce(nullif(trim(${user}.name), ''), ${user}.email, ${subject})`;
export const settingsHistory = (db: Db, offset: number, limit: number): Promise<SettingsChange[]> => db.query<SettingsChange>(
  `select h.kind, h.values, h.reason, ${actorSql("h.created_by")} as actor, h.created_at as "createdAt" from (
     select 'Programme' as kind, id, to_jsonb(p) as values, reason, created_by, created_at from rewards.programme_changes p
     union all select 'Point value', id, to_jsonb(v), reason, created_by, created_at from rewards.point_values v
     union all select 'Terms', id, to_jsonb(t), reason, created_by, created_at from rewards.terms t
     union all select 'Rule', id, to_jsonb(r), reason, created_by, created_at from rewards.earning_rules r
     union all select 'Earning', id, to_jsonb(s), reason, created_by, created_at from rewards.earning_settings s
     union all select 'Points at checkout', id, to_jsonb(m), reason, created_by, created_at from rewards.redemption_settings m
     union all select 'Payout channel', id, to_jsonb(c), reason, created_by, created_at from rewards.payout_channels c
   ) h left join auth."user" u on u.id = h.created_by order by h.created_at desc, h.kind, h.id desc offset $1 limit $2`, [offset, limit]);

export interface Customer {
  id: string;
  /** Null once the account is gone. */
  email: string | null;
  /** Whether they were ever a member, and so can have points. */
  hasJoined: boolean;
  isClosed: boolean;
}
const customerSql = `select c.id, u.email, c.status = 'Closed' as "isClosed", exists (select 1 from rewards.members m where m.customer_id = c.id) as "hasJoined"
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
  kind: EntryKind;
  pending: number;
  available: number;
  reserved: number;
  componentId: string | null;
  reason: string | null;
  actor: string | null;
  createdAt: Date;
  /** Of the award it belongs to. What was paid while they were no member stays unread. */
  percentage: number | null;
  /** What the percentage was taken of. Null when it did not come to that. */
  counted: number | null;
  /** What its points are worth by the price of the checkout, where the entry is about those. */
  usedAud: number | null;
  /** The reference of the eSIM order that the points were for, or that earned them. */
  esimOrder: string | null;
}
/** Awards from before it was kept were taken of all that was paid. */
const countedSql = (award: string) => `case when ${award}.price is null and ${award}.outcome = 'Earned' then ${award}.paid else ${award}.counted end`;
export const memberEntries = (db: Db, customerId: string, offset: number, limit: number): Promise<StaffEntry[]> => db.query<StaffEntry>(
  `select e.number, e.kind, e.pending, e.available, e.reserved, e.component_booking_id as "componentId", e.reason, ${actorSql("e.actor_subject")} as actor,
          e.created_at as "createdAt", r.percentage, coalesce(${countedSql("a")}, round(g.counted * w.points / nullif(g.points, 0), 2)) as counted, case e.kind when 'Returned' then round(coalesce(d.amount, n.points_aud) * e.available / coalesce(d.points, n.points), 2) else coalesce(d.amount, n.points_aud) end as "usedAud", coalesce(o.reference, k.reference) as "esimOrder"
     from rewards.entries e left join rewards.redemptions d on d.id = e.redemption_id left join esim.order_units n on n.id = e.esim_unit_id left join esim.orders o on o.id = n.order_id left join auth."user" u on u.id = e.actor_subject
     left join rewards.awards a on a.id = e.award_id and a.outcome <> 'NotMember'
     left join rewards.esim_award_units w on w.unit_id = e.earned_unit_id left join rewards.esim_awards g on g.id = w.award_id left join esim.orders k on k.id = g.order_id
     left join rewards.earning_rules r on r.id = coalesce(a.rule_id, g.rule_id)
    where e.customer_id = $1 order by e.number desc offset $2 limit $3`, [customerId, offset, limit]);

export interface JudgedEsims { reference: string; outcome: EsimAwardOutcome; percentage: number | null; paid: number | null; counted: number | null; points: number | null; shares: number[] | null; createdAt: Date }
/** The paid eSIM orders of a customer and what each earned, in AUD, with the share of each eSIM. What was paid while they were no member stays unread. */
export const judgedEsims = (db: Db, customerId: string, limit: number): Promise<JudgedEsims[]> => db.query<JudgedEsims>(
  `select o.reference, a.outcome, a.created_at as "createdAt", r.percentage, m.paid_aud as paid, m.counted, m.points,
          case when m.id is not null then (select json_agg(w.points order by u.number) from rewards.esim_award_units w join esim.order_units u on u.id = w.unit_id where w.award_id = m.id) end as shares
     from rewards.esim_awards a join esim.orders o on o.id = a.order_id left join rewards.esim_awards m on m.id = a.id and m.outcome <> 'NotMember' left join rewards.earning_rules r on r.id = m.rule_id
    where a.customer_id = $1 order by a.id desc limit $2`, [customerId, limit]);

export interface JudgedBooking {
  componentId: string; outcome: AwardOutcome; percentage: number | null; points: number | null; createdAt: Date;
  /** Null for awards from before it was kept, as are the others below, but for what was paid. */
  price: number | null;
  /** Null too when the supplier gave no breakdown. */
  taxes: number | null;
  fees: number | null;
  coupon: number | null;
  /** The value of the points that paid for a part. */
  pointsValue: number | null;
  paid: number | null;
  /** What the percentage was taken of. Null too when it did not come to that. */
  counted: number | null;
}
/** The paid bookings of a customer and what each earned. What was paid while they were no member stays unread. Found through their checkouts, which have an index by customer. */
export const judgedBookings = (db: Db, customerId: string, offset: number, limit: number): Promise<JudgedBooking[]> => db.query<JudgedBooking>(
  `select a.component_booking_id as "componentId", a.outcome, a.created_at as "createdAt", r.percentage,
          m.price, m.taxes, m.fees, m.coupon, case when m.price is not null then coalesce(m.points_value, 0) end as "pointsValue", m.paid, ${countedSql("m")} as counted, m.points
     from booking.checkout_sessions s join booking.component_bookings c on c.checkout_session_id = s.id join rewards.awards a on a.component_booking_id = c.id
     left join rewards.awards m on m.id = a.id and m.outcome <> 'NotMember' left join rewards.earning_rules r on r.id = m.rule_id
    where s.customer_id = $1 order by a.id desc offset $2 limit $3`, [customerId, offset, limit]);

export interface BookedPrice { componentId: string; price: number; taxes: number | null; fees: number | null; counted: number | null; points: number | null }
/** What each booking of a checkout costs, and what it earned, with nothing of that before it is judged or while its customer was no member. */
export const bookedPrices = (db: Db, checkoutId: string): Promise<BookedPrice[]> => db.query<BookedPrice>(
  `select c.id as "componentId", r.minimum_total as price, (r.breakdown ->> 'taxes')::numeric as taxes, (r.breakdown ->> 'fees')::numeric as fees,
          ${countedSql("a")} as counted, a.points
     from booking.component_bookings c
     join booking.checkout_revisions v on v.checkout_session_id = c.checkout_session_id
      and v.number = (select max(number) from booking.checkout_revisions where checkout_session_id = c.checkout_session_id)
     join booking.checkout_revision_components r on r.checkout_revision_id = v.id and r.offer_id = c.offer_id
     left join rewards.awards a on a.component_booking_id = c.id and a.outcome <> 'NotMember'
    where c.checkout_session_id = $1`, [checkoutId]);

export interface BookingName { checkoutId: string; title: string; currency: string }
/**
 * What these bookings of a customer are called in English, by booking ID. Those that are gone, or another's, are left out, and so are
 * those that were not judged, or from when they were no member.
 */
export const bookingNames = async (db: Db, customerId: string, componentIds: readonly string[]): Promise<Map<string, BookingName>> => {
  const found = componentIds.length === 0 ? [] : await db.query<{ id: string; checkoutId: string }>(
    `select c.id, s.id as "checkoutId" from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id
      where c.id = any($2::uuid[]) and s.customer_id = $1
        and (exists (select 1 from rewards.awards a where a.component_booking_id = c.id and a.outcome <> 'NotMember')
          or exists (select 1 from rewards.redemptions d where d.checkout_session_id = s.id))`, [customerId, componentIds]);
  const checkouts = found.length === 0 ? [] : await loadCheckouts(db, "where s.id = any($1::uuid[])", [found.map(({ checkoutId }) => checkoutId)]);
  return new Map(found.flatMap(({ id, checkoutId }) => {
    const checkout = checkouts.find((each) => each.id === checkoutId);
    return checkout ? [[id, { checkoutId, title: titleOf(checkout, id, english), currency: currentRevision(checkout).transactionCurrency }] as const] : [];
  }));
};

export interface ListedPayout {
  id: string; requestedAt: Date; email: string | null; channel: Channel; amount: number; status: PayoutStatus; claimedBy: string | null; endedAt: Date | null;
  /** Being paid, and nobody knows whether money left. */
  isUnclear: boolean;
}
const listedPayouts = `select p.id, p.requested_at as "requestedAt", u.email, p.channel, p.amount, p.status, ${actorSql("p.claimed_by", "s")} as "claimedBy",
    p.ended_at as "endedAt", p.status = 'Paying' and p.unclear_at is not null as "isUnclear"
  from rewards.payouts p join consumer.customers c on c.id = p.customer_id left join auth."user" u on u.id = c.subject left join auth."user" s on s.id = p.claimed_by`;
/** The payouts of one status: those that wait oldest first, and those that ended newest first. */
export const listPayouts = (db: Db, status: PayoutStatus, offset: number, limit: number): Promise<ListedPayout[]> => db.query<ListedPayout>(
  `${listedPayouts} where p.status = $1 order by p.ended_at desc, p.requested_at, p.id offset $2 limit $3`, [status, offset, limit]);
export const countPayouts = async (db: Db): Promise<Map<PayoutStatus, number>> =>
  new Map((await db.query<{ status: PayoutStatus; count: number }>("select status, count(*) as count from rewards.payouts group by status")).map(({ status, count }) => [status, count]));
/** The payout with this ID, and those paid with this reference, or recorded with it by mistake. */
export const findPayouts = async (db: Db, query: string): Promise<ListedPayout[]> => {
  const read = readReference(query);
  return read.ok ? db.query<ListedPayout>(`${listedPayouts} where p.id = $1 or upper(p.settled_reference) = upper($2)
      or p.id in (select e.payout_id from rewards.payout_events e where upper(e.settled_reference) = upper($2)) order by p.channel, p.settled_reference is null, p.id`, [isUuid(query) ? query : null, read.reference]) : [];
};

export interface StaffPayout {
  id: string; status: PayoutStatus; channel: Channel; points: number; pointsPerAud: number; fee: number; amount: number; termsVersion: number; recipient: MaskedRecipient;
  customerId: string; email: string | null;
  /** Of the customer. */
  subject: string;
  requestedAt: Date; claimedAt: Date | null; unclearAt: Date | null; endedAt: Date | null;
  claimedBy: string | null; claimerName: string | null;
  reference: string | null; paidOn: string | null;
  /** Somebody else went on with it after it was first claimed. */
  isTakenOver: boolean;
  /** It was recorded as paid by mistake. */
  isCorrected: boolean;
  /** See `versionSql`. */
  version: number;
}
export const findStaffPayout = (db: Db, id: string): Promise<StaffPayout | undefined> => db.one<StaffPayout>(
  `select p.id, p.status, p.channel, p.points, p.points_per_aud as "pointsPerAud", p.fee, p.amount, p.terms_version as "termsVersion",
          json_build_object('name', p.masked_name, 'account', p.masked_account) as recipient, p.customer_id as "customerId", u.email, c.subject,
          p.requested_at as "requestedAt", p.claimed_at as "claimedAt", p.unclear_at as "unclearAt", p.ended_at as "endedAt",
          p.claimed_by as "claimedBy", ${actorSql("p.claimed_by", "s")} as "claimerName", p.settled_reference as reference, p.settled_on as "paidOn",
          exists (select 1 from rewards.payout_events t where t.payout_id = p.id and t.action = 'TakenOver') as "isTakenOver",
          exists (select 1 from rewards.payout_events t where t.payout_id = p.id and t.action = 'Corrected') as "isCorrected", ${versionSql} as version
     from rewards.payouts p join consumer.customers c on c.id = p.customer_id left join auth."user" u on u.id = c.subject left join auth."user" s on s.id = p.claimed_by
    where p.id = $1`, [id]);

export interface StaffPayoutEvent { action: PayoutAction; actor: string; reason: string | null; /** What a correction took back. */ reference: string | null; paidOn: string | null; createdAt: Date }
/** What happened to a payout, oldest first. The customer is not named. */
export const payoutHistory = (db: Db, id: string): Promise<StaffPayoutEvent[]> => db.query<StaffPayoutEvent>(
  `select e.action, case when e.actor_subject is null then 'System' when e.actor_subject = c.subject then 'Customer' else ${actorSql("e.actor_subject")} end as actor, e.reason,
          e.settled_reference as reference, e.settled_on as "paidOn", e.created_at as "createdAt"
     from rewards.payout_events e join rewards.payouts p on p.id = e.payout_id join consumer.customers c on c.id = p.customer_id left join auth."user" u on u.id = e.actor_subject
    where e.payout_id = $1 order by e.id`, [id]);

export interface CancelledBooking { componentId: string; status: ComponentStatus | "CancellationAccepted"; takenBack: number; toTakeBack: number }
/** The bookings that gave a customer available points and are cancelled or about to be, newest first. Nothing more is taken back once the account is closed. */
export const cancelledBookings = async (db: Db, customerId: string): Promise<CancelledBooking[]> => {
  const booked = await db.query<{ componentId: string; status: ComponentStatus; request: CancellationRequest | null; takenBack: number; toTakeBack: number }>(
    `select c.id as "componentId", c.status, c.cancellation_request as request, e."takenBack", e."toTakeBack"
       from (select award_id, case when exists (select 1 from consumer.customers where id = $1 and status = 'Closed') then 0 else sum(available) end as "toTakeBack", coalesce(-sum(available) filter (where kind = 'Reversed'), 0) as "takenBack"
               from rewards.entries where customer_id = $1 and award_id is not null group by award_id) e
       join rewards.awards a on a.id = e.award_id join booking.component_bookings c on c.id = a.component_booking_id
      where e."toTakeBack" <> 0 or e."takenBack" <> 0 order by a.id desc`, [customerId]);
  return booked.filter(({ status, request }) => isGoing(status, request))
    .map(({ request: _, status, ...booking }) => ({ ...booking, status: isStopped(status) ? status : "CancellationAccepted" }));
};

/** Whether a request ID already took a step, whatever its values. */
export const isStepTaken = async (db: Db, requestId: string): Promise<boolean> => await db.one("select 1 from rewards.payout_events where request_id = $1", [requestId]) !== undefined;
export const isReferenceUsed = async (db: Db, channel: Channel, reference: string): Promise<boolean> =>
  await db.one("select 1 from rewards.payouts where channel = $1 and upper(settled_reference) = upper($2)", [channel, reference]) !== undefined;
