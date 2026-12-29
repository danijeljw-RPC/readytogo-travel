import type { Db } from "../lib/db.ts";

/** A customer's own request to cancel, and the refund they agreed to. */
export interface CancellationRequest {
  requestedAt: string;
  /** When the supplier took the request, if it did not finish at once. */
  acceptedAt: string | null;
  refundAmount: number | null;
  cancellationFee: number | null;
  currency: string | null;
  isEstimate: boolean;
}

const lostAnswerMs = 24 * 60 * 60_000;

export const readCancellation = async (db: Db, componentId: string): Promise<CancellationRequest | null> =>
  (await db.one<{ request: CancellationRequest | null }>(
    "select cancellation_request as request from booking.component_bookings where id = $1", [componentId]))?.request ?? null;

export const saveCancellation = (db: Db, componentId: string, request: CancellationRequest | null): Promise<number> =>
  db.run("update booking.component_bookings set cancellation_request = $2 where id = $1", [componentId, request && JSON.stringify(request)]);

/**
 * Whether a cancellation found now is the one the customer asked for. If the supplier's answer was
 * lost, only a recent request counts: a much later cancellation is the supplier's own.
 */
export const isCustomersOwn = (request: CancellationRequest | null, now: Date): request is CancellationRequest =>
  request !== null && (request.acceptedAt !== null || now.getTime() - Date.parse(request.requestedAt) < lostAnswerMs);
