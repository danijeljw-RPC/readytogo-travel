import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import type { EsimGoClient, PlanState } from "./esim-go.ts";
import { SupplierError } from "../suppliers/http.ts";

// How a delivered eSIM stands. eSIM Go asks not to be polled, so it is asked when somebody looks.

const minute = 60_000;
const profiles = ["Released", "Downloaded", "Installed", "Unavailable", "Deactivated"] as const;
const plans = ["Processing", "Queued", "Active", "Depleted", "Expired", "Revoked", "Lapsed"] as const;
const known = <T extends string>(names: readonly T[], said: string | null): T | null => names.find((name) => name.toLowerCase() === said?.toLowerCase()) ?? null;

export interface StateRow { profile: (typeof profiles)[number] | null; wasInstalled: boolean; plan: (typeof plans)[number] | null; readAt: Date | null; initialBytes: number | null; remainingBytes: number | null; isUnlimited: boolean | null; startsAt: Date | null; endsAt: Date | null }
/** Used: there is no data left. Unusable: the supplier has taken it out of use. */
export type EsimState = "Preparing" | "Failed" | "Refunded" | "Ready" | "Installed" | "Active" | "Used" | "Expired" | "Unusable";

export function stateOf(delivery: "Preparing" | "Ready" | "Failed", isRefunded: boolean, row: StateRow | undefined, now: Date): EsimState {
  if (delivery !== "Ready") return delivery;
  if (isRefunded) return "Refunded";
  const isOver = row?.endsAt && row.endsAt <= now && (row.plan === "Active" || row.plan === "Depleted");
  if (isOver || row?.plan === "Expired" || row?.plan === "Lapsed") return "Expired";
  // A report that nothing is left can come before the supplier's own answers say so.
  if (row?.plan === "Depleted" || (row?.plan === "Active" && row.remainingBytes === 0 && row.isUnlimited !== true)) return "Used";
  if (row?.plan === "Revoked" || row?.profile === "Unavailable" || row?.profile === "Deactivated") return "Unusable";
  if (row?.plan === "Active") return "Active";
  return row?.profile === "Installed" ? "Installed" : "Ready";
}
/** In megabytes of a million bytes, as the supplier sells them. */
export interface Usage { totalMegabytes: number | null; leftMegabytes: number | null; isUnlimited: boolean | null; startsAt: Date | null; endsAt: Date | null }
/** What the supplier last said was used. Null when it said nothing of it. */
export function usageOf(row: StateRow | undefined): Usage | null {
  if (!row || (row.remainingBytes === null && row.isUnlimited === null && row.endsAt === null)) return null;
  const { isUnlimited, startsAt, endsAt } = row;
  const megabytes = (bytes: number | null) => (bytes === null || isUnlimited ? null : bytes / 1e6);
  return { totalMegabytes: megabytes(row.initialBytes), leftMegabytes: megabytes(row.remainingBytes), isUnlimited, startsAt, endsAt };
}
/** Null when nobody told us. One that was installed once counts, because it may not install again. */
export const wasInstalled = (row: StateRow | undefined): boolean | null =>
  (row?.wasInstalled ? true : !row?.readAt || (row.profile === null && row.plan === null) ? null : false);

export const statesOf = async (db: Db, unitIds: string[]): Promise<Map<string, StateRow>> => new Map((await db.query<StateRow & { unitId: string }>(
  `select unit_id as "unitId", profile, was_installed as "wasInstalled", plan, read_at as "readAt",
     initial_bytes as "initialBytes", remaining_bytes as "remainingBytes", is_unlimited as "isUnlimited", starts_at as "startsAt", ends_at as "endsAt" from esim.esim_states where unit_id = any($1::uuid[])`, [unitIds])).map((row) => [row.unitId, row]));

/** An eSIM is in use while any of its plans is, and goes on with the next one once one is over. */
export const stateWith = (own: EsimState, topUps: EsimState[]): EsimState =>
  (own === "Preparing" || own === "Failed" || own === "Refunded" || own === "Unusable" ? own : topUps.includes("Active") ? "Active" : (own === "Used" || own === "Expired") && topUps.includes("Ready") ? "Installed" : own);

interface PlanOnEsim { unitId: string; sku: string; assignment: string | null }
/** The plan that the eSIM came with, and then its top-ups, oldest first. */
const plansOnEsim = (db: Db, esimUnitId: string): Promise<PlanOnEsim[]> => db.query<PlanOnEsim>(
  `select p.unit_id as "unitId", s.sku, coalesce(t.assignment, x.assignment) as assignment from esim.plans_on_esims p join esim.supplier_orders s on s.id = p.supplier_order_id
     left join esim.esim_states x on x.unit_id = p.unit_id left join esim.delivered_top_ups t on t.unit_id = p.unit_id
    where p.esim_unit_id = $1 order by p.unit_id <> p.esim_unit_id, p.delivered_at, p.unit_id`, [esimUnitId]);
/** Finds our plans among those on the eSIM: by their reference, or while that is not known, the oldest of the same bundle that is nobody else's. */
function matched(ours: PlanOnEsim[], found: PlanState[]): { plans: Map<string, PlanState>; others: PlanState[] } {
  const known = new Set(ours.map(({ assignment }) => assignment).filter((one) => one !== null));
  const free = found.filter(({ assignment }) => assignment === null || !known.has(assignment));
  const plans = new Map<string, PlanState>();
  for (const { unitId, sku, assignment } of ours) {
    const index = free.findIndex((one) => one.sku === sku);
    const plan = assignment !== null ? found.find((one) => one.assignment === assignment) : index < 0 ? undefined : free.splice(index, 1)[0];
    if (plan) plans.set(unitId, plan);
  }
  return { plans, others: free };
}

/** Writes down how a plan stands. Data is only ever used up, so a report that came in while we asked can know more. */
const savePlan = (tx: Db, unitId: string, plan: PlanState | undefined, at: Date) => tx.run(
  `insert into esim.esim_states as s (unit_id, plan, assignment, initial_bytes, remaining_bytes, is_unlimited, starts_at, ends_at, read_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
   on conflict (unit_id) do update set plan = coalesce(excluded.plan, s.plan), assignment = coalesce(excluded.assignment, s.assignment), initial_bytes = excluded.initial_bytes,
     remaining_bytes = case when s.assignment = excluded.assignment and excluded.remaining_bytes is not null then least(excluded.remaining_bytes, s.remaining_bytes) else excluded.remaining_bytes end,
     is_unlimited = excluded.is_unlimited, starts_at = excluded.starts_at, ends_at = excluded.ends_at, read_at = excluded.read_at`,
  [unitId, known(plans, plan?.state ?? null), plan?.assignment ?? null, plan?.initialBytes ?? null, plan?.remainingBytes ?? null, plan?.isUnlimited ?? null, plan?.startsAt ?? null, plan?.endsAt ?? null, at]);

/** Asks the supplier how an eSIM and everything on it stand, at most once a minute. Without an answer, what was known stays. */
export async function readState({ db, now, esims: { client } }: Pick<Services, "db" | "now" | "esims">, esimUnitId: string): Promise<void> {
  if (!client) return;
  const at = now();
  const mayAsk = await db.run(
    `insert into esim.esim_states as s (unit_id, asked_at) select unit_id, $2 from esim.delivered_esims where unit_id = $1
     on conflict (unit_id) do update set asked_at = excluded.asked_at where s.asked_at is null or s.asked_at <= $3`, [esimUnitId, at, new Date(at.getTime() - minute)]) > 0;
  if (!mayAsk) return;
  const { iccid } = (await db.one<{ iccid: string }>("select iccid from esim.delivered_esims where unit_id = $1", [esimUnitId]))!;
  try {
    const [profile, found] = await Promise.all([client.profile(iccid), client.plansOn(iccid)]);
    await db.transaction(async (tx) => {
      const isNewest = await tx.run("update esim.esim_states set profile = $2, first_installed_at = coalesce($3, first_installed_at) where unit_id = $1 and asked_at = $4", [esimUnitId, known(profiles, profile.status), profile.firstInstalledAt, at]) > 0;
      if (!isNewest) return;
      const ours = await plansOnEsim(tx, esimUnitId);
      const { plans: standing } = matched(ours, found);
      for (const { unitId, assignment } of ours) {
        // One that was there before and is left out now stays as it was.
        if (standing.has(unitId) || assignment === null) await savePlan(tx, unitId, standing.get(unitId), at);
      }
    });
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
  }
}

/** Looks on the eSIM for a top-up that was just ordered. Null while it is not there. One of the same plan can be from another order, so only the order's own reference tells. */
export async function findTopUp(client: EsimGoClient, db: Db, { esimUnitId, iccid, sku, reference }: { esimUnitId: string; iccid: string; sku: string; reference: string }): Promise<PlanState & { assignment: string } | null> {
  const { others } = matched(await plansOnEsim(db, esimUnitId), await client.plansOn(iccid));
  return others.find((one): one is PlanState & { assignment: string } =>
    one.sku === sku && (one.assignment === reference || one.assignment?.startsWith(`${reference}-`) === true) && known(plans, one.state) !== "Revoked") ?? null;
}
/** Keeps a top-up that was found on its eSIM, with the reminders that the customer wants there. */
export async function saveTopUp(tx: Db, { unitId, esimUnitId, supplierOrderId }: { unitId: string; esimUnitId: string; supplierOrderId: number }, plan: PlanState & { assignment: string }, at: Date): Promise<boolean> {
  const isNew = await tx.run(
    "insert into esim.delivered_top_ups (unit_id, esim_unit_id, supplier_order_id, assignment, delivered_at) values ($1, $2, $3, $4, $5) on conflict (esim_unit_id, assignment) do nothing", [unitId, esimUnitId, supplierOrderId, plan.assignment, at]) > 0;
  if (!isNew) return false;
  await savePlan(tx, unitId, plan, at);
  await tx.run("insert into esim.usage_alerts (unit_id, kind, is_on, changed_at) select $1, kind, is_on, $3 from esim.usage_alerts where unit_id = $2", [unitId, esimUnitId, at]);
  return true;
}
