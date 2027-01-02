import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";

/** What makes a problem the same one. */
export const caseKey = ({ scope, key, reason }: { scope: string; key: string[]; reason: string }): string => `${scope}:${sha256Hex([...key, reason].join("\u001f")).toUpperCase()}`;

/** Opens a problem case for staff. The scope and key identify the problem, so it is only opened once until staff resolve it. Returns its ID when it is new. */
export const openCase = async (
  db: Db, now: Date, problem: { scope: string; key: string[]; componentId: string | null; category: string; reason: string; /** The order of eSIMs that it is about. */ esimOrderId?: string },
): Promise<string | undefined> => (await db.one<{ id: string }>(
  `insert into booking.operational_cases (id, component_booking_id, dedupe_key, category, reason, created_at, esim_order_id)
   values ($1, $2, $3, $4, $5, $6, $7) on conflict (dedupe_key) where resolved_at is null do nothing returning id`,
  [uuidv7(now), problem.componentId, caseKey(problem),
    problem.category, problem.reason, now, problem.esimOrderId ?? null]))?.id;

/** Cases that end the checks of a booking with its supplier. */
export const gaveUpCategory = "Reconciliation";

/** Cases about a cancellation that the supplier accepted but did not finish. */
export const cancellationCategory = "Cancellation";
export const openCancellationCases = (db: Db, componentId: string) => db.query<{ id: string }>(
  "select id from booking.operational_cases where component_booking_id = $1 and category = $2 and resolved_at is null", [componentId, cancellationCategory]);

/** Cases about points that do not fit their booking. They are about the points alone, so they keep none of them waiting. */
export const pointsCheckCategory = "PointsCheck";

const maximumResults = 50;

export interface ProblemCase {
  id: string; category: string; reason: string; checkoutId: string | null; componentBookingId: string | null; createdAt: Date;
  /** The number of the eSIM order that it is about. */
  esimOrder: string | null;
  /** The name of whoever is dealing with it, or their account ID when the account is gone. */
  assignedTo: string | null;
  resolvedAt: Date | null;
}
const casesSql = `
  select k.id, k.category, k.reason, k.checkout_id as "checkoutId", k.component_booking_id as "componentBookingId", k.created_at as "createdAt", e.reference as "esimOrder",
         coalesce(u.name, k.assigned_to) as "assignedTo", k.resolved_at as "resolvedAt"
    from (select id, 'Checkout' as category, reason, checkout_session_id as checkout_id, component_booking_id, created_at, assigned_to, resolved_at, null::uuid as esim_order_id
            from booking.booking_recovery_cases
          union all
          select o.id, o.category, o.reason, c.checkout_session_id, o.component_booking_id, o.created_at, o.assigned_to, o.resolved_at, o.esim_order_id
            from booking.operational_cases o left join booking.component_bookings c on c.id = o.component_booking_id) k
    left join auth."user" u on u.id = k.assigned_to left join esim.orders e on e.id = k.esim_order_id`;

/** Checkout problems and later supplier-check problems: the open ones newest first, or the ones resolved last. */
export const listProblemCases = (
  db: Db, { checkoutId = null, isResolved = false }: { checkoutId?: string | null; isResolved?: boolean } = {},
) => db.query<ProblemCase>(
  `${casesSql} where ($1::uuid is null or k.checkout_id = $1) and (k.resolved_at is not null) = $2
    order by coalesce(k.resolved_at, k.created_at) desc, k.id limit ${maximumResults}`,
  [checkoutId, isResolved]);

export const findProblemCase = (db: Db, id: string) => db.one<ProblemCase>(`${casesSql} where k.id = $1`, [id]);

export interface CaseEvent { action: "Assigned" | "Unassigned" | "Commented" | "Resolved"; actor: string; assignedTo: string | null; note: string | null; createdAt: Date }
export const caseHistory = (db: Db, id: string) => db.query<CaseEvent>(
  `select e.action, coalesce(actor.name, e.actor_subject) as actor, coalesce(assignee.name, e.assigned_to) as "assignedTo", e.note, e.created_at as "createdAt"
     from booking.problem_case_events e
     left join auth."user" actor on actor.id = e.actor_subject left join auth."user" assignee on assignee.id = e.assigned_to
    where e.case_id = $1 order by e.created_at, e.id`, [id]);

/** Staff who can be given a case. */
export const caseWorkers = (db: Db) => db.query<{ id: string; name: string }>(
  `select id, name from auth."user" where 'support-agent' = any(string_to_array(roles, ',')) order by name, id`);

export type CaseChange = { action: "assign"; to: string | null } | { action: "comment"; note: string } | { action: "resolve"; note: string };

export const addCaseEvent = (db: Db, now: Date, id: string, actor: string, change: CaseChange): Promise<number> => db.run(
  `insert into booking.problem_case_events (id, case_id, action, actor_subject, assigned_to, note, created_at) values ($1, $2, $3, $4, $5, $6, $7)`,
  [uuidv7(now), id, change.action === "assign" ? (change.to ? "Assigned" : "Unassigned") : change.action === "comment" ? "Commented" : "Resolved",
    actor, change.action === "assign" ? change.to : null, change.action === "assign" ? null : change.note, now]);

/** Changes a case and records who did it. Returns false when it was already resolved. Comments can still be added then. */
export const changeCase = (db: Db, now: Date, id: string, actor: string, change: CaseChange): Promise<boolean> => db.transaction(async (tx) => {
  if (change.action !== "comment") {
    const [set, value] = change.action === "assign" ? ["assigned_to = $2", change.to] : ["resolved_at = $2", now];
    let changed = 0;
    for (const table of ["booking.booking_recovery_cases", "booking.operational_cases"]) {
      changed += await tx.run(`update ${table} set ${set} where id = $1 and resolved_at is null`, [id, value]);
    }
    if (changed === 0) return false;
  }
  await addCaseEvent(tx, now, id, actor, change);
  return true;
});
