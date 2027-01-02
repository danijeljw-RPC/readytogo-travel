import { incomplete, logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import { hasFeature, markets, sellingNow } from "../search/selling.ts";
import { SupplierError } from "../suppliers/http.ts";
import { at, items, number, text } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

// Nuitée's own daily sums of our commission. Its reports may cost a monthly fee, so they are only asked for once staff have switched them on.

const day = 24 * 60 * 60_000;
/** Later cancellations change earlier days, so the last weeks are read again. */
const daysBack = 45;

const operation = "commission report";
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const dateOf = (written: string | null): string | null => {
  const found = /^\d{4}-\d\d-\d\d/.exec(written ?? "")?.[0];
  return found && !Number.isNaN(Date.parse(found)) && dayOf(Date.parse(found)) === found ? found : null;
};

export async function readCommissionReports({ db, now, suppliers }: Pick<Services, "db" | "now" | "suppliers">): Promise<void> {
  const { liteApi, environment } = suppliers;
  if (!liteApi) return;
  const asked = now();
  const last = await db.one<{ dueAt: Date }>(`select due_at as "dueAt" from booking.commission_report_reads where environment = $1 and provider = $2`, [environment, LITEAPI]);
  if (last && last.dueAt > asked) return;
  const selling = await sellingNow(db, suppliers);
  if (!markets.some((market) => hasFeature(selling, "MarginReports", LITEAPI, market))) return;
  // Of two runs, one asks. If it stops in the middle, the next try is an hour later.
  const claimed = await db.run(
    `insert into booking.commission_report_reads as r (environment, provider, due_at) values ($1, $2, $3) on conflict (environment, provider) do update set due_at = excluded.due_at where r.due_at <= $4`,
    [environment, LITEAPI, new Date(asked.getTime() + day / 24), asked]);
  if (claimed === 0) return;
  const [from, to] = [dayOf(asked.getTime() - daysBack * day), dayOf(asked.getTime() - day)];
  try {
    const reply = await liteApi.getCommissions(from, to, environment === "Sandbox");
    // Only a whole report may take the place of the one before. An empty list is one too.
    if (!Array.isArray(at(reply, "data"))) throw incomplete(LITEAPI, operation);
    const days = items(reply, "data").map((one) => {
      const [date, amount] = [dateOf(text(one, "date")), number(one, "amount")];
      if (date === null || amount === null) throw incomplete(LITEAPI, operation);
      return { date, amount, percentage: number(one, "percentage") };
    }).filter(({ date }) => date >= from && date <= to);
    await db.transaction(async (tx) => {
      // A day that is gone from the answer has no commission any more.
      await tx.run("delete from booking.commission_reports where environment = $1 and provider = $2 and day between $3 and $4", [environment, LITEAPI, from, to]);
      await tx.run(
        `insert into booking.commission_reports (environment, provider, day, amount, percentage, read_at)
         select distinct on (d.date) $1, $2, d.date, d.amount, d.percentage, $4 from jsonb_to_recordset($3::jsonb) d (date date, amount numeric, percentage numeric)`, [environment, LITEAPI, JSON.stringify(days), asked]);
      await tx.run("update booking.commission_report_reads set due_at = $3, failed_at = null where environment = $1 and provider = $2", [environment, LITEAPI, new Date(asked.getTime() + day)]);
    });
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    await db.run("update booking.commission_report_reads set failed_at = $3 where environment = $1 and provider = $2", [environment, LITEAPI, asked]);
  }
}
