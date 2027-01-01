import { openCase } from "../booking/cases.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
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

export async function findUnknownOrders({ db, now, esims }: Pick<Services, "db" | "now" | "esims">): Promise<void> {
  if (!esims.client) return;
  const at = now();
  const accountId = await accountOf(db, esims, at);
  const until = new Date(at.getTime() - settledAfterMs);
  const claim = await db.one<{ readTo: Date }>(
    `insert into esim.supplier_order_reads as r (account_id, read_to, started_at) values ($1, $2, $3)
     on conflict (account_id) do update set started_at = $3 where r.started_at <= $4 returning read_to as "readTo"`, [accountId, new Date(at.getTime() - startsBackMs), at, new Date(at.getTime() - hour)]);
  if (!claim || claim.readTo >= until) return;
  let found: SupplierOrder[] | null;
  try {
    found = await esims.client.orders(new Date(claim.readTo.getTime() - overlapMs), until);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    return logSupplierFailure(error);
  }
  // Not a list, or too long to be ours. The next read asks for the same time again.
  if (!found) return console.error(JSON.stringify({ message: "the list of eSIM orders could not be read" }));
  const unit = (await lastPriceCheck(db, accountId))?.unit;
  const scale = (currency: string) => (unit === "Minor" ? 10 ** digitsOf(currency) : 1);
  await db.transaction(async (tx) => {
    for (const { reference, createdAt, currency, total, lines } of found) {
      if (!reference) continue;
      const known = currency && isCurrency(currency) ? currency : null;
      const isNew = await tx.run(
        `insert into esim.unknown_orders (account_id, reference, sku, currency, cost, ordered_at, found_at) select $1::bigint, $2::varchar, $3::varchar, $4::char(3), $5::numeric, $6::timestamptz, $7::timestamptz
          where not exists (select 1 from esim.supplier_orders where account_id = $1 and reference = $2) on conflict do nothing`,
        [accountId, reference, lines.map(({ sku }) => sku).join(", ").slice(0, 200) || null, known, known && total !== null ? total / scale(known) : null, createdAt ?? until, at]) > 0;
      if (isNew) await openCase(tx, at, { scope: "esim-unknown-order", key: [String(accountId), reference], componentId: null, category: "EsimDelivery", reason: "esim_order_unknown" });
    }
    await tx.run("update esim.supplier_order_reads set read_to = $2 where account_id = $1", [accountId, until]);
  });
}

/** Staff know what it was for. False when it is not waiting for that. */
export const explainOrder = async ({ db, now }: Pick<Services, "db" | "now">, id: number, explanation: string, by: string): Promise<boolean> =>
  await db.run("update esim.unknown_orders set explanation = $2, explained_by = $3, explained_at = $4 where id = $1 and explained_at is null", [id, explanation, by, now()]) > 0;
