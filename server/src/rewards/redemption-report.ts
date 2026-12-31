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
}
export interface UsedVoucher {
  /** The day in Sydney, as in "2027-01-31". */
  date: string;
  checkoutId: string; componentId: string; supplierReference: string | null; voucherCode: string; points: number; amount: number; state: UsedState;
}

// A voucher counts once its points are used, or its booking stands although they went back. It belongs to the month in which they were used. Where staff
// settled points that were still held, nobody knows when that was, and it is taken to be when they were held.
// A refund is compared with the price that was paid, as when its share of the points is worked out.
const used = `select d.id, case when d.taken_at is null or d.taken_at >= t.created_at then d.created_at else d.taken_at end as used_at, d.checkout_session_id, d.component_booking_id, c.provider_booking_reference, d.voucher_code, d.points, d.amount,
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
const within = `u.used_at >= ($1 || '-01')::timestamp at time zone ${zone} and u.used_at < (($1 || '-01')::timestamp + interval '1 month') at time zone ${zone}`;

/** Every month from the first with a voucher until now, newest first, also those without any. */
export const reportMonths = (db: Db, now: Date, offset = 0, limit: number | null = null): Promise<ReportMonth[]> => db.query<ReportMonth>(
  `with u as (${used}),
    months as (select generate_series(date_trunc('month', min(used_at) at time zone ${zone}), date_trunc('month', greatest($1::timestamptz, max(used_at)) at time zone ${zone}), interval '1 month') as month from u)
   select to_char(m.month, 'YYYY-MM') as month, ${sums}
     from months m left join u on date_trunc('month', u.used_at at time zone ${zone}) = m.month group by m.month order by m.month desc offset $2 limit $3`, [now, offset, limit]);

export const reportMonth = async (db: Db, month: string): Promise<ReportMonth> =>
  (await db.one<ReportMonth>(`with u as (${used}) select $1 as month, ${sums} from u where ${within}`, [month]))!;
/** The bookings behind a month, newest first. */
export const vouchersUsed = (db: Db, month: string, offset = 0, limit: number | null = null): Promise<UsedVoucher[]> => db.query<UsedVoucher>(
  `with u as (${used})
   select to_char(used_at at time zone ${zone}, 'YYYY-MM-DD') as date, checkout_session_id as "checkoutId", component_booking_id as "componentId",
          provider_booking_reference as "supplierReference", voucher_code as "voucherCode", points, amount, state
     from u where ${within} order by used_at desc, id desc offset $2 limit $3`, [month, offset, limit]);
