import type { Db } from "../lib/db.ts";
import type { Environment } from "../search/capabilities.ts";
import { orderedAtSql } from "./amounts.ts";

// How much we ask suppliers. Searching far more than is booked can cost money, and so does each look for a place.

export type UsageKind = "HotelSearch" | "FlightSearch" | "PlaceSearch" | "ExperienceSearch";
export interface Use { environment: Environment; provider: string; kind: UsageKind; isRefused: boolean; /** One request can be many searches. */ searches?: number }

export const countUse = (db: Db, now: Date, { environment, provider, kind, isRefused, searches = 1 }: Use): Promise<number> => db.run(
  `insert into booking.supplier_usage as u (environment, provider, day, kind, count, refused) values ($1, $2, $3, $4, $6, $5)
   on conflict (environment, provider, day, kind) do update set count = u.count + excluded.count, refused = u.refused + excluded.refused`,
  [environment, provider, now.toISOString().slice(0, 10), kind, isRefused ? 1 : 0, searches]);

export interface UsageMonth { month: string; kind: UsageKind; count: number; refused: number; bookings: number }
/** By UTC, as suppliers count. Bookings are those that the supplier made, also if they were cancelled later. */
export const usageMonths = (db: Db, environment: Environment, provider: string, limit: number): Promise<UsageMonth[]> => db.query(
  `with used as (select to_char(day, 'YYYY-MM') as month, kind, sum(count)::float8 as count, sum(refused)::float8 as refused from booking.supplier_usage where environment = $1 and provider = $2 group by 1, 2),
     made as (select to_char(first.at at time zone 'UTC', 'YYYY-MM') as month, first.product, count(*) as bookings
       from (select c.product, ${orderedAtSql} as at from booking.component_bookings c
              where exists (select 1 from booking.supplier_amounts a where a.component_booking_id = c.id and a.environment = $1 and a.provider = $2)) first group by 1, 2)
   select u.month, u.kind, u.count, u.refused, coalesce(m.bookings, 0)::float8 as bookings
     from used u left join made m on m.month = u.month and m.product = case u.kind when 'HotelSearch' then 'Hotel' when 'FlightSearch' then 'Flight' when 'ExperienceSearch' then 'Experience' end order by u.month desc, u.kind limit $3`,
  [environment, provider, limit]);
