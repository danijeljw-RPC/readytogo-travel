import { followBooking } from "../coupons/apply.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { lockMember } from "../rewards/members.ts";
import { followWithPoints, knownRefund, type SavedState } from "../rewards/redemptions.ts";
import { changeCase, openCancellationCases, openCase } from "./cases.ts";
import { type Checkout, type Component, type ComponentStatus, type Product, usesPoints } from "./checkout.ts";
import { enqueueProgress } from "./customer-messages.ts";
import { oweLaterExtras, sellExtras } from "./extra-sales.ts";
import { withHotelNumber } from "./itinerary.ts";
import { oweRefunds } from "./refunds.ts";
import { StaleCheckout } from "./stale.ts";

/** When each loaded checkout was last saved, and how its bookings and refunds stood, so a save can tell what is new. */
const saved = new WeakMap<Checkout, { at: string } & SavedState>();
const remember = (checkout: Checkout) => saved.set(checkout, {
  at: checkout.updatedAt, statuses: new Map(checkout.components.map(({ id, status }) => [id, status])),
  refunds: new Map(checkout.refunds.map((refund) => [refund.componentBookingId, knownRefund(refund)])),
});

/** Database times arrive in the server's own format; everything here compares ISO strings in UTC. */
const parse = <T>(json: string): T => JSON.parse(json, (name, value: unknown) =>
  name.endsWith("At") && typeof value === "string" && /(Z|[+-]\d\d(:?\d\d)?)$/.test(value) ? new Date(value).toISOString() : value) as T;

const rows = (columns: string, from: string, order: string) =>
  `(select coalesce(json_agg(json_build_object(${columns.split(" ").map((name) => `'${name}', x.${snake(name)}`).join(", ")}) order by ${order}), '[]')
      from ${from} x`;
const snake = (name: string): string => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const trip = (order: "" | "desc") => `(select v.metadata_json::json -> 'trip' from booking.booking_versions v
        where v.component_booking_id = c.id order by v.version_number ${order} limit 1)`;

const loadSql = `
  select json_build_object(
    'id', s.id, 'customerId', s.customer_id, 'tripId', s.trip_id, 'status', s.status, 'customerLocale', s.customer_locale,
    'notificationTimeZoneId', s.notification_time_zone_id, 'createdAt', s.created_at, 'updatedAt', s.updated_at, 'expiresAt', s.expires_at,
    'revisions', (select json_agg(json_build_object(
        'id', r.id, 'number', r.number, 'total', r.total, 'couponId', r.coupon_id,
        'couponCode', (select k.code from booking.coupons k where k.id = r.coupon_id), 'points', r.points, 'pointsPerAud', r.points_per_aud, 'discount', r.discount, 'transactionCurrency', r.transaction_currency, 'termsHash', r.terms_hash,
        'expiresAt', r.expires_at, 'resolvedAt', r.resolved_at,
        'components', ${rows("id product offerId providerBinding productDetail facts minimumTotal breakdown providerRevision termsHash expiresAt resolvedAt",
          "booking.checkout_revision_components", "x.product desc")} where x.checkout_revision_id = r.id)
      ) order by r.number) from booking.checkout_revisions r where r.checkout_session_id = s.id),
    'acceptance', (select json_build_object('revisionNumber', a.revision_number, 'acceptedTotal', a.accepted_total, 'currency', a.currency,
        'termsHash', a.terms_hash, 'policyVersion', a.policy_version, 'acceptedAt', a.accepted_at)
      from booking.checkout_acceptances a where a.checkout_session_id = s.id),
    'travellers', ${rows("id offerId travellerId givenName familyName isMinor guardianAuthorityConfirmedAt ageAtTravel roomNumber isLead",
      "booking.traveller_snapshots", "x.id")} where x.checkout_session_id = s.id),
    'components', ${rows("id product offerId providerBinding status providerBookingReference failureCode createdAt updatedAt currentCanonicalHash currentVersionNumber lastReconciledAt nextDepartureAt remindsOfDeadline",
      "booking.component_bookings", "x.product desc")} where x.checkout_session_id = s.id),
    'payments', ${rows("id provider providerPaymentReference amount currency status providerReturnReference failureCode isCollected createdAt updatedAt",
      "booking.payment_attempts", "x.created_at, x.id")} where x.checkout_session_id = s.id),
    'recoveryCases', ${rows("id componentBookingId dedupeKey reason createdAt resolvedAt",
      "booking.booking_recovery_cases", "x.created_at, x.id")} where x.checkout_session_id = s.id),
    'refunds', ${rows("id componentBookingId amount fee currency isEstimate createdAt paidAmount paidBy paidAt",
      "booking.refunds", "x.created_at, x.id")} where x.checkout_session_id = s.id),
    'extraSales', ${rows("id componentBookingId requestKey paymentReference travellerId passengerIndex extraId category name seat origin destination quantity amount currency status createdAt updatedAt",
      "booking.extra_sales", "x.created_at, x.id")} where x.checkout_session_id = s.id),
    'extraRefunds', ${rows("id extraSaleId amount currency createdAt withdrawnAt paidAmount paidBy paidAt",
      "booking.extra_refunds", "x.created_at, x.id")} where x.checkout_session_id = s.id),
    'extraEvents', '[]'::json,
    'trips', (select coalesce(json_agg(json_build_object('componentId', c.id, 'first', ${trip("")}, 'latest', ${trip("desc")},
        'isMoved', exists (select 1 from booking.stay_moves m where m.component_booking_id = c.id and (m.kind = 'BookOut'
          or not exists (select 1 from booking.booking_versions v where v.component_booking_id = c.id and v.observed_at < m.found_at))),
        'references', (select json_agg(r.reference) from (select c.provider_booking_reference as reference
          union select m.from_reference from booking.stay_moves m where m.component_booking_id = c.id) r))), '[]')
      from booking.component_bookings c where c.checkout_session_id = s.id
        and exists (select 1 from booking.booking_versions v where v.component_booking_id = c.id)),
    'redemption', (select json_build_object('used', d.points, 'value', d.amount, 'returned', case d.status when 'Returned' then d.points_back else 0 end,
        'isReturning', d.status = 'Returning' and d.points_back > 0)
      from rewards.redemptions d where d.checkout_session_id = s.id order by d.status <> 'Returned' desc, d.taken_at desc nulls last, d.created_at desc limit 1),
    'cancellations', (select coalesce(json_agg(json_build_object('componentId', c.id, 'request', c.cancellation_request)), '[]')
      from booking.component_bookings c where c.checkout_session_id = s.id and c.cancellation_request is not null)
  )::text as checkout
  from booking.checkout_sessions s`;

export async function loadCheckouts(db: Db, filter: string, values: unknown[]): Promise<Checkout[]> {
  const found = await db.query<{ checkout: string }>(`${loadSql} ${filter}`, values);
  return found.map((row) => {
    const checkout = parse<Checkout>(row.checkout);
    checkout.trips = checkout.trips.map(withHotelNumber);
    remember(checkout);
    return checkout;
  });
}

export const loadCheckout = async (db: Db, id: string): Promise<Checkout | undefined> =>
  (await loadCheckouts(db, "where s.id = $1", [id]))[0];

/** Saves the whole checkout and queues what its customer should hear, or throws StaleCheckout and saves nothing. */
export async function saveCheckout(db: Db, checkout: Checkout): Promise<void> {
  const last = saved.get(checkout);
  const version = last?.at;
  // Every save moves the time on, so two saves in one millisecond can never look the same.
  if (version && checkout.updatedAt <= version) checkout.updatedAt = new Date(Date.parse(version) + 1).toISOString();
  await db.transaction(async (tx) => {
    // The member always before the checkout, as when points are held and given back.
    if (usesPoints(checkout)) await lockMember(tx, checkout.customerId);
    const isSaved = version
      ? await tx.run("update booking.checkout_sessions set status = $3, updated_at = $4, expires_at = $5 where id = $1 and updated_at = $2",
        [checkout.id, version, checkout.status, checkout.updatedAt, checkout.expiresAt])
      : await tx.run(
        `insert into booking.checkout_sessions
           (id, customer_id, trip_id, status, customer_locale, notification_time_zone_id, created_at, updated_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [checkout.id, checkout.customerId, checkout.tripId, checkout.status, checkout.customerLocale, checkout.notificationTimeZoneId,
          checkout.createdAt, checkout.updatedAt, checkout.expiresAt]);
    if (!isSaved) throw new StaleCheckout();

    const checkoutSessionId = checkout.id;
    const owned = <T extends object>(items: readonly T[]) => items.map((item) => ({ ...item, checkoutSessionId }));
    await upsert(tx, "checkout_revisions", owned(checkout.revisions.map(({ components: _, couponCode: __, ...revision }) => revision)), "id", ["expires_at"]);
    await upsert(tx, "checkout_revision_components",
      checkout.revisions.flatMap((revision) => revision.components.map((component) => ({ ...component, checkoutRevisionId: revision.id }))),
      "id", ["breakdown", "expires_at", "facts"]);
    if (!version) await upsert(tx, "traveller_snapshots", owned(checkout.travellers));
    if (checkout.acceptance) {
      await upsert(tx, "checkout_acceptances", owned([checkout.acceptance]), "checkout_session_id",
        ["revision_number", "accepted_total", "currency", "terms_hash", "policy_version", "accepted_at"]);
    } else if (version) {
      await tx.run("delete from booking.checkout_acceptances where checkout_session_id = $1", [checkout.id]);
    }
    await upsert(tx, "component_bookings", owned(checkout.components), "id",
      ["status", "provider_booking_reference", "failure_code", "updated_at", "current_canonical_hash", "current_version_number",
        "last_reconciled_at", "next_departure_at"]);
    await upsert(tx, "payment_attempts", owned(checkout.payments), "id",
      ["status", "provider_return_reference", "failure_code", "updated_at"]);
    await upsert(tx, "booking_recovery_cases", owned(checkout.recoveryCases));
    let laterOwed: string[] = [];
    if (last) {
      sellExtras(checkout, new Date(checkout.updatedAt));
      await oweRefunds(tx, checkout, last.statuses);
      laterOwed = oweLaterExtras(checkout, new Date(checkout.updatedAt));
    }
    await upsert(tx, "refunds", owned(checkout.refunds), "id",
      ["amount", "fee", "currency", "is_estimate", "paid_amount", "paid_by", "paid_at"]);
    await upsert(tx, "extra_sales", owned(checkout.extraSales), "id", ["status", "updated_at"]);
    await upsert(tx, "extra_sale_events", checkout.extraEvents);
    await upsert(tx, "extra_refunds", owned(checkout.extraRefunds), "id", ["amount", "withdrawn_at", "paid_amount", "paid_by", "paid_at"]);
    for (const componentId of laterOwed) await openCase(tx, new Date(checkout.updatedAt), { scope: "later-extras-refund", key: [componentId], componentId, category: "Extras", reason: "later_extras_on_cancelled_booking" });
    await followBooking(tx, checkout);
    if (usesPoints(checkout)) await followWithPoints(tx, checkout, last);
    if (last) {
      await enqueueProgress(tx, checkout, last.statuses);
      await closeCancellations(tx, checkout, last.statuses);
    }
  });
  checkout.extraEvents = [];
  remember(checkout);
}

/** Once the supplier has cancelled a booking, staff have nothing left to ask it. */
async function closeCancellations(tx: Db, checkout: Checkout, before: ReadonlyMap<string, ComponentStatus>): Promise<void> {
  for (const { id: componentId, status } of checkout.components) {
    if (status !== "Cancelled" || before.get(componentId) === status) continue;
    for (const { id } of await openCancellationCases(tx, componentId)) {
      await changeCase(tx, new Date(checkout.updatedAt), id, "supplier-check", { action: "resolve", note: "The supplier has cancelled the booking." });
    }
  }
}

/** Writes rows whose property names match the table's columns. Without columns to update, existing rows are left alone. */
async function upsert(db: Db, table: string, items: readonly object[], key = "id", updates: readonly string[] = []): Promise<void> {
  if (items.length === 0) return;
  const records = items.map((item) => Object.fromEntries(Object.entries(item).map(([name, value]) => [snake(name), value])));
  const columns = Object.keys(records[0]!).join(", ");
  await db.run(
    `insert into booking.${table} (${columns}) select ${columns} from json_populate_recordset(null::booking.${table}, $1)
     on conflict (${key}) do ${updates.length ? `update set ${updates.map((name) => `${name} = excluded.${name}`).join(", ")}` : "nothing"}`,
    [JSON.stringify(records)]);
}

/** Asks for a booking to be checked with its supplier now. Repeated requests share one piece of work. */
export const enqueueCheck = (
  db: Db, component: Pick<Component, "id"> & { product: Product }, source: string, correlationId: string, now: Date,
): Promise<number> => db.run(
  `insert into booking.reconciliation_work as work
     (id, component_booking_id, product, status, due_at, attempts, consecutive_failures, source, correlation_id, created_at, updated_at)
   values ($1, $2, $3, 'Pending', $4, 0, 0, $5, $6, $4, $4)
   on conflict (component_booking_id) do update set
     due_at = case when work.status = 'Completed' then excluded.due_at else least(work.due_at, excluded.due_at) end,
     status = 'Pending', source = excluded.source, correlation_id = excluded.correlation_id, lease_owner = null,
     lease_expires_at = null, last_error_code = null, updated_at = excluded.updated_at`,
  [uuidv7(now), component.id, component.product, now, source, correlationId]);
