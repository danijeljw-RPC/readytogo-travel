import type { Db } from "../lib/db.ts";

export type OrderStatus = "AwaitingPayment" | "Paid" | "Cancelled" | "Expired";
export type EventReason = "placed" | "paid_with_points" | "paid" | "customer_cancelled" | "not_paid_in_time";
/** Every status that an order gets is written down with it. */
export const addEvent = (tx: Db, orderId: string, status: OrderStatus, reason: EventReason, by: string, at: Date) => tx.run(
  "insert into esim.order_events (order_id, status, reason, created_by, created_at) values ($1, $2, $3, $4, $5)", [orderId, status, reason, by, at]);
