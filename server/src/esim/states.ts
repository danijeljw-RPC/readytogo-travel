import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { SupplierError } from "../suppliers/http.ts";

// How a delivered eSIM stands. eSIM Go asks not to be polled, so it is asked when somebody looks.

const minute = 60_000;
const profiles = ["Released", "Downloaded", "Installed", "Unavailable", "Deactivated"] as const;
const plans = ["Processing", "Queued", "Active", "Depleted", "Expired", "Revoked", "Lapsed"] as const;
const known = <T extends string>(names: readonly T[], said: string | null): T | null => names.find((name) => name.toLowerCase() === said?.toLowerCase()) ?? null;

export interface StateRow { profile: (typeof profiles)[number] | null; firstInstalledAt: Date | null; plan: (typeof plans)[number] | null; readAt: Date | null }
/** Used: there is no data left. Unusable: the supplier has taken it out of use. */
export type EsimState = "Preparing" | "Failed" | "Refunded" | "Ready" | "Installed" | "Active" | "Used" | "Expired" | "Unusable";

export function stateOf(delivery: "Preparing" | "Ready" | "Failed", isRefunded: boolean, row: StateRow | undefined): EsimState {
  if (delivery !== "Ready") return delivery;
  if (isRefunded) return "Refunded";
  if (row?.plan === "Depleted") return "Used";
  if (row?.plan === "Expired" || row?.plan === "Lapsed") return "Expired";
  if (row?.plan === "Revoked" || row?.profile === "Unavailable" || row?.profile === "Deactivated") return "Unusable";
  if (row?.plan === "Active") return "Active";
  return row?.profile === "Installed" ? "Installed" : "Ready";
}
/** Null when nobody told us. One that was installed once counts, because it may not install again. */
export const wasInstalled = (row: StateRow | undefined): boolean | null =>
  (!row?.readAt || (row.profile === null && row.plan === null) ? null : row.firstInstalledAt !== null || row.profile === "Installed" || ["Active", "Depleted", "Expired"].includes(row.plan ?? ""));

export const statesOf = async (db: Db, unitIds: string[]): Promise<Map<string, StateRow>> => new Map((await db.query<StateRow & { unitId: string }>(
  `select unit_id as "unitId", profile, first_installed_at as "firstInstalledAt", plan, read_at as "readAt" from esim.esim_states where unit_id = any($1::uuid[])`, [unitIds])).map((row) => [row.unitId, row]));

/** Asks the supplier, at most once a minute for each eSIM. Without an answer, what was known stays. */
export async function readState({ db, now, esims: { client } }: Pick<Services, "db" | "now" | "esims">, unitId: string): Promise<void> {
  if (!client) return;
  const at = now();
  const mayAsk = await db.run(
    `insert into esim.esim_states as s (unit_id, asked_at) select unit_id, $2 from esim.delivered_esims where unit_id = $1
     on conflict (unit_id) do update set asked_at = excluded.asked_at where s.asked_at <= $3`, [unitId, at, new Date(at.getTime() - minute)]) > 0;
  if (!mayAsk) return;
  const { iccid, sku } = (await db.one<{ iccid: string; sku: string }>("select d.iccid, s.sku from esim.delivered_esims d join esim.supplier_orders s on s.id = d.supplier_order_id where d.unit_id = $1", [unitId]))!;
  try {
    const [profile, plan] = await Promise.all([client.profile(iccid), client.planOn(iccid, sku)]);
    await db.run(
      `update esim.esim_states set profile = $2, first_installed_at = coalesce($3, first_installed_at), plan = coalesce($4, plan), initial_bytes = $5, remaining_bytes = $6, is_unlimited = $7, starts_at = $8, ends_at = $9, read_at = $10
        where unit_id = $1 and asked_at = $10`,
      [unitId, known(profiles, profile.status), profile.firstInstalledAt, known(plans, plan?.state ?? null), plan?.initialBytes ?? null, plan?.remainingBytes ?? null, plan?.isUnlimited ?? null, plan?.startsAt ?? null, plan?.endsAt ?? null, at]);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
  }
}
