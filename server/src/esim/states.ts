import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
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

/** Asks the supplier, at most once a minute for each eSIM. Without an answer, what was known stays. */
export async function readState({ db, now, esims: { client } }: Pick<Services, "db" | "now" | "esims">, unitId: string): Promise<void> {
  if (!client) return;
  const at = now();
  const mayAsk = await db.run(
    `insert into esim.esim_states as s (unit_id, asked_at) select unit_id, $2 from esim.delivered_esims where unit_id = $1
     on conflict (unit_id) do update set asked_at = excluded.asked_at where s.asked_at is null or s.asked_at <= $3`, [unitId, at, new Date(at.getTime() - minute)]) > 0;
  if (!mayAsk) return;
  const { iccid, sku } = (await db.one<{ iccid: string; sku: string }>("select d.iccid, s.sku from esim.delivered_esims d join esim.supplier_orders s on s.id = d.supplier_order_id where d.unit_id = $1", [unitId]))!;
  try {
    const [profile, plan] = await Promise.all([client.profile(iccid), client.planOn(iccid, sku)]);
    // A report can come in while we ask, and data is only ever used up.
    await db.run(
      `update esim.esim_states set profile = $2, first_installed_at = coalesce($3, first_installed_at), plan = coalesce($4, plan), initial_bytes = $5,
              remaining_bytes = case when assignment = $11 and $6::bigint is not null then least($6, remaining_bytes) else $6 end, is_unlimited = $7, starts_at = $8, ends_at = $9, read_at = $10, assignment = $11
        where unit_id = $1 and asked_at = $10`,
      [unitId, known(profiles, profile.status), profile.firstInstalledAt, known(plans, plan?.state ?? null), plan?.initialBytes ?? null, plan?.remainingBytes ?? null, plan?.isUnlimited ?? null, plan?.startsAt ?? null, plan?.endsAt ?? null, at, plan?.assignment ?? null]);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
  }
}
