import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import type { ComponentStatus } from "./checkout.ts";

/** A customer's own request to cancel, and the refund they agreed to. The latest one counts. */
export interface CancellationRequest {
  id?: string;
  requestedAt: string;
  /** When the supplier first took a request without finishing it. Asking again does not move it, so it puts nothing off. */
  acceptedAt: string | null;
  /** When the supplier last took one. Missing on requests from before this was kept, as are the next two. */
  lastAcceptedAt?: string;
  /** When the supplier first took one with the refund it accepted last. The customer's email is about that. */
  refundAcceptedAt?: string;
  /** What counts again if the supplier refuses this one. */
  earlier?: CancellationRequest | null;
  refundAmount: number | null;
  cancellationFee: number | null;
  currency: string | null;
  isEstimate: boolean;
  /** How many points come back with the refund. Missing when none were used, or that is not known. */
  pointsReturned?: number | null;
}

export type AcceptedCancellation = CancellationRequest & { acceptedAt: string };

const lostAnswerMs = 24 * 60 * 60_000;

export const readCancellation = async (db: Db, componentId: string): Promise<CancellationRequest | null> =>
  (await db.one<{ request: CancellationRequest | null }>(
    "select cancellation_request as request from booking.component_bookings where id = $1", [componentId]))?.request ?? null;

/** Reads a booking's cancellation as it stands now, and keeps others from changing it until this is saved. */
export const lockCancellation = async (tx: Db, componentId: string) => (await tx.one<{ request: CancellationRequest | null; status: ComponentStatus; reference: string | null; caseFor: string | null }>(
  `select cancellation_request as request, status, provider_booking_reference as reference, cancellation_case_for as "caseFor" from booking.component_bookings where id = $1 for update`, [componentId]))!;

export const saveCancellation = (db: Db, componentId: string, request: CancellationRequest | null): Promise<number> =>
  db.run("update booking.component_bookings set cancellation_request = $2 where id = $1", [componentId, request && JSON.stringify(request)]);

export const lastAcceptedAt = (request: AcceptedCancellation): string => request.lastAcceptedAt ?? request.acceptedAt;
export const refundAcceptedAt = (request: AcceptedCancellation): string => request.refundAcceptedAt ?? request.acceptedAt;
const isAccepted = (request: CancellationRequest): request is AcceptedCancellation => request.acceptedAt !== null;
/** Whether the supplier has not answered this request, even if it accepted an earlier one. */
export const isUnanswered = (request: CancellationRequest): boolean => !isAccepted(request) || request.requestedAt > lastAcceptedAt(request);

/** The request that the supplier accepted last. */
export function lastAccepted(request: AcceptedCancellation): AcceptedCancellation {
  const { earlier } = request;
  return isUnanswered(request) && earlier && isAccepted(earlier) ? lastAccepted(earlier) : request;
}

/** This moment, or just after the last acceptance if that was saved in between: the times tell which came later. */
const laterThan = (moment: string, last: string | undefined): string =>
  last && moment <= last ? new Date(Date.parse(last) + 1).toISOString() : moment;

/**
 * Keeps a request before the supplier is asked. What was already accepted stays accepted, whatever comes of this one.
 * Null when the supplier has replaced the booking with this reference, as the customer then wanted to cancel another one.
 */
export const askCancellation = (db: Db, componentId: string, reference: string | null, asked: Omit<CancellationRequest, "id" | "acceptedAt" | "earlier">) => db.transaction(async (tx) => {
  const { request: earlier, reference: current } = await lockCancellation(tx, componentId);
  if (current !== reference) return null;
  const known = earlier && isAccepted(earlier) ? { acceptedAt: earlier.acceptedAt, lastAcceptedAt: lastAcceptedAt(earlier), refundAcceptedAt: refundAcceptedAt(earlier) } : null;
  const request = { ...asked, acceptedAt: null, ...known, id: uuidv7(new Date(asked.requestedAt)), requestedAt: laterThan(asked.requestedAt, known?.lastAcceptedAt), earlier };
  await saveCancellation(tx, componentId, request);
  return request;
});

const without = (request: CancellationRequest | null, id: string): CancellationRequest | null =>
  !request ? null : request.id === id ? request.earlier ?? null : request.earlier ? { ...request, earlier: without(request.earlier, id) } : request;

/** The supplier refused this request, so the one before it counts again. If staff or the supplier ended it meanwhile, nothing changes. */
export const withdrawCancellation = (db: Db, componentId: string, { id }: { id: string }): Promise<void> => db.transaction(async (tx) => {
  await saveCancellation(tx, componentId, without((await lockCancellation(tx, componentId)).request, id));
});

/** Puts an accepted request on record, under any that the customer made after it and the supplier has not answered yet. */
const under = (newer: CancellationRequest | null | undefined, accepted: AcceptedCancellation): AcceptedCancellation => {
  if (!newer || newer.id === accepted.id || !isUnanswered(newer) || newer.requestedAt < accepted.requestedAt) return accepted;
  const { acceptedAt, lastAcceptedAt: last, refundAcceptedAt: refundAt } = accepted;
  return { ...newer, acceptedAt, lastAcceptedAt: last!, refundAcceptedAt: refundAt!, requestedAt: laterThan(newer.requestedAt, last), earlier: under(newer.earlier, accepted) };
};

export async function acceptCancellation(tx: Db, componentId: string, request: CancellationRequest, now: Date): Promise<AcceptedCancellation> {
  const { request: found } = await lockCancellation(tx, componentId);
  const before = found && isAccepted(found) ? lastAccepted(found) : null;
  const at = [laterThan(now.toISOString(), before ? lastAcceptedAt(before) : undefined), request.requestedAt].toSorted()[1]!;
  const isSameRefund = before !== null && before.refundAmount === request.refundAmount && before.currency === request.currency;
  const { earlier: _, ...asked } = request;
  const accepted = { ...asked, acceptedAt: before?.acceptedAt ?? at, lastAcceptedAt: at, refundAcceptedAt: isSameRefund ? refundAcceptedAt(before) : at };
  await saveCancellation(tx, componentId, under(found, accepted));
  return accepted;
}

/** What is left of a request once the supplier has turned down what it accepted: only what it has not answered yet. */
const unanswered = (request: CancellationRequest | null | undefined): CancellationRequest | null => {
  if (!request || !isUnanswered(request)) return null;
  const { lastAcceptedAt: _, refundAcceptedAt: __, ...asked } = request;
  return { ...asked, acceptedAt: null, earlier: unanswered(request.earlier) };
};
export const endCancellation = (tx: Db, componentId: string, request: CancellationRequest): Promise<number> =>
  saveCancellation(tx, componentId, unanswered(request));

/**
 * Whether a cancellation found now is the one the customer asked for. If the supplier's answer was
 * lost, only a recent request counts: a much later cancellation is the supplier's own.
 */
export const isCustomersOwn = (request: CancellationRequest | null, now: Date): request is CancellationRequest =>
  request !== null && (request.acceptedAt !== null || now.getTime() - Date.parse(request.requestedAt) < lostAnswerMs);
