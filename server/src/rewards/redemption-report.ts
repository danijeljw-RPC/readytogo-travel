import type { Db } from "../lib/db.ts";
import { bookedAfterReason } from "./redemptions.ts";

// What the vouchers of points used at checkout cost, by month in Sydney. All of it is from our own records: Nuitée shows no use of a voucher once its booking is cancelled.

export const usedStates = ["Booked", "Cancelled in full", "Cancelled in part", "Cancelled without refund", "Cancelled, points settled", "Refund undecided", "Booked, points returned", "Outcome unknown, points settled", "Outcome unknown"] as const;
export type UsedState = (typeof usedStates)[number];

export interface ReportMonth {
  /** As in "2027-01". */
  month: string;
  bookings: number; points: number; amount: number;
  /** Of these, the ones whose customers get back all that they paid. */
  cancelled: number; cancelledAmount: number;
  /** Used for eSIMs, which have no voucher, and given back after a refund. */
  esimPoints: number; esimAmount: number; esimReturned: number; esimReturnedAmount: number;
}
export interface UsedVoucher {
  /** The day in Sydney, as in "2027-01-31". */
  date: string;
  checkoutId: string; componentId: string; supplierReference: string | null; voucherCode: string; points: number; amount: number; state: UsedState;
}

// A voucher counts once its points are used, or its booking stands although they went back. It belongs to the month in which they were held, since the hotel
// is booked right after. We may learn much later that it was.
// A refund is compared with the price that was paid, as when its share of the points is worked out.
const used = `select d.id, d.created_at as held_at, d.checkout_session_id, d.component_booking_id, c.provider_booking_reference, d.voucher_code, d.points, d.amount,
    case when c.status in ('Cancelled', 'Failed', 'RefundRequired') then case
        when f.id is null or f.currency <> v.transaction_currency or coalesce(f.amount, f.paid_amount) is null then case when t.redemption_id is null then 'Refund undecided' else 'Cancelled, points settled' end
        when coalesce(f.amount, f.paid_amount) >= v.total then 'Cancelled in full'
        when coalesce(f.amount, f.paid_amount) > 0 then 'Cancelled in part'
        else 'Cancelled without refund' end
      when c.status in ('Confirmed', 'Completed') then case when d.points_back > 0 then 'Booked, points returned' else 'Booked' end
      when t.redemption_id is null then 'Outcome unknown' else 'Outcome unknown, points settled' end as state
  from rewards.redemptions d left join booking.component_bookings c on c.id = d.component_booking_id
  left join booking.checkout_revisions v on v.checkout_session_id = d.checkout_session_id and v.number = d.revision
  left join booking.refunds f on f.component_booking_id = d.component_booking_id left join rewards.redemption_settlements t on t.redemption_id = d.id
  where d.taken_at is not null or d.supplier_voucher_id is not null
    and exists (select 1 from booking.operational_cases o where o.component_booking_id = d.component_booking_id and o.reason = '${bookedAfterReason}')
    and not exists (select 1 from rewards.redemptions n where n.checkout_session_id = d.checkout_session_id and (n.created_at, n.id) > (d.created_at, d.id) and n.supplier_voucher_id is not null)`;
const sums = `count(u.id) as bookings, coalesce(sum(u.points), 0) as points, coalesce(sum(u.amount), 0) as amount,
  count(u.id) filter (where u.state = 'Cancelled in full') as cancelled, coalesce(sum(u.amount) filter (where u.state = 'Cancelled in full'), 0) as "cancelledAmount"`;
const zone = "'Australia/Sydney'";
/** When a month begins in Sydney, and when the next one does. */
const within = `u.held_at >= ($1 || '-01')::timestamp at time zone ${zone} and u.held_at < (($1 || '-01')::timestamp + interval '1 month') at time zone ${zone}`;

const esims = `select e.created_at as at, e.kind, case e.kind when 'Redeemed' then -e.reserved else e.available end as points,
    u.points_aud * case e.kind when 'Redeemed' then 1 else e.available / u.points end as amount
  from rewards.entries e join esim.order_units u on u.id = e.esim_unit_id where e.kind in ('Redeemed', 'Returned')`;
const esimSums = (kind: string, points: string, amount: string) => `coalesce(sum(points) filter (where kind = '${kind}'), 0) as "${points}", round(coalesce(sum(amount) filter (where kind = '${kind}'), 0), 2) as "${amount}"`;
const esimMonth = `select ${esimSums("Redeemed", "esimPoints", "esimAmount")}, ${esimSums("Returned", "esimReturned", "esimReturnedAmount")} from s`;
/** Every month from the first with a voucher until now, newest first, also those without any. */
export const reportMonths = (db: Db, now: Date, offset = 0, limit: number | null = null): Promise<ReportMonth[]> => db.query<ReportMonth>(
  `with u as (${used}),
    s as (${esims}), times as (select held_at as at from u union all select at from s),
    months as (select generate_series(date_trunc('month', min(at) at time zone ${zone}), date_trunc('month', greatest($1::timestamptz, max(at)) at time zone ${zone}), interval '1 month') as month from times),
    shown as (select month from months order by month desc offset $2 limit $3)
   select h.*, x.* from (select m.month as first, to_char(m.month, 'YYYY-MM') as month, ${sums}
     from shown m left join u on date_trunc('month', u.held_at at time zone ${zone}) = m.month group by m.month) h
     cross join lateral (${esimMonth} where date_trunc('month', s.at at time zone ${zone}) = h.first) x order by h.first desc`, [now, offset, limit]);

export const reportMonth = async (db: Db, month: string): Promise<ReportMonth> =>
  (await db.one<ReportMonth>(
    `with u as (${used}), s as (${esims}) select $1 as month, h.*, x.* from (select ${sums} from u where ${within}) h cross join (${esimMonth} where ${within.replaceAll("u.held_at", "s.at")}) x`, [month]))!;
/** The bookings behind a month, newest first. */
export const vouchersUsed = (db: Db, month: string, offset = 0, limit: number | null = null): Promise<UsedVoucher[]> => db.query<UsedVoucher>(
  `with u as (${used})
   select to_char(held_at at time zone ${zone}, 'YYYY-MM-DD') as date, checkout_session_id as "checkoutId", component_booking_id as "componentId",
          provider_booking_reference as "supplierReference", voucher_code as "voucherCode", points, amount, state
     from u where ${within} order by held_at desc, id desc offset $2 limit $3`, [month, offset, limit]);
