import type { Db } from "../lib/db.ts";
import { isUuid } from "../lib/ids.ts";
import { parseBinding } from "../search/offers.ts";
import { type Checkout, currentRevision, refundedPayment, refundOf } from "./checkout.ts";
import { refundResponse } from "./contracts.ts";
import { loadCheckout, loadCheckouts } from "./store.ts";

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
      problemCaseCount: checkout.recoveryCases.length, createdAt: checkout.createdAt,
    };
  });
}

export async function getBooking(db: Db, checkoutId: string) {
  const checkout = await loadCheckout(db, checkoutId);
  if (!checkout) return null;
  const [versions, problemCases] = await Promise.all([versionsOf(db, checkout), listProblemCases(db, checkoutId)]);
  const revision = currentRevision(checkout);
  const travellers = new Map(checkout.travellers.map((traveller) => [traveller.travellerId, traveller]));
  return {
    checkoutId, customerId: checkout.customerId, tripId: checkout.tripId, status: checkout.status, total: revision.total,
    currency: revision.transactionCurrency, createdAt: checkout.createdAt, updatedAt: checkout.updatedAt,
    travellers: [...travellers.values()].map(({ givenName, familyName, isMinor }) => ({ name: `${givenName} ${familyName}`, isMinor })),
    components: checkout.components.map((component) => ({
      componentBookingId: component.id, product: component.product,
      detail: revision.components.find((item) => item.offerId === component.offerId)?.productDetail ?? "",
      status: component.status, supplier: parseBinding(component.providerBinding)?.provider ?? "",
      supplierReference: component.providerBookingReference, failureCode: component.failureCode, lastCheckedAt: component.lastReconciledAt,
      refund: refundResponse(refundOf(checkout, component.id)),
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

interface ProblemCase {
  id: string; category: string; reason: string; checkoutId: string | null; componentBookingId: string | null; createdAt: Date;
}
/** Checkout problems and later supplier-check problems, newest first. */
export const listProblemCases = (db: Db, checkoutId: string | null = null) => db.query<ProblemCase>(
  `select id, category, reason, checkout_id as "checkoutId", component_booking_id as "componentBookingId", created_at as "createdAt"
     from (select id, 'Checkout' as category, reason, checkout_session_id as checkout_id, component_booking_id, created_at
             from booking.booking_recovery_cases
           union all
           select o.id, o.category, o.reason, c.checkout_session_id, o.component_booking_id, o.created_at
             from booking.operational_cases o left join booking.component_bookings c on c.id = o.component_booking_id) cases
    where $1::uuid is null or checkout_id = $1
    order by created_at desc, id limit ${maximumResults}`,
  [checkoutId]);
