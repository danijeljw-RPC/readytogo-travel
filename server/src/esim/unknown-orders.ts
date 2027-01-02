import { addCaseEvent, openCase } from "../booking/cases.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { SupplierOrder } from "./esim-go.ts";
import { accountOf, lastPriceCheck } from "./imports.ts";

// Compares the supplier's list of orders with ours. One that we know nothing of was paid from our balance all the same.

const hour = 60 * 60_000;
/** Until then an order of ours can still be without its reference. */
const settledAfterMs = 3 * hour;
const overlapMs = hour;
/** The first time. */
const startsBackMs = 24 * hour;
/** Lists in one run, and the shortest time that one is asked for. */
const mostAsked = 20;
const shortestMs = 60_000;

export async function findUnknownOrders({ db, now, esims }: Pick<Services, "db" | "now" | "esims">): Promise<void> {
  if (!esims.client) return;
  const at = now();
  const accountId = await accountOf(db, esims, at);
  const until = new Date(at.getTime() - settledAfterMs);
  const claim = await db.one<{ readTo: Date }>(
    `insert into esim.supplier_order_reads as r (account_id, read_to, started_at) values ($1, $2, $3)
     on conflict (account_id) do update set started_at = $3 where r.started_at <= $4 returning read_to as "readTo"`, [accountId, new Date(at.getTime() - startsBackMs), at, new Date(at.getTime() - hour)]);
  if (!claim) return;
  await saveCosts(db, accountId);
  if (claim.readTo >= until) return;
  let from = claim.readTo.getTime() - overlapMs;
  let longMs = until.getTime() - from;
  // After a long time away there can be more than one answer holds, so less and less is asked for at once. What is left waits for the next run.
  for (let asked = 0; asked < mostAsked && from < until.getTime(); asked++) {
    const to = Math.min(from + longMs, until.getTime());
    let found: SupplierOrder[] | "too_many" | null;
    try {
      found = await esims.client.orders(new Date(from), new Date(to));
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      break;
    }
    if (found === "too_many" && longMs > shortestMs) {
      longMs = Math.max(shortestMs, Math.ceil(longMs / 2));
      continue;
    }
    // Not a list, or too long to be ours. The next run asks for the same time again.
    if (!found || found === "too_many") {
      console.error(JSON.stringify({ message: "the list of eSIM orders could not be read", isTooLong: found !== null }));
      break;
    }
    await keepUnknown(db, accountId, found, new Date(to), at);
    from = to;
  }
  await saveCosts(db, accountId);
}
async function keepUnknown(db: Db, accountId: number, found: SupplierOrder[], until: Date, at: Date): Promise<void> {
  const account = (await db.one<{ issuer: string; account: string; environment: string }>("select issuer, account, environment from esim.supplier_accounts where id = $1", [accountId]))!;
  await db.transaction(async (tx) => {
    for (const { reference, createdAt, currency, total, lines } of found) {
      if (!reference) continue;
      const sku = lines.map((line) => line.sku).join(", ").slice(0, 200) || null;
      const known = currency && isCurrency(currency) ? currency : null;
      const isNew = await tx.run(
        `insert into esim.unknown_orders (account_id, reference, sku, currency, total, ordered_at, found_at) select $1::bigint, $2::varchar, $3::varchar, $4::char(3), $5::numeric, $6::timestamptz, $7::timestamptz
          where not exists (select 1 from esim.supplier_orders where account_id = $1 and reference = $2) on conflict do nothing`,
        [accountId, reference, sku, known, total, createdAt ?? until, at]) > 0;
      if (!isNew) continue;
      const caseId = await openCase(tx, at, { scope: "esim-unknown-order", key: [String(accountId), reference], componentId: null, category: "EsimDelivery", reason: "esim_order_unknown" });
      if (caseId) await addCaseEvent(tx, at, caseId, "System", { action: "comment", note: `${account.issuer}, ${account.account} (${account.environment}): ${[reference, sku].filter(Boolean).join(", ")}` });
    }
    await tx.run("update esim.supplier_order_reads set read_to = greatest(read_to, $2) where account_id = $1", [accountId, until]);
  });
}
/** Only once it is checked in which unit the supplier counts this currency. */
async function saveCosts(db: Db, accountId: number): Promise<void> {
  const prices = await lastPriceCheck(db, accountId);
  if (!prices?.unit) return;
  await db.run("update esim.unknown_orders set cost = total / $3::numeric where account_id = $1 and currency = $2 and cost is null and total is not null",
    [accountId, prices.currency, prices.unit === "Minor" ? 10 ** digitsOf(prices.currency) : 1]);
}

/** Staff know what it was for. False when it is not waiting for that. */
export const explainOrder = async ({ db, now }: Pick<Services, "db" | "now">, id: number, explanation: string, by: string): Promise<boolean> =>
  await db.run("update esim.unknown_orders set explanation = $2, explained_by = $3, explained_at = $4 where id = $1 and explained_at is null", [id, explanation, by, now()]) > 0;
