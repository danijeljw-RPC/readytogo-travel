import type { Db } from "../lib/db.ts";
import { refundedSql } from "./claims.ts";
import { hasDataSql } from "./shop-plans.ts";

// When an email about the use of an eSIM is due, and what it says.

export type UsageTemplate = "esim-low-data-v1" | "esim-ending-v1";
export const usageKinds: Record<UsageTemplate, string> = { "esim-low-data-v1": "LowData", "esim-ending-v1": "Ending" };
/** Suppliers can have several codes for one place. */
const placeOf = (country: string): string => `coalesce((select place_code from esim.place_codes where supplier_code = ${country}.code), ${country}.code)`;
/** Whether the plan of unit n has data in all countries where the plan of unit m has some, and was not paid back. */
const coversSql = `exists (select 1 from esim.order_units u join esim.orders o on o.id = u.order_id join esim.quote_units q on q.quote_id = o.quote_id and q.number = u.number join esim.product_versions v on v.id = q.version_id
  where u.id = n.unit_id and not ${refundedSql}
    and not exists (select 1 from esim.order_units mu join esim.orders mo on mo.id = mu.order_id join esim.quote_units mq on mq.quote_id = mo.quote_id and mq.number = mu.number join esim.product_versions mv on mv.id = mq.version_id
                      join esim.coverage_countries mc on mc.coverage_id = mv.coverage_id and ${hasDataSql("mv", "mc")}
                     where mu.id = m.unit_id and not exists (select 1 from esim.coverage_countries c where c.coverage_id = v.coverage_id and ${placeOf("c")} = ${placeOf("mc")} and ${hasDataSql("v", "c")})))`;
/** Nothing is due while another plan for the same countries waits on the eSIM: it goes on with that one. A fifth is left, or the plan ends within a day. Short plans hear of it when a quarter of their time is left. $1 is now. */
export const dueSql = `a.is_on and c.status = 'Active' and not ${refundedSql}
  and not exists (select 1 from esim.plans_on_esims m join esim.plans_on_esims n on n.esim_unit_id = m.esim_unit_id and n.unit_id <> m.unit_id join esim.esim_states x on x.unit_id = n.unit_id
                   where m.unit_id = a.unit_id and x.plan in ('Processing', 'Queued') and ${coversSql})
  and case a.kind
  when 'LowData' then s.plan in ('Active', 'Depleted') and s.is_unlimited is not true and s.initial_bytes > 0 and s.remaining_bytes <= s.initial_bytes / 5 and (s.ends_at is null or s.ends_at > $1)
  else s.plan in ('Active', 'Depleted') and s.ends_at > $1 and s.ends_at - least(interval '1 day', coalesce((s.ends_at - s.starts_at) / 4, interval '1 day')) <= $1 end`;
export const fromSql = `esim.usage_alerts a join esim.esim_states s on s.unit_id = a.unit_id join esim.order_units u on u.id = a.unit_id join esim.orders o on o.id = u.order_id join consumer.customers c on c.id = o.customer_id`;

export interface UsageNews { /** The eSIM that it is on. */ esimId: string; plan: string; remainingBytes: number | null; initialBytes: number | null; isUnlimited: boolean | null; endsAt: Date | null }
/** Whether an email that waits still says something that is true, and is still wanted. */
export const isUsageNews = async (db: Db, now: Date, unitId: string, template: UsageTemplate): Promise<boolean> =>
  (await db.one(`select 1 from ${fromSql} where a.unit_id = $2 and a.kind = $3 and ${dueSql}`, [now, unitId, usageKinds[template]])) !== undefined;
/** One that was not sent after all can be due again. */
export const releaseUsageNews = (db: Db, unitId: string, template: UsageTemplate): Promise<number> =>
  db.run("update esim.usage_alerts set sent_at = null where unit_id = $1 and kind = $2", [unitId, usageKinds[template]]);
/** What an email says, as it is known when it is sent. */
export const usageNews = (db: Db, unitId: string): Promise<UsageNews | undefined> => db.one<UsageNews>(
  `select p.esim_unit_id as "esimId", v.name as plan, s.remaining_bytes as "remainingBytes", s.initial_bytes as "initialBytes", s.is_unlimited as "isUnlimited", s.ends_at as "endsAt"
     from esim.esim_states s join esim.plans_on_esims p on p.unit_id = s.unit_id join esim.order_units u on u.id = s.unit_id join esim.orders o on o.id = u.order_id
     join esim.quote_units q on q.quote_id = o.quote_id and q.number = u.number join esim.product_versions v on v.id = q.version_id where s.unit_id = $1`, [unitId]);
