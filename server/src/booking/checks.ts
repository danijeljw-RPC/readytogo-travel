import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { claimNext, maximumAttempts, retryAt } from "../lib/queue.ts";
import { missingPerks } from "../search/perks.ts";
import { endOfTrip } from "../rewards/earn.ts";
import { keepAmounts } from "../margin/amounts.ts";
import { parseBinding } from "../search/offers.ts";
import { SupplierError } from "../suppliers/http.ts";
import { changeCase, gaveUpCategory, openCase } from "./cases.ts";
import { isCustomersOwn, readCancellation } from "./cancellations.ts";
import { nextDeskCheck } from "./service-desk.ts";
import { keepCancelIntent, keepFinalRefund, nextRefundCheck } from "./final-refunds.ts";
import { applyRetrievedStatus, type Checkout, type Component, currentRevision, endsUnconfirmed, isRecordedAsNotMade, lastPayment, type Product, recordCancellation } from "./checkout.ts";
import { applyExtras, isWaitingForExtras, nextExtraDeadline, openExtraCases } from "./extra-sales.ts";
import { enqueueBookingChange, enqueueExtrasFailed, enqueueStayNews, enqueueTicketNews, enqueueVoucherNews, isBooked, isStopped, releaseConfirmation, scheduleReminder } from "./customer-messages.ts";
import { checkFlightRequests, forgetFlightRequests } from "./flight-requests.ts";
import { keepAddOnCodes } from "./hotel-addons.ts";
import { forgetStayRequests } from "./stay-requests.ts";
import { forgetArrivalNotes, keepArrivalNotes, keepRefundReport, tellOfReplacement } from "./hotel-events.ts";
import { type BookingServices, fateOf } from "./payment.ts";
import { forgetDetails } from "./prebooks.ts";
import { logSupplierFailure, type RetrievedState, supplierCheckout } from "./suppliers.ts";
import { enqueueCheck, loadCheckouts, saveCheckout } from "./store.ts";
import { type BookedExperience, endsOn, isAsAccepted, placeExperience, startsBetween } from "./experience-trip.ts";
import { canonicalSnapshot, canonicalVersion, describeChange, type Difference, snapshotHash, type Trip, tripOf, withEarlierPerks, withEarlierTicket } from "./versions.ts";
import { keepUntilTripEnds } from "./trip-end.ts";

// Asks suppliers how our bookings stand, on a schedule and whenever something suggests a change.
// A webhook only triggers a check: what is stored always comes from the supplier's own answer.

const hour = 60 * 60_000;
const day = 24 * hour;

interface Work {
  id: string; component_booking_id: string; attempts: number; consecutive_failures: number; source: string; correlation_id: string; created_at: Date;
}
type Outcome = "Succeeded" | "IgnoredStale" | "Retrying" | "Failed";
interface Previous { id: string; canonical_snapshot_json: string; metadata_json: string; effective_at: Date | null }

export async function checkBookings(services: BookingServices, limit = 25): Promise<void> {
  for (let count = 0; count < limit; count++) {
    const work = await claimNext<Work>(services.db, "booking.reconciliation_work", "due_at", services.now());
    if (!work) return;
    try {
      await check(services, work);
    } catch (error) {
      // Nothing was saved. The claim runs out and the check is made again.
      console.error(JSON.stringify({ message: "booking check failed", componentId: work.component_booking_id, error: String(error) }));
    }
  }
}

const load = async (db: Db, componentId: string) => {
  const [checkout] = await loadCheckouts(db, "join booking.component_bookings c on c.checkout_session_id = s.id where c.id = $1", [componentId]);
  return { checkout: checkout!, component: checkout!.components.find((item) => item.id === componentId)! };
};

async function check(services: BookingServices, work: Work): Promise<void> {
  const { db } = services;
  const componentId = work.component_booking_id;
  const startedAt = services.now();
  const finish = async (tx: Db, outcome: Outcome, errorCode: string | null, dueAt: Date | null) => {
    const at = services.now();
    await tx.run(
      `insert into booking.reconciliation_attempts
         (id, work_id, component_booking_id, attempt_number, started_at, completed_at, outcome, error_code, correlation_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [uuidv7(at), work.id, componentId, work.attempts, startedAt, at, outcome, errorCode, work.correlation_id]);
    // If another check was asked for meanwhile, the work is already pending again and stays that way.
    await tx.run(
      `update booking.reconciliation_work
          set status = $3, due_at = $4, consecutive_failures = $5, last_error_code = $6, lease_owner = null, lease_expires_at = null, updated_at = $7
        where id = $1 and status = 'Processing' and attempts = $2`,
      [work.id, work.attempts, dueAt ? "Pending" : "Completed", dueAt, outcome === "Retrying" ? work.consecutive_failures + 1 : 0,
        outcome === "Retrying" ? errorCode : null, at]);
  };
  const giveUp = (reason: string) => db.transaction(async (tx) => {
    await finish(tx, "Failed", reason, null);
    await openCase(tx, services.now(), { scope: "reconciliation", key: [componentId], componentId, category: gaveUpCategory, reason });
  });
  const retry = async (errorCode: string, exhausted: string) => {
    const { checkout, component } = await load(db, componentId);
    // Staff have decided without the supplier, and only want to hear of an answer.
    if (isRecordedAsNotMade(component)) return db.transaction((tx) => finish(tx, "Failed", errorCode, untilEnded(checkout, component, services.now())));
    const failures = work.consecutive_failures + 1;
    return failures >= maximumAttempts ? giveUp(exhausted)
      : db.transaction((tx) => finish(tx, "Retrying", errorCode, retryAt(failures, services.now())));
  };

  const booked = await db.one<{ product: Product; provider_binding: string; provider_booking_reference: string | null }>(
    "select product, provider_binding, provider_booking_reference from booking.component_bookings where id = $1", [componentId]);
  const reference = booked?.provider_booking_reference;
  if (!booked || !reference) return giveUp("booking_reference_unavailable");

  let found;
  try {
    found = await supplierCheckout(services.suppliers, parseBinding(booked.provider_binding)?.provider ?? "").retrieve(booked.product, reference);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return retry("supplier_retrieval_failed", "supplier_retrieval_retry_exhausted");
  }
  const { state: answered, isCharged } = found;
  if (found.reference !== reference) return giveUp("booking_reference_mismatch");
  if (!answered) return retry("supplier_state_unavailable", "supplier_state_retry_exhausted");
  if (answered.product !== booked.product) return giveUp("booking_product_mismatch");

  const asked = await load(db, componentId);
  const fate = endsUnconfirmed(asked.component, answered.status, isCharged) ? await fateOf(services, lastPayment(asked.checkout)!, found) : undefined;

  await db.transaction(async (tx) => {
    const { checkout, component } = await load(tx, componentId);
    // The supplier has replaced the booking since it was asked. What it says about the old one is not about ours any more.
    if (component.providerBookingReference !== reference) return finish(tx, "IgnoredStale", "booking_reference_changed", services.now());
    const previous = await tx.one<Previous>(
      `select id, canonical_snapshot_json, metadata_json, effective_at from booking.booking_versions
        where component_booking_id = $1 order by version_number desc limit 1`, [componentId]);
    const tripBefore = previous ? (JSON.parse(previous.metadata_json) as { trip?: Trip }).trip ?? null : null;
    const state = withEarlierTicket(withEarlierPerks(answered, tripBefore), tripBefore);
    const now = services.now();
    const isNotMade = isRecordedAsNotMade(component);
    // It stands or was charged, although the customer was told that it was not made.
    const wasMade = (component.status === "Failed" || component.status === "RefundRequired")
      && (isCharged || (answered.status === "Confirmed" && (isNotMade || answered.supplierObservedAt === null)));
    if (wasMade || isNotMade || isStale(answered, component, previous?.effective_at ?? null)) {
      if (wasMade) await openCase(tx, now, { scope: "reconciliation", key: [componentId], componentId, category: gaveUpCategory, reason: "booking_confirmed_after_it_ended" });
      const next = isNotMade && answered.status === "Pending" ? untilEnded(checkout, component, now) : nextCheck(component, work.created_at, now);
      return finish(tx, "IgnoredStale", "supplier_state_stale", next);
    }

    const accepted = currentRevision(checkout).components.find(({ product }) => product === component.product)?.facts;
    const experience = accepted?.product === "Experience" && state.experience ? placeExperience(accepted, tripBefore?.experience ?? null, state.experience) : undefined;
    const snapshot = canonicalSnapshot(state, experience);
    const hash = snapshotHash(snapshot);
    const isChanged = component.currentCanonicalHash !== hash;
    component.lastReconciledAt = now.toISOString();
    component.nextDepartureAt = nextDeparture(state, now, experience);
    if (isChanged) {
      component.currentCanonicalHash = hash;
      component.currentVersionNumber += 1;
    }
    const before = component.status;
    const isOwnCancellation = state.status === "Cancelled" && isCustomersOwn(await readCancellation(tx, componentId), now);
    const isNeverMade = endsUnconfirmed(component, state.status, isCharged);
    if (isOwnCancellation) recordCancellation(checkout, component, now);
    else applyRetrievedStatus(checkout, component, state.status, now, { fate, isCharged });
    const extras = isBooked(component.status) && state.status === "Confirmed" ? applyExtras(checkout, componentId, found.services ?? null, now) : null;
    await saveCheckout(tx, checkout);
    if (found.addOns && isBooked(component.status)) await keepAddOnCodes(tx, now, services.payments.dataKeys, component, checkout, found.addOns);
    if (extras) {
      await openExtraCases(tx, now, componentId, extras);
      if (extras.failed.length > 0) await enqueueExtrasFailed(tx, now, checkout, componentId, extras.failed);
    }
    const payment = lastPayment(checkout);
    if (payment && component.status !== "BookingPending" && payment.status !== "OutcomeUnknown") await forgetDetails(tx, payment.providerPaymentReference);

    const trip = tripOf(state, experience);
    let isToldOfChange = false;
    if (isChanged) {
      const versionId = uuidv7(now);
      const change = describeChange(previous?.canonical_snapshot_json ?? null, snapshot);
      const metadata = {
        status: state.status, flightSegmentCount: state.flightSegments.length, hasHotel: state.hotel !== null, hasMeaningfulChange: change.flags.length > 0,
        trip,
      };
      await tx.run(
        `insert into booking.booking_versions
           (id, component_booking_id, version_number, observed_at, effective_at, source, canonicalisation_version, canonical_snapshot_json,
            canonical_hash, metadata_json, flags_json, diff_json, severity, correlation_id, next_departure_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [versionId, componentId, component.currentVersionNumber, now, state.supplierObservedAt, work.source, canonicalVersion, snapshot, hash,
          JSON.stringify(metadata), JSON.stringify(change.flags), JSON.stringify(change.diff), change.severity, work.correlation_id,
          component.nextDepartureAt]);
      // The first description of a booking changes nothing, unless it says the booking is gone.
      const hasStopped = isStopped(component.status) && !isStopped(before);
      const statusDiff: Difference[] = [{ path: "status", changeType: "replaced", oldValue: before, newValue: state.status }];
      if (!isOwnCancellation && !isNeverMade && (isBooked(before) || hasStopped) && (previous ? change.tellCustomer : hasStopped)) {
        isToldOfChange = true;
        await enqueueBookingChange(tx, now, checkout, componentId, versionId, previous ? change.severity : "TravelBlocking", {
          componentId, product: component.product, versionNumber: component.currentVersionNumber, previousVersionId: previous?.id ?? null, versionId,
          flags: previous ? change.flags : ["status"], diff: previous ? change.diff : statusDiff,
          before: tripBefore, after: trip,
        });
      }
      if (!previous && !isToldOfChange && isBooked(component.status)) isToldOfChange = await tellOfReplacement(tx, now, checkout, componentId, versionId, trip);
      // One that was never made has a case about its payment, if there is anything left to do.
      if (!isOwnCancellation && !isNeverMade && checkout.status !== "Cancelled" && (hasStopped || (previous && change.severity === "TravelBlocking"))) {
        await openCase(tx, now, {
          scope: "booking-change", key: [versionId], componentId, category: "TravelBlockingChange", reason: "customer_action_required",
        });
      }
    }
    if (found.cancelled) await keepFinalRefund(tx, now, checkout, component, found.cancelled);
    if (found.cancelIntentAt && state.status === "Confirmed" && isBooked(component.status)) await keepCancelIntent(tx, now, checkout, componentId, found.cancelIntentAt);
    if (component.product === "Flight") {
      if (isStopped(component.status)) await forgetFlightRequests(tx, now, componentId);
      else if (isChanged && previous) await checkFlightRequests(tx, now, componentId, state.flightSegments);
    }
    if (!previous && accepted?.product === "Experience" && state.experience && !isAsAccepted(accepted, state.experience)) {
      await openCase(tx, now, { scope: "experience-time", key: [componentId], componentId, category: "Experience", reason: "experience_time_differs" });
    }
    // The customer paid for what they were promised, so staff ask the supplier about a perk that the booking does not have.
    const promised = state.status === "Confirmed" && accepted?.product === "Hotel" ? accepted.stay?.perks ?? [] : [];
    const roomCount = accepted?.product === "Hotel" ? accepted.stay?.rooms.length ?? 1 : 1;
    const missing = missingPerks(promised, state.hotel?.perks, roomCount);
    if (missing.length > 0) {
      const perksBefore = tripBefore?.hotel?.perks;
      const missedBefore = missingPerks(promised, perksBefore, roomCount);
      // Once staff have dealt with it, only a further loss is news.
      const isNews = (perksBefore && missing.some((perk) => !missedBefore.includes(perk)))
        || !(await tx.one("select 1 from booking.operational_cases where component_booking_id = $1 and reason = $2", [componentId, perksMissing]));
      if (isNews) await openCase(tx, now, { scope: "perks", key: [componentId], componentId, category: "Perks", reason: perksMissing });
    }
    if (found.amounts) {
      const lastDay = state.hotel?.checkOut ?? state.flightSegments.at(-1)?.scheduledArrival.slice(0, 10) ?? (experience ? endsOn(experience) : null);
      await keepAmounts(tx, now, { componentId, environment: services.suppliers.environment, provider: parseBinding(component.providerBinding)?.provider ?? "", reference, endsOn: lastDay }, found.amounts);
    }
    if (isBooked(component.status)) await keepUntilTripEnds(tx, componentId, trip);
    if (found.hotel) {
      await keepRefundReport(tx, now, componentId, found.hotel, isBooked(component.status));
      if (isStopped(component.status)) {
        await forgetArrivalNotes(tx, componentId);
        await forgetStayRequests(tx, now, componentId);
      }
      // Those of the hotel before open nothing at this one, and may be newer.
      else if (trip.hotel && tripBefore?.hotel && trip.hotel.propertyName !== tripBefore.hotel.propertyName) await forgetArrivalNotes(tx, componentId);
      // Nothing that comes after the stay is of use, and its door codes should not come back.
      if (isBooked(component.status) && state.hotel && !hasLongEnded("Hotel", state.hotel.checkOut, now)) {
        const hasNotes = found.hotel.arrival !== null && await keepArrivalNotes(tx, now, services.payments.dataKeys, componentId, found.hotel.arrival, state.hotel.checkOut);
        // An email about a change shows the number too.
        const hasNumber = isChanged && !isToldOfChange && tripBefore !== null && trip.confirmation !== tripBefore.confirmation;
        if (hasNumber || hasNotes) await enqueueStayNews(tx, now, checkout, componentId, trip, { hasNumber, hasNotes });
      }
    }
    // An email about a change shows them too.
    if (trip.airlineReferences && isBooked(component.status) && isChanged && !isToldOfChange && tripBefore !== null && JSON.stringify(trip.airlineReferences) !== JSON.stringify(tripBefore.airlineReferences)) {
      await enqueueTicketNews(tx, now, checkout, componentId, trip, component.currentVersionNumber, { isNew: !tripBefore.airlineReferences });
    }
    if (experience?.hasVoucher && !tripBefore?.experience?.hasVoucher && isBooked(component.status) && !isToldOfChange) await enqueueVoucherNews(tx, now, checkout, componentId, trip);
    if (isBooked(component.status)) await scheduleReminder(tx, now, checkout, componentId, trip);
    // Travellers check in with the airline's own reference, which may follow a little later.
    const lacksReference = state.airlineReferences?.length === 0 || experience?.hasVoucher === false;
    if (trip.confirmation && !lacksReference) await releaseConfirmation(tx, componentId, now);
    const planned = nextCheck(component, work.created_at, now) ?? nextRefundCheck(checkout, component, found, now);
    // Also after the last departure, when nothing else is planned.
    const afterContact = await nextDeskCheck(tx, component, now);
    const usual = afterContact && (!planned || afterContact < planned) ? afterContact : planned;
    // A bag may be confirmed after its flight, and once the flight has left, staff still have to hear of one that is not.
    const latest = usual ?? nextExtraDeadline(checkout, componentId, now);
    const waited = now.getTime() - work.created_at.getTime();
    const next = latest && isBooked(component.status) && (isWaitingForExtras(checkout, componentId) || (lacksReference && waited < day))
      ? new Date(Math.min(latest.getTime(), now.getTime() + pendingInterval(waited))) : usual;
    const isNeverConfirmed = component.status === "BookingPending" && (next === null || (component.product === "Hotel" && hasLongEnded("Hotel", state.hotel?.checkOut ?? endOfTrip(checkout, componentId), now)));
    await finish(tx, "Succeeded", null, isNeverConfirmed ? null : next);
    // Staff are told once, however often a customer or the supplier has it checked again.
    if (isNeverConfirmed && !(await tx.one("select 1 from booking.operational_cases where component_booking_id = $1 and reason = $2", [componentId, neverConfirmed]))) {
      await openCase(tx, now, { scope: "reconciliation", key: [componentId], componentId, category: gaveUpCategory, reason: neverConfirmed });
    }
  });
}

/** Staff close a case. If the checks of a booking had given up before its time, they begin again. */
export const resolveCase = (db: Db, now: Date, id: string, staffSubject: string, note: string): Promise<boolean> => db.transaction(async (tx) => {
  if (!(await changeCase(tx, now, id, staffSubject, { action: "resolve", note }))) return false;
  const about = await tx.one<{ componentId: string }>(
    `select component_booking_id as "componentId" from booking.operational_cases where id = $1 and category = $2 and component_booking_id is not null`, [id, gaveUpCategory]);
  if (!about) return true;
  const { checkout, component } = await load(tx, about.componentId);
  const end = endOfTrip(checkout, component.id);
  if (component.providerBookingReference && end !== null && !isOver(component) && !hasLongEnded(component.product, end, now)) {
    await enqueueCheck(tx, component, "Staff", `checkout:${checkout.id.replaceAll("-", "")}`, now);
  }
  return true;
});

const perksMissing = "accepted_perks_missing";
const neverConfirmed = "booking_never_confirmed";
/** The day after the last one of a trip has begun. A trip without known dates counts as over, so that staff can still decide. */
export const hasEnded = (lastDay: string | null, now: Date): boolean => lastDay === null || now.getTime() >= Date.parse(lastDay) + day;
/** Tomorrow, or null once the trip is over. */
const untilEnded = (checkout: Checkout, { id }: Component, now: Date): Date | null => (hasEnded(endOfTrip(checkout, id), now) ? null : new Date(now.getTime() + day));
/** A supplier that still has not confirmed a stay a week after its check-out never will. Of a flight, only its last day counts. */
const hasLongEnded = (product: Product, lastDay: string | null, now: Date): boolean =>
  lastDay !== null && now.getTime() >= Date.parse(lastDay) + (product === "Hotel" ? 7 : 1) * day;

const isOver = (component: Component): boolean => ["Cancelled", "Failed", "RefundRequired", "Completed"].includes(component.status);

/** An answer older than what we already have, or one that would revive a finished booking without proof that it is newer. */
function isStale(state: RetrievedState, component: Component, previous: Date | null): boolean {
  const observed = state.supplierObservedAt;
  if (isOver(component) && (state.status === "Pending" || state.status === "Confirmed")) return !observed || !previous || observed <= previous;
  return observed !== null && previous !== null && observed < previous;
}

/** The next flight still to leave, so the way home is watched after the way out has flown, or the start of an experience. */
function nextDeparture(state: RetrievedState, now: Date, experience: BookedExperience | undefined): string | null {
  const departures = [...state.flightSegments.map((segment) => new Date(segment.scheduledDeparture)), ...(experience ? [startsBetween(experience).latest] : [])].map((time) => time.toISOString());
  return departures.filter((departure) => departure > now.toISOString()).sort()[0] ?? null;
}

const minute = 60_000;
/** How soon to ask again about a paid booking the supplier has not confirmed: often at first, then less so. */
const pendingInterval = (waited: number): number => waited < hour ? 5 * minute : waited < day ? 30 * minute : 6 * hour;

/** A paid booking is watched closely until it is confirmed or its flights have left. After that it follows the usual schedule. */
function nextCheck(component: Component, askedSince: Date, now: Date): Date | null {
  const usual = usualCheck(component, now);
  if (!usual || component.status !== "BookingPending") return usual;
  return new Date(Math.min(usual.getTime(), now.getTime() + pendingInterval(now.getTime() - askedSince.getTime())));
}

/** Hotels are checked daily. Flights and experiences are too, then hourly in the last day before they begin. */
function usualCheck(component: Component, now: Date): Date | null {
  if (isOver(component)) return null;
  const tomorrow = now.getTime() + day;
  if (component.product === "Hotel") return new Date(tomorrow);
  const departure = component.nextDepartureAt ? Date.parse(component.nextDepartureAt) : 0;
  if (departure <= now.getTime()) return null;
  return new Date(departure <= tomorrow ? now.getTime() + hour : Math.min(tomorrow, departure - day));
}
