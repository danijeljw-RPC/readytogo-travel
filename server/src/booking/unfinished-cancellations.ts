import type { Services } from "../lib/api.ts";
import { time } from "../lib/dates.ts";
import { causeOf, type Db } from "../lib/db.ts";
import { fingerprint } from "../lib/idempotency.ts";
import { displayMoney } from "../lib/money.ts";
import { type AcceptedCancellation, type CancellationRequest, endCancellation, isUnanswered, lastAccepted, lastAcceptedAt, lockCancellation, readCancellation } from "./cancellations.ts";
import { cancellationCategory as category, changeCase, openCase, openCancellationCases } from "./cases.ts";
import { type Checkout, type ComponentStatus, currentRevision } from "./checkout.ts";
import { enqueueCancellationDeclined, isBooked, startOf } from "./customer-messages.ts";
import { StaleCheckout } from "./stale.ts";
import { loadCheckout, loadCheckouts, saveCheckout } from "./store.ts";

// Suppliers may accept a cancellation and then never finish it, or turn it down after all. Staff settle those.

const hour = 60 * 60_000;
const followUpAfterMs = 48 * hour;
const beforeTripMs = 24 * hour;
const atOnce = 50;
const reason = "cancellation_not_finished";

/** Whether the supplier has accepted a cancellation and the booking still stands. */
export const isUnfinished = (status: ComponentStatus, request: CancellationRequest | null): request is AcceptedCancellation =>
  isBooked(status) && request !== null && request.acceptedAt !== null;

/** Opens one problem case for each accepted cancellation that takes too long, or whose trip is about to start. */
export async function followUpCancellations({ db, now }: Pick<Services, "db" | "now">): Promise<void> {
  // Marked first, so that one that fails keeps nobody else waiting.
  const found = await db.query<{ id: string }>(
    `update booking.component_bookings set cancellation_looked_at = $1 where id in (
       select id from booking.component_bookings
        where status in ('Confirmed', 'Completed') and cancellation_request ->> 'acceptedAt' <> coalesce(cancellation_case_for, '')
        order by cancellation_looked_at nulls first, id limit $2 for update skip locked)
     returning id`, [now(), atOnce]);
  for (const { id } of found) {
    await db.transaction((tx) => followUp(tx, now(), id)).catch((error: unknown) =>
      console.error(JSON.stringify({ message: "unfinished cancellation could not be followed up", componentId: id, ...causeOf(error) })));
  }
}

async function followUp(tx: Db, now: Date, componentId: string): Promise<void> {
  const { request, status, caseFor } = await lockCancellation(tx, componentId);
  // Another run, the supplier or staff may have been first.
  if (!isUnfinished(status, request) || caseFor === request.acceptedAt) return;
  if (now.getTime() - Date.parse(request.acceptedAt) < followUpAfterMs) {
    const [checkout] = await loadCheckouts(tx, "join booking.component_bookings c on c.checkout_session_id = s.id where c.id = $1", [componentId]);
    const start = startOfTrip(checkout!, componentId);
    if (!start || !(start.getTime() - now.getTime() <= beforeTripMs)) return;
  }
  await openCase(tx, now, problemOf(componentId, request));
  await tx.run("update booking.component_bookings set cancellation_case_for = $2 where id = $1", [componentId, request.acceptedAt]);
}

const problemOf = (componentId: string, { acceptedAt }: AcceptedCancellation) =>
  ({ scope: "cancellation", key: [componentId, acceptedAt], componentId, category, reason });

/** What the supplier accepted, as staff see it, and whether the customer has asked again since. */
export const describeCancellation = (request: AcceptedCancellation, bookedIn: string): [name: string, value: string][] => {
  const accepted = lastAccepted(request);
  const { requestedAt, refundAmount, cancellationFee, currency, isEstimate } = accepted;
  const show = (amount: number | null) => (amount === null ? "Not known" : displayMoney(currency ?? bookedIn, amount));
  return [
    ["Requested", time(requestedAt)], ["Accepted", time(lastAcceptedAt(accepted))], [isEstimate ? "Estimated refund" : "Refund", show(refundAmount)],
    [isEstimate ? "Estimated cancellation fee" : "Cancellation fee", show(cancellationFee)],
    ...(isUnanswered(request) ? [["Asked again", time(request.requestedAt)] as [string, string]] : []),
  ];
};
/** Tells whether a request is still the one that somebody looked at. */
export const markOf = (request: AcceptedCancellation): string => fingerprint(request);

export type DeclineRefusal = "cancellation-finished" | "cancellation-not-waiting" | "cancellation-changed";
/**
 * Records that the supplier turned down a cancellation it had accepted, and queues the customer's email. `mark` names the request
 * that staff saw. Returns why it was refused, or null.
 */
export async function declineCancellation(
  { db, now }: Pick<Services, "db" | "now">, checkoutId: string, componentId: string, mark: string, why: string, staffSubject: string,
): Promise<DeclineRefusal | null> {
  for (let attempt = 1; ; attempt++) {
    const checkout = (await loadCheckout(db, checkoutId))!;
    const { status } = checkout.components.find(({ id }) => id === componentId)!;
    const request = await readCancellation(db, componentId);
    if (status === "Cancelled") return "cancellation-finished";
    if (!isUnfinished(status, request)) return "cancellation-not-waiting";
    if (markOf(request) !== mark) return "cancellation-changed";
    const at = now();
    try {
      await db.transaction(async (tx) => {
        // Saving the checkout too makes this and a cancellation that is being recorded see each other.
        checkout.updatedAt = at.toISOString();
        await saveCheckout(tx, checkout);
        const current = (await lockCancellation(tx, componentId)).request;
        if (!isUnfinished(status, current) || markOf(current) !== mark) throw new StaleCheckout();
        await endCancellation(tx, componentId, request);
        const facts = describeCancellation(request, currentRevision(checkout).transactionCurrency).map(([name, value]) => `${name}: ${value}`);
        await resolveCases(tx, at, componentId, request, staffSubject, [why, "", ...facts].join("\n"));
        await enqueueCancellationDeclined(tx, at, checkout, componentId, request);
      });
      return null;
    } catch (error) {
      if (!(error instanceof StaleCheckout) || attempt === 5) throw error;
    }
  }
}

/** Closes what is open about this booking's cancellation. Without any, a case is made to hold the record. */
async function resolveCases(tx: Db, now: Date, componentId: string, request: AcceptedCancellation, staffSubject: string, note: string): Promise<void> {
  const open = await openCancellationCases(tx, componentId);
  let isRecorded = false;
  for (const { id } of open) if (await changeCase(tx, now, id, staffSubject, { action: "resolve", note })) isRecorded = true;
  if (isRecorded) return;
  const id = (await openCase(tx, now, problemOf(componentId, request)))!;
  await changeCase(tx, now, id, staffSubject, { action: "resolve", note });
  // There is nothing left for staff to do about it.
  await tx.run("update booking.operational_cases set alerted_at = $2 where id = $1", [id, now]);
}

/** Where a day begins first. A hotel whose time zone is not known counts as being there, so that its case opens early and never late. */
const earliestZone = "Pacific/Kiritimati";

/** As the supplier last described the trip, or else as it was booked. Null when neither says. */
function startOfTrip(checkout: Checkout, componentId: string): Date | null {
  const latest = checkout.trips.find((trip) => trip.componentId === componentId)?.latest;
  const { offerId } = checkout.components.find(({ id }) => id === componentId)!;
  const booked = currentRevision(checkout).components.find((item) => item.offerId === offerId)?.facts;
  const start = (trip: Parameters<typeof startOf>[0]) => startOf(trip, (booked?.product === "Hotel" && booked.timeZone) || earliestZone) ?? startOf(trip, earliestZone);
  return (latest && start(latest)) ?? (booked ? start(booked.product === "Hotel" ? { flights: [], hotel: booked } : booked.product === "Experience" ? { flights: [], hotel: null, experience: booked }
    : { flights: booked.ways.flat().map(({ departure }) => ({ scheduledDeparture: departure })), hotel: null }) : null);
}
