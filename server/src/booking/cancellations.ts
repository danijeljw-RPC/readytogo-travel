import type { Db } from "../lib/db.ts";
import type { ComponentStatus } from "./checkout.ts";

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

export type AcceptedCancellation = CancellationRequest & { acceptedAt: string };

const lostAnswerMs = 24 * 60 * 60_000;

export const readCancellation = async (db: Db, componentId: string): Promise<CancellationRequest | null> =>
  (await db.one<{ request: CancellationRequest | null }>(
    "select cancellation_request as request from booking.component_bookings where id = $1", [componentId]))?.request ?? null;

/** Reads a booking's cancellation as it stands now, and keeps others from changing it until this is saved. */
export const lockCancellation = async (tx: Db, componentId: string) => (await tx.one<{ request: CancellationRequest | null; status: ComponentStatus; caseFor: string | null }>(
  `select cancellation_request as request, status, cancellation_case_for as "caseFor" from booking.component_bookings where id = $1 for update`, [componentId]))!;

export const saveCancellation = (db: Db, componentId: string, request: CancellationRequest | null): Promise<number> =>
  db.run("update booking.component_bookings set cancellation_request = $2 where id = $1", [componentId, request && JSON.stringify(request)]);

/** Keeps a request before the supplier is asked. One that was already accepted stays accepted, whatever comes of this one. */
export const askCancellation = (db: Db, componentId: string, asked: Omit<CancellationRequest, "acceptedAt">) => db.transaction(async (tx) => {
  const { request: earlier } = await lockCancellation(tx, componentId);
  const request: CancellationRequest = { ...asked, acceptedAt: earlier?.acceptedAt ?? null };
  await saveCancellation(tx, componentId, request);
  return { request, earlier };
});

/** The supplier refused this request, so the earlier one counts again, unless staff ended that meanwhile. A newer one is left alone. */
export async function withdrawCancellation(db: Db, componentId: string, request: CancellationRequest, earlier: CancellationRequest | null): Promise<void> {
  const replace = (known: CancellationRequest, by: CancellationRequest | null) => db.run(
    "update booking.component_bookings set cancellation_request = $3 where id = $1 and cancellation_request = $2::jsonb", [componentId, JSON.stringify(known), by && JSON.stringify(by)]);
  if (!(await replace(request, earlier))) await replace({ ...request, acceptedAt: null }, null);
}

/** Asking again keeps the time of the first acceptance, so that it puts nothing off. Only a request without an answer is ever later than that. */
export async function acceptCancellation(tx: Db, componentId: string, request: CancellationRequest, now: Date): Promise<AcceptedCancellation> {
  const acceptedAt = (await lockCancellation(tx, componentId)).request?.acceptedAt ?? now.toISOString();
  const accepted = { ...request, acceptedAt, requestedAt: request.requestedAt < acceptedAt ? request.requestedAt : acceptedAt };
  await saveCancellation(tx, componentId, accepted);
  return accepted;
}

/** The supplier turned down what it had accepted. A later request that it has not answered yet still counts as asked. */
export const endCancellation = (tx: Db, componentId: string, request: CancellationRequest): Promise<number> =>
  saveCancellation(tx, componentId, request.acceptedAt && request.requestedAt > request.acceptedAt ? { ...request, acceptedAt: null } : null);

/**
 * Whether a cancellation found now is the one the customer asked for. If the supplier's answer was
 * lost, only a recent request counts: a much later cancellation is the supplier's own.
 */
export const isCustomersOwn = (request: CancellationRequest | null, now: Date): request is CancellationRequest =>
  request !== null && (request.acceptedAt !== null || now.getTime() - Date.parse(request.requestedAt) < lostAnswerMs);
