import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { OnceReply, OnceResult } from "../lib/idempotency.ts";
import type { Checkout } from "./checkout.ts";
import { type CheckoutResult, failure, toResponse } from "./contracts.ts";
import type { PaymentSession } from "./payment.ts";

/** What an idempotency record keeps. */
export type Stored = Omit<CheckoutResult, "status">;
export type Reply = OnceReply<Stored>;

const pendingRetrySeconds = 15;
export const completed = (status: number, checkout: Checkout | null, errorCode: string | null = null, session: PaymentSession | null = null): Reply =>
  ({ outcome: "Completed", status, value: { value: checkout && toResponse(checkout, session), errorCode, retryAfterSeconds: null } });
/** Nothing was charged or booked, so the same key may be used again. */
export const released = (status: number, checkout: Checkout | null, errorCode: string): Reply =>
  ({ ...completed(status, checkout, errorCode), outcome: "Released" });
export const waitingValue = (checkout: Checkout): Stored =>
  ({ value: toResponse(checkout, null, pendingRetrySeconds), errorCode: null, retryAfterSeconds: pendingRetrySeconds });
export const waiting = (checkout: Checkout): Reply => ({ outcome: "Completed", status: 202, value: waitingValue(checkout) });
/** 202 while the supplier or the payment is still deciding, otherwise 200. */
export const settled = (checkout: Checkout, pending: boolean): Reply => (pending ? waiting(checkout) : completed(200, checkout));

export const resultOf = (result: OnceResult<Stored>): CheckoutResult => result.outcome === "Conflict" || !result.value
  ? failure(409, "idempotency_conflict") : { ...result.value, status: result.status as ContentfulStatusCode };
