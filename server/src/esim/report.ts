import type { Db } from "../lib/db.ts";

// What eSIMs brought in and cost, by month in Sydney. Each amount counts when it moved, and its value in AUD is at the rate that we knew then.
// Neither changes when prices, margins or rates do.

/** In the order that they are shown. Above and below zero say what each does to the margin. Points are not money, so they are beside it. */
export const figures = {
  Sale: 1, Refund: -1, Dispute: -1, StripeFee: -1, SupplierCost: -1, SupplierCredit: 1, Exchange: 1, PointsUsed: 0, PointsReturned: 0, PointsEarned: 0, PointsTakenBack: 0,
} as const;
export type Figure = keyof typeof figures;
export const figureNames = Object.keys(figures) as Figure[];

const zone = "'Australia/Sydney'";
const within = `e.at >= ($1 || '-01')::timestamp at time zone ${zone} and e.at < (($1 || '-01')::timestamp + interval '1 month') at time zone ${zone}`;

export interface ReportMonth {
  /** As in "2027-01". */
  month: string;
  orders: number; esims: number;
  /** In AUD, or null when a rate was missing. A figure without anything in it is 0. */
  amounts: Record<Figure, number | null>;
  margin: number | null;
}
interface Sum { month: string; kind: Figure; amount: number | null }
const monthOf = (month: string, sums: Sum[], sold: { month: string; orders: number; esims: number } | undefined): ReportMonth => {
  const own = sums.filter((sum) => sum.month === month);
  const amounts = Object.fromEntries(figureNames.map((kind) => [kind, own.some((sum) => sum.kind === kind) ? own.find((sum) => sum.kind === kind)!.amount : 0])) as Record<Figure, number | null>;
  const parts = figureNames.filter((kind) => figures[kind] !== 0).map((kind) => (amounts[kind] === null ? null : Math.round(amounts[kind]! * 100) * figures[kind]));
  return { month, orders: sold?.orders ?? 0, esims: sold?.esims ?? 0, amounts, margin: parts.includes(null) ? null : parts.reduce<number>((sum, part) => sum + part!, 0) / 100 };
};
/** Rounded once, so that the months are the same wherever they are shown. */
const audSum = "case when bool_or(esim.aud(e.amount, e.currency, e.at) is null) then null else round(sum(esim.aud(e.amount, e.currency, e.at)), 2) end";

/** Every month with something in it, newest first. */
export async function reportMonths(db: Db, isTest: boolean, offset = 0, limit: number | null = null): Promise<ReportMonth[]> {
  const local = `to_char(e.at at time zone ${zone}, 'YYYY-MM')`;
  const months = (await db.query<{ month: string }>(
    `select distinct ${local} as month from esim.money_entries e where esim.is_test_order(e.order_id) = $1 order by month desc offset $2 limit $3`, [isTest, offset, limit])).map(({ month }) => month);
  const sums = await db.query<Sum>(
    `select ${local} as month, e.kind, ${audSum} as amount from esim.money_entries e where esim.is_test_order(e.order_id) = $1 and ${local} = any($2::text[]) group by 1, 2`, [isTest, months]);
  const sold = await db.query<{ month: string; orders: number; esims: number }>(
    `select ${local} as month, count(distinct e.order_id) as orders, count(*) as esims from esim.money_entries e
      where e.kind = 'Sale' and esim.is_test_order(e.order_id) = $1 and ${local} = any($2::text[]) group by 1`, [isTest, months]);
  return months.map((month) => monthOf(month, sums, sold.find((one) => one.month === month)));
}

export interface CurrencyLine { kind: Figure; currency: string; amount: number; aud: number | null; points: number | null }
/** One month, by currency. */
export async function reportMonth(db: Db, month: string, isTest: boolean): Promise<{ sum: ReportMonth; lines: CurrencyLine[]; unknownOrders: { currency: string | null; amount: number | null; count: number }[]; withoutCost: number }> {
  const lines = await db.query<CurrencyLine>(
    `select e.kind, e.currency, sum(e.amount) as amount, ${audSum} as aud, sum(e.points) as points
       from esim.money_entries e where ${within} and esim.is_test_order(e.order_id) = $2 group by e.kind, e.currency order by e.currency`, [month, isTest]);
  const totals = await db.query<Sum>(`select $1 as month, e.kind, ${audSum} as amount from esim.money_entries e where ${within} and esim.is_test_order(e.order_id) = $2 group by e.kind`, [month, isTest]);
  const sold = await db.one<{ month: string; orders: number; esims: number }>(
    `select $1 as month, count(distinct e.order_id) as orders, count(*) as esims from esim.money_entries e where ${within} and e.kind = 'Sale' and esim.is_test_order(e.order_id) = $2`, [month, isTest]);
  // They belong to no order, so they are in no margin until staff link them to one.
  const unknownOrders = await db.query<{ currency: string | null; amount: number | null; count: number }>(
    `select e.currency, sum(e.cost) as amount, count(*) as count from (select u.*, u.ordered_at as at from esim.unknown_orders u) e join esim.supplier_accounts a on a.id = e.account_id
      where ${within} and (a.environment = 'Test') = $2 and not exists (select 1 from esim.supplier_orders s where s.account_id = e.account_id and s.reference = e.reference) group by e.currency order by e.currency`, [month, isTest]);
  const { count: withoutCost } = (await db.one<{ count: number }>(
    `select count(*) as count from (select s.ended_at as at, u.order_id from esim.supplier_orders s join esim.order_units u on u.id = s.unit_id where s.status = 'Ordered' and s.cost is null) e
      where ${within} and esim.is_test_order(e.order_id) = $2`, [month, isTest]))!;
  lines.sort((a, b) => figureNames.indexOf(a.kind) - figureNames.indexOf(b.kind));
  return { sum: monthOf(month, totals, sold), lines, unknownOrders, withoutCost };
}

export interface ReportEntry { at: Date; date: string; reference: string; number: number | null; sku: string | null; kind: Figure; currency: string; amount: number; aud: number | null; points: number | null }
/** Everything behind a month. It names no customer, and nothing that installs an eSIM. */
export const reportEntries = (db: Db, month: string, isTest: boolean, offset = 0, limit: number | null = null): Promise<ReportEntry[]> => db.query(
  `select e.at, to_char(e.at at time zone ${zone}, 'YYYY-MM-DD') as date, o.reference, u.number, p.sku, e.kind, e.currency, e.amount, round(esim.aud(e.amount, e.currency, e.at), 2) as aud, e.points
     from esim.money_entries e join esim.orders o on o.id = e.order_id left join esim.order_units u on u.id = e.unit_id
     left join esim.quote_units q on q.quote_id = o.quote_id and q.number = u.number left join esim.products p on p.id = q.product_id
    where ${within} and esim.is_test_order(e.order_id) = $2 order by e.at, o.reference, u.number nulls first, e.kind offset $3 limit $4`, [month, isTest, offset, limit]);
