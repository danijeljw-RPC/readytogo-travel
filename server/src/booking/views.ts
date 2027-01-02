import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { parseBinding } from "../search/offers.ts";
import type { CancellationRequest } from "./cancellations.ts";
import type { FlightSegment } from "../search/flights.ts";
import { changedFacts } from "./itinerary.ts";
import { type Checkout, type Component, currentRevision, refundedPayment, refundOf } from "./checkout.ts";
import { costsOf, pricesOf } from "./costs.ts";
import { listProblemCases } from "./cases.ts";
import { extraSalesOf } from "./extra-sales.ts";
import { refundResponse } from "./contracts.ts";
import { stayRecords } from "./hotel-events.ts";
import { messageRecords } from "./organiser-messages.ts";
import { loadCheckout, loadCheckouts } from "./store.ts";
import { isUnfinished } from "./unfinished-cancellations.ts";

// Read-only views of bookings, for the customer's history and for support staff.

const maximumResults = 50;

interface VersionRow {
  component_booking_id: string; version_number: number; observed_at: Date; effective_at: Date | null; source: string;
  canonicalisation_version: string; severity: string; flags_json: string; diff_json: string;
}
const versionsOf = (db: Db, checkout: Checkout) => db.query<VersionRow>(
  `select component_booking_id, version_number, observed_at, effective_at, source, canonicalisation_version, severity, flags_json, diff_json
     from booking.booking_versions where component_booking_id = any($1::uuid[]) order by version_number`,
  [checkout.components.map((component) => component.id)]);

export async function getHistory(db: Db, checkout: Checkout) {
  const versions = await versionsOf(db, checkout);
  return {
    checkoutId: checkout.id,
    components: checkout.components.map((component) => ({
      componentId: component.id, product: component.product, currentStatus: component.status,
      currentVersionNumber: component.currentVersionNumber, lastReconciledAt: component.lastReconciledAt,
      versions: versions.filter((version) => version.component_booking_id === component.id).map((version) => ({
        number: version.version_number, observedAt: version.observed_at, effectiveAt: version.effective_at, source: version.source,
        canonicalisationVersion: version.canonicalisation_version, severity: version.severity,
        flags: JSON.parse(version.flags_json) as string[], diff: JSON.parse(version.diff_json) as unknown,
      })),
    })),
  };
}

/**
 * Finds bookings by an exact checkout, booking or customer ID or supplier reference. Without a
 * query it lists the most recent. Names are not searchable, so staff cannot browse for people.
 */
export async function findBookings(db: Db, query: string) {
  const component = "exists (select 1 from booking.component_bookings c where c.checkout_session_id = s.id and";
  const [filter, values] = isUuid(query) ? [`where s.id = $1 or s.customer_id = $1 or ${component} c.id = $1)`, [query]]
    : query ? [`where ${component} c.provider_booking_reference = $1)`, [query]] : ["", []];
  const found = await loadCheckouts(db, `${filter} order by s.created_at desc limit ${maximumResults}`, values);
  return found.map((checkout) => {
    const revision = currentRevision(checkout);
    return {
      checkoutId: checkout.id, status: checkout.status,
      summary: revision.components.map((item) => item.productDetail).join(" + "),
      total: revision.total, currency: revision.transactionCurrency,
      supplierReferences: checkout.components.flatMap((item) => item.providerBookingReference ?? []),
      problemCaseCount: checkout.recoveryCases.filter((item) => !item.resolvedAt).length, createdAt: checkout.createdAt,
    };
  });
}

const cancellationsOf = async (db: Db, checkout: Checkout) => (await db.query<{ id: string; request: CancellationRequest | null }>(
  "select id, cancellation_request as request from booking.component_bookings where checkout_session_id = $1", [checkout.id]))
  .flatMap(({ id, request }) => (isUnfinished(checkout.components.find((component) => component.id === id)!.status, request) ? [{ id, request }] : []));

const flightsNow = (checkout: Checkout, { id, offerId }: Component): FlightSegment[] => {
  const facts = currentRevision(checkout).components.find((item) => item.offerId === offerId)?.facts;
  const now = changedFacts(checkout, id, facts) ?? facts;
  return now?.product === "Flight" ? now.ways.flat() : [];
};

const ticketNow = (checkout: Checkout, { id }: Component) => {
  const latest = checkout.trips.find(({ componentId }) => componentId === id)?.latest;
  return { airlineReferences: latest?.airlineReferences ?? [], ticketedAt: latest?.ticketedAt ?? null };
};

export async function getBooking(db: Db, checkoutId: string) {
  const checkout = await loadCheckout(db, checkoutId);
  if (!checkout) return null;
  const ids = checkout.components.map(({ id }) => id);
  const [messages, stays, versions, problemCases, requests] = await Promise.all([messageRecords(db, ids), stayRecords(db, ids), versionsOf(db, checkout), listProblemCases(db, { checkoutId }), cancellationsOf(db, checkout)]);
  const revision = currentRevision(checkout);
  const travellers = new Map(checkout.travellers.map((traveller) => [traveller.travellerId, traveller]));
  return {
    checkoutId, customerId: checkout.customerId, tripId: checkout.tripId, status: checkout.status, total: revision.total,
    currency: revision.transactionCurrency, costs: costsOf(checkout), prices: pricesOf(checkout), createdAt: checkout.createdAt, updatedAt: checkout.updatedAt,
    travellers: [...travellers.values()].map(({ travellerId, givenName, familyName, isMinor, roomNumber, isLead }) => ({ travellerId, name: `${givenName} ${familyName}`, isMinor, roomNumber, isLead })),
    components: checkout.components.map((component) => ({
      componentBookingId: component.id, product: component.product,
      detail: revision.components.find((item) => item.offerId === component.offerId)?.productDetail ?? "",
      /** As it stands now. Empty for a stay. */
      flights: flightsNow(checkout, component),
      status: component.status, supplier: parseBinding(component.providerBinding)?.provider ?? "",
      supplierReference: component.providerBookingReference, failureCode: component.failureCode, lastCheckedAt: component.lastReconciledAt,
      refund: refundResponse(refundOf(checkout, component.id)), extras: extraSalesOf(checkout, component.id),
      /** Null for a stay. */
      ticket: component.product === "Flight" ? ticketNow(checkout, component) : null,
      /** Null for a flight. */
      stay: stays.has(component.id) ? { hotelConfirmation: checkout.trips.find(({ componentId }) => componentId === component.id)?.latest?.hotelConfirmation ?? null, ...stays.get(component.id)! } : null,
      /** That an organiser has written, but never what. */
      organiserMessages: messages.get(component.id)!,
      /** What the supplier has accepted and not finished. */
      cancellation: requests.find(({ id }) => id === component.id)?.request ?? null,
      changes: versions.filter((version) => version.component_booking_id === component.id).reverse()
        .map((version) => ({ version: version.version_number, observedAt: version.observed_at, source: version.source, severity: version.severity })),
    })),
    payments: checkout.payments.map((payment) => ({
      amount: payment.amount, currency: payment.currency, ...refundedPayment(checkout, payment), paymentReference: payment.providerPaymentReference,
      failureCode: payment.failureCode, createdAt: payment.createdAt,
    })),
    problemCases,
  };
}
