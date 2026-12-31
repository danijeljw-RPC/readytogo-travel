import type { Services } from "../lib/api.ts";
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
/**
 * Staff only decide once nothing else will: no payment or booking is under way, nobody works on its case, and no refund is known that the points would follow.
 * A booking the supplier never confirmed stays pending when its checks have given up, which opens a case.
 */
const problemSql = `case
    when t.redemption_id is not null then 'redemption_settled'
    when d.status = 'Held' then case
      when not (s.status = 'RequiresSupport' or s.status = 'BookingPending' and exists (
          select 1 from booking.operational_cases o where o.component_booking_id = d.component_booking_id and o.category = 'Reconciliation'))
        or exists (select 1 from booking.reconciliation_work w where w.component_booking_id = d.component_booking_id and w.status <> 'Completed') then 'redemption_under_way'
      when exists (select 1 from booking.booking_recovery_cases k where k.checkout_session_id = s.id and k.resolved_at is null)
        or exists (select 1 from booking.operational_cases o where o.component_booking_id = d.component_booking_id and o.resolved_at is null) then 'redemption_case_open' end
    when d.status <> 'Taken' or c.status is null or c.status not in ('Cancelled', 'Failed', 'RefundRequired')
      or exists (select 1 from booking.refunds r where r.component_booking_id = c.id and r.currency = 'AUD' and coalesce(r.amount, r.paid_amount) is not null) then 'redemption_decided' end`;
const redemptionsSql = `select d.id, d.customer_id as "customerId", d.checkout_session_id as "checkoutId", d.component_booking_id as "componentId", d.status, d.points, d.amount,
    d.points_back as "pointsBack", d.voucher_code as "voucherCode", d.created_at as "heldAt", d.taken_at as "takenAt", d.returning_at as "returningAt", d.returned_at as "returnedAt",
    case when t.redemption_id is not null then json_build_object('points', t.points_back, 'reason', t.reason, 'actor', ${actorSql("t.created_by")}, 'createdAt', t.created_at) end as settlement,
    ${problemSql} as problem, concat_ws('-', d.status, c.status) as mark
  from rewards.redemptions d
  left join booking.checkout_sessions s on s.id = d.checkout_session_id left join booking.component_bookings c on c.id = d.component_booking_id
  left join rewards.redemption_settlements t on t.redemption_id = d.id left join auth."user" u on u.id = t.created_by`;
export const findStaffRedemption = (db: Db, id: string): Promise<StaffRedemption | undefined> => db.one<StaffRedemption>(`${redemptionsSql} where d.id = $1`, [id]);
/** The points used by a customer, or at a checkout, newest first. */
export const listRedemptions = (db: Db, of: { customerId: string } | { checkoutId: string }, offset: number, limit: number): Promise<StaffRedemption[]> => db.query<StaffRedemption>(
  `${redemptionsSql} where ${"customerId" in of ? "d.customer_id" : "d.checkout_session_id"} = $1 order by d.created_at desc, d.id desc offset $2 limit $3`,
  ["customerId" in of ? of.customerId : of.checkoutId, offset, limit]);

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
export async function settlementProblem(db: Db, staffSubject: string, { redemptionId, pointsBack, reason, mark }: Settlement): Promise<string | null> {
  const found = await findStaffRedemption(db, redemptionId);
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
  const found = await findStaffRedemption(db, redemptionId);
  if (!found) return refused("redemption_not_found");
  const result = await db.transaction(async (tx): Promise<SettleResult> => {
    // In the order in which every save of a checkout takes them, so whoever comes second sees what the first one did.
    await lockMember(tx, found.customerId);
    await tx.run("select 1 from booking.checkout_sessions where id = $1 for no key update", [found.checkoutId]);
    const earlier = await tx.one<{ redemptionId: string; pointsBack: number; reason: string; by: string }>(
      `select redemption_id as "redemptionId", points_back as "pointsBack", reason, created_by as by from rewards.redemption_settlements where request_id = $1`, [requestId]);
    if (earlier) {
      return earlier.redemptionId === redemptionId && earlier.pointsBack === pointsBack && earlier.reason === reason && earlier.by === staffSubject ? { ok: true } : refused("rewards_request_reused");
    }
    const redemption = await lockOpen(tx, found.checkoutId);
    const problem = await settlementProblem(tx, staffSubject, input);
    if (problem) return refused(problem);
    // Only the open one of a checkout can be settled.
    if (redemption?.id !== redemptionId) return refused("redemption_decided");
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
