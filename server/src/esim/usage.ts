import { createHmac } from "node:crypto";
import { enqueueUsageNews } from "../booking/customer-messages.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { secretsMatch } from "../lib/ids.ts";
import { flag, instant, type Json, number, text } from "../suppliers/json.ts";
import { dueSql, fromSql, usageKinds, type UsageTemplate } from "./usage-news.ts";

// What eSIM Go tells us by itself about the use of an eSIM, and the emails that customers asked for about it.

const day = 86_400_000;
/** eSIM Go sends one again for at most 7 days. */
const keptForMs = 90 * day;

/** eSIM Go signs the body with our API key. It has no time in it and the number beside it is not signed, so an old one can come again. */
export const isSignedByEsimGo = (header: string, body: Uint8Array, keys: readonly string[]): boolean =>
  keys.some((key) => secretsMatch(createHmac("sha256", key).update(body).digest("base64"), header));

/** Keeps what a report says, once. Those about anything else than the use of one of our eSIMs are left out. */
export async function keepReport(db: Db, now: Date, id: string, body: Json): Promise<void> {
  const bundle = (body as { bundle?: Json }).bundle;
  const [iccid, sku, remaining] = [text(body, "iccid"), text(bundle, "name"), number(bundle, "remainingQuantity")];
  if (text(body, "alertType") !== "Utilisation" || !iccid || !sku || remaining === null || remaining < 0) return;
  await db.transaction(async (tx) => {
    if (await tx.run("insert into esim.usage_reports (id, received_at) values ($1, $2) on conflict (id) do nothing", [id, now]) === 0) return;
    const isUnlimited = flag(bundle, "unlimited");
    // Data is only ever used up. So one that is late, or comes again, says more than we know already and changes nothing.
    const assignment = text(bundle, "reference") ?? text(bundle, "id");
    const isKept = await tx.run(
      `insert into esim.esim_states as s (unit_id, plan, assignment, initial_bytes, remaining_bytes, is_unlimited, starts_at, ends_at, read_at)
       select p.unit_id, $3, $4::text, $5::bigint, $6::bigint, $7, $8, $9, $10 from esim.delivered_esims d join esim.plans_on_esims p on p.esim_unit_id = d.unit_id join esim.supplier_orders o on o.id = p.supplier_order_id
         left join esim.esim_states x on x.unit_id = p.unit_id left join esim.delivered_top_ups t on t.unit_id = p.unit_id
        where d.iccid = $1 and o.sku = $2 and (coalesce(t.assignment, x.assignment) = $4::text or coalesce(t.assignment, x.assignment) is null)
        order by coalesce(t.assignment, x.assignment) is null, p.delivered_at limit 1
       on conflict (unit_id) do update set
         plan = case when s.plan in ('Expired', 'Revoked', 'Lapsed') then s.plan else excluded.plan end, assignment = coalesce(s.assignment, excluded.assignment), initial_bytes = excluded.initial_bytes, remaining_bytes = excluded.remaining_bytes,
         is_unlimited = excluded.is_unlimited, starts_at = coalesce(excluded.starts_at, s.starts_at), ends_at = coalesce(excluded.ends_at, s.ends_at), read_at = excluded.read_at
       where s.remaining_bytes is null or excluded.remaining_bytes < s.remaining_bytes`,
      [iccid, sku, remaining === 0 && isUnlimited !== true ? "Depleted" : "Active", assignment, whole(number(bundle, "initialQuantity")), whole(remaining), isUnlimited,
        instant(bundle, "startTime"), instant(bundle, "endTime"), now]) > 0;
    if (!isKept) console.log(JSON.stringify({ message: "a report on the use of an eSIM said nothing new, or fits none of ours", reportId: id }));
  });
}
const whole = (bytes: number | null) => (bytes === null || bytes < 0 ? null : Math.floor(bytes));

export interface Alerts { lowData: boolean; ending: boolean }
export const alertsOf = async (db: Db, unitIds: string[]): Promise<Map<string, Alerts>> => {
  const on = await db.query<{ unitId: string; kind: string }>(`select unit_id as "unitId", kind from esim.usage_alerts where unit_id = any($1::uuid[]) and is_on`, [unitIds]);
  return new Map(unitIds.map((id) => [id, { lowData: on.some(({ unitId, kind }) => unitId === id && kind === "LowData"), ending: on.some(({ unitId, kind }) => unitId === id && kind === "Ending") }]));
};
/** For everything that is on the eSIM. */
export async function setAlerts({ db, now }: Pick<Services, "db" | "now">, esimUnitId: string, { lowData, ending }: Alerts): Promise<void> {
  await db.run(
    `insert into esim.usage_alerts as a (unit_id, kind, is_on, changed_at) select u.id, k.kind, k.is_on, $4
       from (select $1::uuid as id union select unit_id from esim.delivered_top_ups where esim_unit_id = $1) u cross join (values ('LowData', $2::boolean), ('Ending', $3::boolean)) as k (kind, is_on)
     on conflict (unit_id, kind) do update set is_on = excluded.is_on, changed_at = excluded.changed_at where a.is_on <> excluded.is_on`, [esimUnitId, lowData, ending, now()]);
}

/** Emails those who asked for it, once for each eSIM. */
export async function sendUsageAlerts({ db, now }: Pick<Services, "db" | "now">): Promise<void> {
  const at = now();
  await db.run("delete from esim.usage_reports where received_at < $1", [new Date(at.getTime() - keptForMs)]);
  await db.transaction(async (tx) => {
    const due = await tx.query<{ unitId: string; kind: string; customerId: string; locale: string }>(
      `select a.unit_id as "unitId", a.kind, o.customer_id as "customerId", c.preferred_locale as locale from ${fromSql}
        where a.sent_at is null and ${dueSql} order by a.unit_id, a.kind limit 200 for update of a skip locked`, [at]);
    for (const { unitId, kind, customerId, locale } of due) {
      await enqueueUsageNews(tx, at, customerId, locale, unitId, (Object.keys(usageKinds) as UsageTemplate[]).find((template) => usageKinds[template] === kind)!);
      await tx.run("update esim.usage_alerts set sent_at = $3 where unit_id = $1 and kind = $2", [unitId, kind, at]);
    }
  });
}
