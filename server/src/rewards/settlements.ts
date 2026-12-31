import { isLookedForNow } from "../booking/lost-orders.ts";
import { type Db, isUniqueViolation } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { lockMember } from "./members.ts";
import { lockOpen, type RedemptionServices, returnPointsOf, startReturning, type Status, take } from "./redemptions.ts";
import { reasonProblem } from "./settings.ts";
import { actorSql } from "./staff.ts";

// What staff see of points used at checkout, and how they settle those that nothing else can decide.

export interface StaffRedemption {
  id: string; customerId: string; checkoutId: string; componentId: string;
  status: Status; points: number; amount: number;
  /** How many go back, or went. Null while none do. */
  pointsBack: number | null;
  voucherCode: string;
  heldAt: Date; takenAt: Date | null; returningAt: Date | null; returnedAt: Date | null;
  settlement: { points: number; reason: string; actor: string; createdAt: string } | null;
  /** Why staff cannot settle it, or null when they can. */
  problem: string | null;
  /** Tells whether things still are as somebody saw them. */
  mark: string;
}
const hasOpenCase = `(exists (select 1 from booking.booking_recovery_cases k where k.checkout_session_id = d.checkout_session_id and k.resolved_at is null)
  or exists (select 1 from booking.operational_cases o where o.component_booking_id = d.component_booking_id and o.resolved_at is null))`;
/**
 * Staff only decide once nothing else will: no payment or booking is under way or looked for, nobody works on its case, and no refund is known that the points
 * would follow. A booking the supplier never confirmed stays pending when its checks have given up, which opens a case.
 */
const problemSql = `case
    when t.redemption_id is not null then 'redemption_settled'
    when d.status = 'Held' then case
      when not (s.status = 'RequiresSupport' or s.status = 'BookingPending' and exists (
          select 1 from booking.operational_cases o where o.component_booking_id = d.component_booking_id and o.category = 'Reconciliation'))
        or ${isLookedForNow("$1::timestamptz")}
        or exists (select 1 from booking.reconciliation_work w where w.component_booking_id = d.component_booking_id and w.status <> 'Completed') then 'redemption_under_way'
      when ${hasOpenCase} then 'redemption_case_open' end
    when d.status <> 'Taken' or c.status is null or c.status not in ('Cancelled', 'Failed', 'RefundRequired')
      or r.currency = 'AUD' and coalesce(r.amount, r.paid_amount) is not null then 'redemption_decided'
    when ${hasOpenCase} then 'redemption_case_open' end`;
/** All that staff may have looked at, so that nothing of it changes unseen between the form and the decision. */
const markSql = `md5(jsonb_build_array(d.status, s.status, c.status, r.amount, r.paid_amount, r.currency, (
    select jsonb_build_array(count(*), max(k.id::text), max(k.created_at), max(k.resolved_at)) from (
      select id, created_at, resolved_at from booking.booking_recovery_cases where checkout_session_id = d.checkout_session_id
      union all select id, created_at, resolved_at from booking.operational_cases where component_booking_id = d.component_booking_id) k))::text)`;
const redemptionsSql = `select d.id, d.customer_id as "customerId", d.checkout_session_id as "checkoutId", d.component_booking_id as "componentId", d.status, d.points, d.amount,
    d.points_back as "pointsBack", d.voucher_code as "voucherCode", d.created_at as "heldAt", d.taken_at as "takenAt", d.returning_at as "returningAt", d.returned_at as "returnedAt",
    case when t.redemption_id is not null then json_build_object('points', t.points_back, 'reason', t.reason, 'actor', ${actorSql("t.created_by")}, 'createdAt', t.created_at) end as settlement,
    ${problemSql} as problem, ${markSql} as mark
  from rewards.redemptions d
  left join booking.checkout_sessions s on s.id = d.checkout_session_id left join booking.component_bookings c on c.id = d.component_booking_id
  left join booking.refunds r on r.component_booking_id = d.component_booking_id
  left join rewards.redemption_settlements t on t.redemption_id = d.id left join auth."user" u on u.id = t.created_by`;
export const findStaffRedemption = (db: Db, now: Date, id: string): Promise<StaffRedemption | undefined> => db.one<StaffRedemption>(`${redemptionsSql} where d.id = $2`, [now, id]);
/** The points used by a customer, or at a checkout, newest first. */
export const listRedemptions = (db: Db, now: Date, of: { customerId: string } | { checkoutId: string }, offset: number, limit: number): Promise<StaffRedemption[]> => db.query<StaffRedemption>(
  `${redemptionsSql} where ${"customerId" in of ? "d.customer_id" : "d.checkout_session_id"} = $2 order by d.created_at desc, d.id desc offset $3 limit $4`,
  [now, "customerId" in of ? of.customerId : of.checkoutId, offset, limit]);

export interface OpenRedemptions { bookings: number; points: number; amount: number }
/** The points of all members that are held for bookings, or that wait for their voucher to be switched off. */
export const openRedemptions = async (db: Db): Promise<Record<"held" | "returning", OpenRedemptions>> => {
  const found = await db.query<OpenRedemptions & { status: Status }>(
    `select status, count(*) as bookings, sum(coalesce(points_back, points)) as points, round(sum(amount * coalesce(points_back, points) / points), 2) as amount
       from rewards.redemptions where status in ('Held', 'Returning') group by status`);
  const of = (status: Status) => found.find((each) => each.status === status) ?? { bookings: 0, points: 0, amount: 0 };
  return { held: of("Held"), returning: of("Returning") };
};

export interface Settlement {
  redemptionId: string;
  /** From none to all of those used. */
  pointsBack: number;
  reason: string;
  /** Of the redemption as staff saw it. */
  mark: string;
}
export type SettleResult = { ok: true } | { ok: false; code: string };
const refused = (code: string) => ({ ok: false, code }) as const;

/** Why this cannot be settled as things stand, or null. The staff pages ask the same before a preview. */
export async function settlementProblem(db: Db, now: Date, staffSubject: string, { redemptionId, pointsBack, reason, mark }: Settlement): Promise<string | null> {
  const found = await findStaffRedemption(db, now, redemptionId);
  if (!found) return "redemption_not_found";
  const owner = (await db.one<{ subject: string; status: string }>("select subject, status from consumer.customers where id = $1", [found.customerId]))!;
  if (owner.subject === staffSubject) return "rewards_own_points";
  if (found.problem) return found.problem;
  if (found.mark !== mark) return "redemption_changed";
  if (!(pointsBack >= 0 && pointsBack <= found.points && Math.round(pointsBack * 1000) / 1000 === pointsBack)) return "redemption_points_invalid";
  if (pointsBack > 0 && owner.status === "Closed") return "rewards_account_closed";
  return reasonProblem(reason);
}

/** Whether a request ID already settled something, whatever its values. */
export const isSettled = async (db: Db, requestId: string): Promise<boolean> =>
  await db.one("select 1 from rewards.redemption_settlements where request_id = $1", [requestId]) !== undefined;

/** Staff decide how many points come back. A request ID is used once: sending it again gets the first answer. */
export async function settle(services: RedemptionServices, staffSubject: string, input: Settlement, requestId: string): Promise<SettleResult> {
  if (!isUuid(requestId)) return refused("rewards_request_invalid");
  const { db, now } = services;
  const { redemptionId, pointsBack } = input;
  const reason = input.reason.trim();
  const found = await findStaffRedemption(db, now(), redemptionId);
  if (!found) return refused("redemption_not_found");
  const result = await db.transaction(async (tx): Promise<SettleResult> => {
    // Every save of a checkout with points takes this lock first, so whoever comes second sees what the first one did.
    await lockMember(tx, found.customerId);
    const earlier = await tx.one<{ redemptionId: string; pointsBack: number; reason: string; by: string }>(
      `select redemption_id as "redemptionId", points_back as "pointsBack", reason, created_by as by from rewards.redemption_settlements where request_id = $1`, [requestId]);
    if (earlier) {
      return earlier.redemptionId === redemptionId && earlier.pointsBack === pointsBack && earlier.reason === reason && earlier.by === staffSubject ? { ok: true } : refused("rewards_request_reused");
    }
    const problem = await settlementProblem(tx, now(), staffSubject, input);
    if (problem) return refused(problem);
    // It is Held or Taken, and a checkout has only one such.
    const redemption = (await lockOpen(tx, found.checkoutId))!;
    const at = now();
    // Points that come back in part were used, as far as the ledger goes. All of them can simply be let go.
    if (redemption.status === "Held" && pointsBack < redemption.points) await take(tx, redemption, at);
    if (pointsBack > 0) await startReturning(tx, redemption, pointsBack, at);
    await tx.run(
      "insert into rewards.redemption_settlements (redemption_id, request_id, points_back, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6)",
      [redemptionId, requestId, pointsBack, reason, staffSubject, at]);
    return { ok: true };
  }).catch((error: unknown) => {
    // The same form for another customer's points, whose row is another lock, came first.
    if (isUniqueViolation(error)) return refused("rewards_request_reused");
    throw error;
  });
  if (result.ok) await returnPointsOf(services, found.checkoutId);
  return result;
}
