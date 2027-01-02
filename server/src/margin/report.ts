import type { Db } from "../lib/db.ts";
import type { Environment } from "../search/capabilities.ts";
import { amountColumns, orderedAtSql, type SupplierAmounts } from "./amounts.ts";
import type { EntryKind } from "./ledger.ts";

// What Nuitée says that we earn, next to what it paid and charged. Amounts stay in their own currencies, because nobody has told us at which rate it exchanges them.

/** How the commission of a booking stands. */
export const states = {
  NotDue: "Trip not over", Due: "Due", Overdue: "Overdue", Settled: "Paid", None: "No commission", Reversed: "Refunded in full", Checked: "Checked",
  Differs: "Paid another amount", OtherCurrency: "Paid in another currency", ToReturn: "Paid, but refunded in full", Unclear: "Unclear after a refund", Unknown: "Not stated",
} as const;
export type State = keyof typeof states;
/** What somebody has to look at. */
export const openStates = ["Overdue", "Differs", "OtherCurrency", "ToReturn", "Unclear", "Unknown"] as const satisfies readonly State[];
/** Nuitée pays weekly once a guest has checked out. After this many days a payment is late. */
const lateAfterDays = 14;

export interface BookingMoney extends SupplierAmounts {
  componentId: string; checkoutId: string; reference: string; product: "Hotel" | "Flight" | "Experience"; status: string; state: State;
  /** By Sydney time. */
  bookedOn: string; endsOn: string | null;
  /** In the booking's currency. */
  settled: number;
}

/** When the component `c` ended, if it did: a refund is owed from that moment. Without one, when a check first found it cancelled. */
const cancelledAtSql = `case when c.status = 'Cancelled' then coalesce((select min(r.created_at) from booking.refunds r where r.component_booking_id = c.id),
  (select min(v.observed_at) from booking.booking_versions v where v.component_booking_id = c.id and v.canonical_snapshot_json::json ->> 'status' = 'Cancelled')) end`;

// $1 the environment, $2 now.
const bookings = `
  select *, case
      when checked_at >= observed_at and checked_at >= coalesce(cancelled_at, '-infinity') and checked_at >= coalesce(settled_at, '-infinity') then 'Checked'
      when other_currencies > 0 then 'OtherCurrency'
      when status = 'Cancelled' then case when refunded >= total then case when settled = 0 then 'Reversed' else 'ToReturn' end when commission = 0 and settled = 0 then 'None' else 'Unclear' end
      when settled = 0 and (ends_on is null or ends_on >= ($2::timestamptz at time zone 'Australia/Sydney')::date) then 'NotDue'
      when commission is null then 'Unknown'
      when settled = round(commission, 2) then case when settled = 0 then 'None' else 'Settled' end
      when refunded > 0 then 'Unclear'
      when settled <> 0 then 'Differs'
      when ends_on + ${lateAfterDays} < ($2::timestamptz at time zone 'Australia/Sydney')::date then 'Overdue'
      else 'Due' end as state
    from (select distinct on (a.component_booking_id) a.*, c.product, c.status, c.checkout_session_id, ${cancelledAtSql} as cancelled_at, (${orderedAtSql} at time zone 'Australia/Sydney')::date as booked_on,
                 coalesce(l.settled, 0) as settled, l.settled_at, l.checked_at, coalesce(l.other_currencies, 0) as other_currencies
            from booking.supplier_amounts a join booking.component_bookings c on c.id = a.component_booking_id
            cross join lateral (select sum(amount) filter (where kind = 'Commission' and currency = a.currency) as settled, max(created_at) filter (where kind = 'Commission') as settled_at,
                                       max(created_at) filter (where kind = 'Checked') as checked_at, (select count(*) from (select 1 from booking.supplier_ledger o where o.component_booking_id = a.component_booking_id and o.kind = 'Commission'
                                         and o.currency <> a.currency group by o.currency having sum(o.amount) <> 0) x) as other_currencies
                                  from booking.supplier_ledger s where s.component_booking_id = a.component_booking_id) l
           where a.environment = $1 order by a.component_booking_id, a.id desc) b`;
const bookingColumns = `component_booking_id as "componentId", checkout_session_id as "checkoutId", booking_reference as reference, product, status, state, booked_on::text as "bookedOn", ends_on::text as "endsOn", settled::float8 as settled, ${amountColumns}`;

export const bookingsIn = (db: Db, environment: Environment, now: Date, month: string, offset = 0, limit = 100_000): Promise<BookingMoney[]> => db.query(
  `select ${bookingColumns} from (${bookings}) m where to_char(booked_on, 'YYYY-MM') = $3 order by booked_on, component_booking_id offset $4 limit $5`, [environment, now, month, offset, limit]);
export const openBookings = (db: Db, environment: Environment, now: Date, offset: number, limit: number): Promise<BookingMoney[]> => db.query(
  `select ${bookingColumns} from (${bookings}) m where state = any($3) order by ends_on nulls last, component_booking_id offset $4 limit $5`, [environment, now, openStates, offset, limit]);

export interface Entry {
  id: number; kind: EntryKind; componentId: string | null; reference: string | null; currency: string; amount: number; bookedOn: string; statement: string; isContested: boolean; note: string | null; createdBy: string; createdAt: Date;
}
export const entriesIn = (db: Db, environment: Environment, month: string, offset = 0, limit = 100_000): Promise<Entry[]> => db.query(
  `select l.id, l.kind, l.component_booking_id as "componentId", c.provider_booking_reference as reference, l.currency, l.amount::float8 as amount, l.booked_on::text as "bookedOn", l.statement, l.is_contested as "isContested", l.note, l.created_by as "createdBy", l.created_at as "createdAt"
     from booking.supplier_ledger l left join booking.component_bookings c on c.id = l.component_booking_id
    where l.environment = $1 and to_char(l.booked_on, 'YYYY-MM') = $2 order by l.booked_on, l.id offset $3 limit $4`, [environment, month, offset, limit]);

export interface MoneyMonth {
  month: string; currency: string;
  bookings: number; /** What customers were charged for bookings that stand. */ sold: number; /** What we should earn from them, where that is known. */ commission: number; unknown: number; /** Coupons and points in them. */ vouchers: number;
  /** From statements. */
  paid: number; charged: number; contested: number; /** What is left of it. */ net: number;
}
/** Bookings by the day that they were made, and payments and charges by their own day. So a month's commission is mostly paid in later ones. */
export const moneyMonths = (db: Db, environment: Environment, now: Date, offset = 0, limit = 100_000): Promise<MoneyMonth[]> => db.query(
  `with made as (select to_char(booked_on, 'YYYY-MM') as month, currency, count(*) as bookings, sum(total) as sold, sum(round(commission, 2)) as commission, count(*) filter (where commission is null) as unknown, sum(voucher) as vouchers
                   from (${bookings}) m where status <> 'Cancelled' and $2::timestamptz is not null group by 1, 2),
     moved as (select to_char(booked_on, 'YYYY-MM') as month, currency, sum(amount) filter (where kind = 'Commission') as paid, sum(amount) filter (where kind <> 'Commission') as charged, sum(amount) filter (where is_contested) as contested, sum(amount) as net
                 from booking.supplier_ledger where environment = $1 and kind <> 'Checked' group by 1, 2)
   select month, currency, coalesce(bookings, 0)::float8 as bookings, coalesce(sold, 0)::float8 as sold, coalesce(commission, 0)::float8 as commission, coalesce(unknown, 0)::float8 as unknown, coalesce(vouchers, 0)::float8 as vouchers,
          coalesce(paid, 0)::float8 as paid, coalesce(charged, 0)::float8 as charged, coalesce(contested, 0)::float8 as contested, coalesce(net, 0)::float8 as net
     from made full join moved using (month, currency) order by month desc, currency offset $3 limit $4`, [environment, now, offset, limit]);

/** Nuitée's own sum for a month. It names no currency, and does not say which day it counts a booking on, so it is only shown next to ours. */
export const reportedIn = async (db: Db, environment: Environment, month: string): Promise<{ amount: number; days: number } | null> => {
  const sum = await db.one<{ amount: number | null; days: number }>("select sum(amount)::float8 as amount, count(*)::float8 as days from booking.commission_reports where environment = $1 and to_char(day, 'YYYY-MM') = $2", [environment, month]);
  return sum && sum.amount !== null ? { amount: sum.amount, days: sum.days } : null;
};
