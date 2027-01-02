import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { SupplierError } from "../suppliers/http.ts";
import { refundedSql } from "./claims.ts";
import { accountOf } from "./imports.ts";
import { plansIn, planOut } from "./shop-plans.ts";

// Which plans can go on an eSIM that a customer already has. Only the supplier that issued it can say so, and it is asked each time.

type TopUpServices = Pick<Services, "db" | "now" | "esims" | "esimTopUpsEnabled">;
export type Refusal = { ok: false; status: 400 | 404 | 409; code: string };
export const refused = (status: Refusal["status"], code: string): Refusal => ({ ok: false, status, code });

/** On one page. Ten requests a second are allowed for everybody together. */
const mostAsked = 12;
const atOnce = 4;

interface Target { iccid: string; accountId: number; coverageId: number; profile: string | null; isRefunded: boolean; isUnusable: boolean }
/** The eSIM, if this customer has it and more data can go on it. */
async function findTarget({ db, now, esims, esimTopUpsEnabled }: TopUpServices, customerId: string, unitId: string): Promise<{ ok: true; target: Target } | Refusal> {
  const found = await db.one<Omit<Target, "iccid"> & { iccid: string | null }>(
    `select d.iccid, s.account_id as "accountId", v.coverage_id as "coverageId", v.profile, ${refundedSql} as "isRefunded",
            coalesce(x.plan = 'Revoked' or x.profile in ('Unavailable', 'Deactivated'), false) as "isUnusable"
       from esim.order_units u join esim.orders o on o.id = u.order_id join esim.quotes q on q.id = o.quote_id and q.top_up_of is null
       join esim.quote_units n on n.quote_id = q.id and n.number = u.number join esim.product_versions v on v.id = n.version_id
       left join esim.delivered_esims d on d.unit_id = u.id left join esim.supplier_orders s on s.id = d.supplier_order_id left join esim.esim_states x on x.unit_id = u.id
      where u.id = $1 and o.customer_id = $2 and o.status = 'Paid'`, [unitId, customerId]);
  if (!found) return refused(404, "esim_not_found");
  const { iccid } = found;
  if (!esimTopUpsEnabled) return refused(409, "top_up_unavailable");
  if (iccid === null) return refused(409, "esim_not_ready");
  if (found.isRefunded) return refused(409, "esim_refunded");
  // Another supplier, or another account there, knows nothing of this eSIM.
  if (found.isUnusable || found.accountId !== await accountOf(db, esims, now())) return refused(409, "top_up_unavailable");
  return { ok: true, target: { ...found, iccid } };
}

/** Why this plan cannot go on this eSIM. Null when the supplier says that it can. */
export async function topUpProblem(services: TopUpServices, customerId: string, unitId: string, planId: string): Promise<Refusal | null> {
  const found = await findTarget(services, customerId, unitId);
  if (!found.ok) return found;
  const product = await services.db.one<{ sku: string; accountId: number }>(`select sku, account_id as "accountId" from esim.products where id = $1`, [planId]);
  if (product?.accountId !== found.target.accountId) return refused(409, "top_up_incompatible");
  const fits = await isCompatible(services, found.target.iccid, product.sku);
  return fits === null ? refused(409, "supply_unavailable") : fits ? null : refused(409, "top_up_incompatible");
}
/** Null when nobody can say now. The supplier can also turn the question down, such as for a bundle that it has no more. */
export async function isCompatible({ esims: { client } }: Pick<Services, "esims">, iccid: string, sku: string, whenTurnedDown: false | null = null): Promise<boolean | null> {
  if (!client) return null;
  try {
    return await client.isCompatible(iccid, sku);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return error.kind === "NotFound" || error.kind === "Rejected" ? whenTurnedDown : null;
  }
}

/** A page of the plans on sale that the supplier would put on this eSIM. It can be empty and have more after it. Those for the most of its countries first, then the cheapest. */
export async function topUpsFor(services: TopUpServices, customerId: string, unitId: string, currency: string, locale: string, page: number) {
  const { db, now } = services;
  const found = await findTarget(services, customerId, unitId);
  if (!found.ok) return found;
  const { iccid, accountId, coverageId, profile } = found.target;
  const all = (await plansIn(db, now(), currency, await placesOf(db, coverageId), locale))
    .filter((row) => row.amountMinor !== null && row.accountId === accountId && (profile === null || row.profile === null || row.profile === profile)).map((row) => planOut(row, currency)).filter((plan) => plan.places.length > 0)
    .sort((one, other) => other.places.length - one.places.length || one.amount - other.amount || (one.id < other.id ? -1 : 1));
  const plans = all.slice((page - 1) * mostAsked, page * mostAsked);
  const skus = new Map((await db.query<{ id: string; sku: string }>("select id, sku from esim.products where id = any($1::uuid[])", [plans.map(({ id }) => id)])).map(({ id, sku }) => [id, sku]));
  const ask = ({ id }: { id: string }) => isCompatible(services, iccid, skus.get(id)!, false);
  const answers: (boolean | null)[] = [];
  for (let first = 0; first < plans.length; first += atOnce) {
    answers.push(...await Promise.all(plans.slice(first, first + atOnce).map(ask)));
    // It does not answer now, so the others would only wait as well.
    if (answers.every((answer) => answer === null)) return refused(409, "supply_unavailable");
  }
  // A plan must not go missing because one answer was lost.
  for (const [index, plan] of plans.entries()) if (answers[index] === null && (answers[index] = await ask(plan)) === null) return refused(409, "supply_unavailable");
  return { ok: true as const, currency, plans: plans.filter((_, index) => answers[index]), hasMore: all.length > page * mostAsked };
}
const placesOf = async (db: Db, coverageId: number): Promise<string[]> => (await db.query<{ code: string }>(
  "select distinct coalesce(m.place_code, c.code) as code from esim.coverage_countries c left join esim.place_codes m on m.supplier_code = c.code where c.coverage_id = $1", [coverageId])).map(({ code }) => code);
