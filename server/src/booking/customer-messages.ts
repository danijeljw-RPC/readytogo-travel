import type { BookedExperience } from "./experience-trip.ts";
import type { Services } from "../lib/api.ts";
import { withOffset } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { attemptSend, claimNext, type SendResult, settleMessage } from "../lib/queue.ts";
import { isUsageNews, releaseUsageNews, type UsageTemplate, usageKinds } from "../esim/usage-news.ts";
import { acceptedTermsOf } from "../rewards/members.ts";
import { currentTerms } from "../rewards/settings.ts";
import { type AcceptedCancellation, isCustomersOwn, readCancellation, refundAcceptedAt } from "./cancellations.ts";
import { openCase } from "./cases.ts";
import { type Checkout, type Component, type ComponentStatus, type ExtraSale, hasPaid, lastPayment, refundOf } from "./checkout.ts";
import type { Severity, Trip } from "./versions.ts";

// Everything we tell customers about their bookings and account waits here. Each message is saved
// together with the change it reports, so it can be neither lost nor sent twice.

export type PayoutTemplate = "payout-requested-v1" | "payout-paid-v1" | "payout-rejected-v1" | "payout-failed-v1";
export type Template =
  | "booking-confirmed-v1" | "booking-pending-v1" | "booking-failed-v1" | "booking-cancelled-v1" | "cancellation-requested-v1" | "cancellation-declined-v1"
  | "booking-change-v1" | "stay-news-v1" | "ticket-news-v1" | "voucher-news-v1" | "organiser-message-v1" | "itinerary-v1" | "extras-failed-v1" | "booking-reminder-v1" | "cancellation-deadline-v1" | "refund-paid-v1" | "refund-none-v1" | "refund-known-v1" | "payment-checked-v1" | "account-closed-v1" | "points-terms-v1" | PayoutTemplate | UsageTemplate;
export interface CustomerMessage {
  /** The same for every attempt at one message, so the sender can drop repeats. */
  dedupeKey: string;
  customerId: string;
  checkoutId: string | null;
  componentBookingId: string | null;
  template: Template;
  locale: string;
  payload: unknown;
}
export type SendCustomerMessage = (message: CustomerMessage) => Promise<SendResult>;

const table = "booking.notification_outbox";
const minute = 60_000;
/** The airline's or hotel's own reference usually follows within a minute or two. */
const referenceWaitMs = 15 * minute;
const unsettledWaitMs = 10 * minute;
const reminderLeadMs = 48 * 60 * minute;

const unsettled: ComponentStatus[] = ["PaymentPending", "BookingPending", "RequiresSupport"];
const booked: ComponentStatus[] = ["Confirmed", "Completed"];
export const isBooked = (status: ComponentStatus): boolean => booked.includes(status);
export const isStopped = (status: ComponentStatus): boolean => ["Cancelled", "Failed", "RefundRequired"].includes(status);

/** Small changes wait until 7 am where the customer is. Anything that may affect travel goes out at once. */
export function notBefore(severity: Severity, timeZone: string, now: Date): Date {
  if (severity === "Material" || severity === "TravelBlocking") return now;
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" }).format(now);
  const hour = Number(local.slice(11, 13));
  if (hour >= 7 && hour < 22) return now;
  const day = new Date(`${local.slice(0, 10)}T00:00:00Z`);
  if (hour >= 22) day.setUTCDate(day.getUTCDate() + 1);
  return new Date(withOffset(`${day.toISOString().slice(0, 10)}T07:00:00`, timeZone)!);
}

interface NewMessage {
  customerId: string; checkoutId?: string; componentId?: string; versionId?: string; template: Template; locale: string; timeZone: string;
  /** What tells this message from an earlier one with the same template. */
  occasion?: string;
  payload?: object; severity?: Severity; dueAt?: Date;
}
/** Asking again for a message that is waiting or was sent does nothing. */
const enqueue = (db: Db, now: Date, message: NewMessage): Promise<number> => {
  const { customerId, checkoutId, componentId, versionId, occasion, template } = message;
  const about = [customerId, componentId, versionId, occasion].filter(Boolean).join(":");
  return db.run(
    `insert into ${table}
       (id, customer_id, checkout_id, component_booking_id, booking_version_id, dedupe_key, channel, template, severity, locale, time_zone_id,
        payload_json, status, attempts, not_before, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 'Email', $7, $8, $9, $10, $11, 'Pending', 0, $12, $13, $13)
     on conflict (dedupe_key) do nothing`,
    [uuidv7(now), customerId, checkoutId, componentId, versionId, sha256Hex(`${about}:Email:${template}`).toUpperCase(), template,
      message.severity ?? "Informational", message.locale, message.timeZone, JSON.stringify(message.payload ?? {}), message.dueAt ?? now, now]);
};
const about = (checkout: Checkout, componentId: string) => ({
  customerId: checkout.customerId, checkoutId: checkout.id, componentId, locale: checkout.customerLocale, timeZone: checkout.notificationTimeZoneId,
});

export const enqueueBookingChange = (
  db: Db, now: Date, checkout: Checkout, componentId: string, versionId: string | null, severity: Severity, payload: object,
): Promise<number> => enqueue(db, now, {
  ...about(checkout, componentId), ...(versionId ? { versionId } : {}), template: "booking-change-v1", severity, payload,
  dueAt: notBefore(severity, checkout.notificationTimeZoneId, now),
});

export const enqueueCancellationRequested = (db: Db, now: Date, checkout: Checkout, componentId: string, request: AcceptedCancellation): Promise<number> =>
  enqueue(db, now, { ...about(checkout, componentId), occasion: refundAcceptedAt(request), template: "cancellation-requested-v1", payload: request });
export const enqueueCancellationDeclined = (db: Db, now: Date, checkout: Checkout, componentId: string, { acceptedAt }: AcceptedCancellation): Promise<number> =>
  enqueue(db, now, { ...about(checkout, componentId), occasion: acceptedAt, template: "cancellation-declined-v1" });

export const enqueueAccountClosed = (db: Db, now: Date, customerId: string, locale: string, pointsLost: number): Promise<number> =>
  enqueue(db, now, { customerId, template: "account-closed-v1", locale, timeZone: "Australia/Sydney", payload: (pointsLost > 0 ? { pointsLost } : {}) satisfies AccountClosedPayload });
export interface AccountClosedPayload { pointsLost?: number }

export const enqueueTermsChanged = (db: Db, now: Date, customerId: string, locale: string, version: number): Promise<number> => {
  const timeZone = "Australia/Sydney";
  return enqueue(db, now, {
    customerId, occasion: `terms ${version}`, template: "points-terms-v1", locale, timeZone, payload: { version } satisfies TermsChanged, dueAt: notBefore("Informational", timeZone, now),
  });
};
interface TermsChanged { version: number }

/** Names the payout alone. What the email says is read when it is sent. */
export const enqueuePayoutMessage = (db: Db, now: Date, customerId: string, locale: string, payoutId: string, template: PayoutTemplate): Promise<number> =>
  enqueue(db, now, { customerId, occasion: payoutId, template, locale, timeZone: "Australia/Sydney", payload: { payoutId } satisfies PayoutPayload });
export interface PayoutPayload { payoutId: string }

export const enqueueUsageNews = (db: Db, now: Date, customerId: string, locale: string, unitId: string, template: UsageTemplate): Promise<number> =>
  enqueue(db, now, { customerId, occasion: unitId, template, locale, timeZone: "Australia/Sydney", payload: { unitId } satisfies UsagePayload });
export interface UsagePayload { unitId: string }
export const isUsage = (template: Template): template is UsageTemplate => Object.hasOwn(usageKinds, template);

export const enqueueRefundPaid = (db: Db, now: Date, checkout: Checkout, componentId: string): Promise<number> => {
  const { paidAmount: amount, currency } = refundOf(checkout, componentId)!;
  return enqueue(db, now, { ...about(checkout, componentId), template: "refund-paid-v1", payload: { amount, currency } });
};

export interface FailedExtras { extras: { name: string; flight: string | null; refund: number | null }[]; currency: string; /** False when no money was taken for them. Missing when it was. */ isCharged?: boolean }
/** As it waits to be sent. Another time means that it has changed since. */
type QueuedExtra = FailedExtras["extras"][number] & { id: string; changedAt: string };
type QueuedExtras = Omit<FailedExtras, "extras"> & { extras: QueuedExtra[] };
/** Seats and bags that the airline did not add. They were paid for, so the email says what goes back. */
export const enqueueExtrasFailed = (db: Db, now: Date, checkout: Checkout, componentId: string, failed: readonly ExtraSale[], isCharged = true): Promise<number> => enqueue(db, now, {
  ...about(checkout, componentId), template: "extras-failed-v1", occasion: failed.map(({ id, updatedAt }) => `${id} ${updatedAt}`).join(),
  payload: {
    ...(isCharged ? {} : { isCharged }), currency: failed[0]!.currency, extras: failed.map(({ id, updatedAt: changedAt, name, seat, quantity, origin, destination, amount }) => ({
      id, changedAt, name: seat ?? (quantity > 1 ? `${quantity} × ${name}` : name), flight: origin && destination ? `${origin} – ${destination}` : null,
      refund: amount === 0 || !isCharged ? 0 : checkout.extraRefunds.find(({ extraSaleId }) => extraSaleId === id)?.amount ?? null,
    })),
  } satisfies QueuedExtras,
});
export const enqueueExtraRefundPaid = (db: Db, now: Date, checkout: Checkout, { componentBookingId, id }: ExtraSale): Promise<number> => {
  const { paidAmount: amount, currency } = checkout.extraRefunds.find(({ extraSaleId }) => extraSaleId === id)!;
  return enqueue(db, now, { ...about(checkout, componentBookingId), occasion: id, template: "refund-paid-v1", payload: { amount, currency } });
};

export interface NoRefund { arePointsKept: boolean }
/** For a refund that was unknown and turned out to be nothing. */
export const enqueueRefundNone = (db: Db, now: Date, checkout: Checkout, componentId: string, arePointsKept: boolean): Promise<number> =>
  enqueue(db, now, { ...about(checkout, componentId), template: "refund-none-v1", payload: { arePointsKept } satisfies NoRefund });

export interface KnownRefund { amount: number; fee: number | null; currency: string }
/** The supplier has decided on a refund, and it is not what the customer was told. */
export async function enqueueRefundKnown(db: Db, now: Date, checkout: Checkout, componentId: string, payload: KnownRefund): Promise<void> {
  // An email about the cancellation that is still to be sent will say it itself.
  if (await db.one(`select 1 from ${table} where component_booking_id = $1 and template = 'booking-cancelled-v1' and status = 'Pending'`, [componentId])) return;
  await enqueue(db, now, { ...about(checkout, componentId), occasion: `${payload.currency} ${payload.amount} at ${now.toISOString()}`, template: "refund-known-v1", payload });
}

export interface CheckedPayment { isTaken: boolean }
/** The end of the email that says that a payment is being checked. One that is still to be sent will say it itself. */
export async function enqueuePaymentChecked(db: Db, now: Date, checkout: Checkout, componentId: string, isTaken: boolean): Promise<void> {
  const isTold = await db.one(`select 1 from ${table} where component_booking_id = $1 and template = 'booking-failed-v1' and status <> 'Pending'`, [componentId]);
  if (isTold) await enqueue(db, now, { ...about(checkout, componentId), template: "payment-checked-v1", payload: { isTaken } satisfies CheckedPayment });
}

interface UnpaidBooking { isUnpaid: true }
/** The payment was never made after all. Only for a customer who was told that the booking is pending, and apart from the email about a payment made later. */
async function enqueueNotPaid(db: Db, now: Date, checkout: Checkout, componentId: string): Promise<void> {
  const isTold = await db.one(`select 1 from ${table} where component_booking_id = $1 and template = 'booking-pending-v1' and status <> 'Pending'`, [componentId]);
  if (isTold) await enqueue(db, now, { ...about(checkout, componentId), occasion: "not-paid", template: "booking-failed-v1", payload: { isUnpaid: true } satisfies UnpaidBooking });
}

/** When the trip begins: the first flight, the morning of check-in, or an experience, by its own clock where that is known. */
export const startOf = (
  { flights, hotel, experience }: { flights: readonly Pick<Trip["flights"][number], "scheduledDeparture">[]; hotel: Pick<NonNullable<Trip["hotel"]>, "checkIn"> | null; experience?: Pick<BookedExperience, "startsAt" | "startsAtZoned"> }, timeZone: string,
): Date | null => {
  const starts = flights.map((flight) => Date.parse(flight.scheduledDeparture));
  const checkIn = hotel && withOffset(`${hotel.checkIn}T09:00:00`, timeZone);
  if (checkIn) starts.push(Date.parse(checkIn));
  const begins = experience && (experience.startsAtZoned ?? withOffset(experience.startsAt, timeZone));
  if (begins) starts.push(Date.parse(begins));
  return starts.length > 0 ? new Date(Math.min(...starts)) : null;
};

export interface StayNews { hasNumber: boolean; hasNotes: boolean }
/** The hotel has given its number, or has written to its guest. The email says that there are instructions, and never repeats them. */
export async function enqueueStayNews(db: Db, now: Date, checkout: Checkout, componentId: string, trip: Trip, payload: StayNews): Promise<void> {
  // A confirmation that is still to be sent will say it itself.
  if (await db.one(`select 1 from ${table} where component_booking_id = $1 and template = 'booking-confirmed-v1' and status = 'Pending'`, [componentId])) return;
  const start = startOf(trip, checkout.notificationTimeZoneId);
  const isSoon = start !== null && start.getTime() - now.getTime() < 24 * 60 * minute;
  await enqueue(db, now, { ...about(checkout, componentId), occasion: now.toISOString(), template: "stay-news-v1", payload, dueAt: notBefore(isSoon ? "Material" : "Minor", checkout.notificationTimeZoneId, now) });
}

export interface TicketNews { isNew: boolean }
/** An airline has given its reference, or another one. */
export async function enqueueTicketNews(db: Db, now: Date, checkout: Checkout, componentId: string, trip: Trip, version: number, payload: TicketNews): Promise<void> {
  // A confirmation that is still to be sent will say it itself.
  if (await db.one(`select 1 from ${table} where component_booking_id = $1 and template = 'booking-confirmed-v1' and status = 'Pending'`, [componentId])) return;
  const start = startOf(trip, checkout.notificationTimeZoneId);
  // Check-in often opens two days before.
  const isSoon = start !== null && start.getTime() - now.getTime() < reminderLeadMs;
  await enqueue(db, now, { ...about(checkout, componentId), occasion: `version ${version}`, template: "ticket-news-v1", payload, dueAt: notBefore(isSoon ? "Material" : "Minor", checkout.notificationTimeZoneId, now) });
}

/** The tickets of an experience are there. The email says so, and never holds them. */
export async function enqueueVoucherNews(db: Db, now: Date, checkout: Checkout, componentId: string, trip: Trip): Promise<void> {
  // A confirmation that is still to be sent will say it itself.
  if (await db.one(`select 1 from ${table} where component_booking_id = $1 and template = 'booking-confirmed-v1' and status = 'Pending'`, [componentId])) return;
  const start = startOf(trip, checkout.notificationTimeZoneId);
  const isSoon = start !== null && start.getTime() - now.getTime() < reminderLeadMs;
  await enqueue(db, now, { ...about(checkout, componentId), template: "voucher-news-v1", dueAt: notBefore(isSoon ? "Material" : "Minor", checkout.notificationTimeZoneId, now) });
}

/** An organiser has written. It may be about today, so the email goes out at any hour. It never repeats the message. */
export const enqueueOrganiserMessage = (db: Db, now: Date, checkout: Checkout, componentId: string, messageId: string): Promise<number> =>
  enqueue(db, now, { ...about(checkout, componentId), occasion: messageId, template: "organiser-message-v1" });

const itineraryEveryMs = 10 * minute;
/** As often as it has changed, or as the customer asks again after a while. */
export const enqueueItinerary = (db: Db, now: Date, checkout: Checkout, componentId: string, version: number): Promise<number> =>
  enqueue(db, now, { ...about(checkout, componentId), occasion: `version ${version} ${Math.floor(now.getTime() / itineraryEveryMs)}`, template: "itinerary-v1" });

/** Called with every check of a booking, so the reminder moves with the trip. A trip that starts sooner needs none. */
export async function scheduleReminder(db: Db, now: Date, checkout: Checkout, componentId: string, trip: Trip): Promise<void> {
  const timeZone = checkout.notificationTimeZoneId;
  const start = startOf(trip, timeZone);
  if (!start) return;
  const dueAt = notBefore("Informational", timeZone, new Date(start.getTime() - reminderLeadMs));
  const isMoved = await db.run(
    // One that is due and could not be sent keeps its own time for trying again, unless the trip has moved later.
    `update ${table} set not_before = $2, attempts = 0
      where component_booking_id = $1 and template = 'booking-reminder-v1' and status = 'Pending' and (attempts = 0 or $2::timestamptz > $3::timestamptz)`,
    [componentId, dueAt, now]);
  if (!isMoved && dueAt > now) await enqueue(db, now, { ...about(checkout, componentId), template: "booking-reminder-v1", dueAt });
}

/** `checkIn` is the day of arrival that the deadline belongs to. */
export interface Deadline { until: string; checkIn: string }
export const enqueueDeadlineReminder = (db: Db, now: Date, checkout: Checkout, componentId: string, payload: Deadline, dueAt: Date): Promise<number> =>
  enqueue(db, now, { ...about(checkout, componentId), template: "cancellation-deadline-v1", payload, dueAt: notBefore("Informational", checkout.notificationTimeZoneId, dueAt) });
export const cancelDeadlineReminder = (db: Db, componentId: string): Promise<number> =>
  db.run(`delete from ${table} where component_booking_id = $1 and template = 'cancellation-deadline-v1' and status = 'Pending'`, [componentId]);

/** Called with every save of a checkout: tells the customer how a booking they paid for, or confirmed, has moved on. */
export async function enqueueProgress(db: Db, checkout: Checkout, before: ReadonlyMap<string, ComponentStatus>): Promise<void> {
  const now = new Date(checkout.updatedAt);
  const payment = lastPayment(checkout);
  const paid = hasPaid(payment) || (payment?.status === "Failed" && !payment.isCollected);
  const wasPaying = paid || payment?.status === "Failed" || payment?.status === "OutcomeUnknown";
  for (const component of checkout.components) {
    const message = await progressOf(db, component, before.get(component.id) ?? component.status, wasPaying, now);
    if (message) await enqueue(db, now, { ...about(checkout, component.id), ...message });
    else if (unsettled.includes(component.status) && (paid || payment?.status === "OutcomeUnknown")) {
      await enqueue(db, now, {
        ...about(checkout, component.id), template: "booking-pending-v1", dueAt: new Date(now.getTime() + unsettledWaitMs),
      });
    } else if (component.status === "PaymentPending" && (checkout.status === "Expired" || checkout.status === "Failed")) {
      await enqueueNotPaid(db, now, checkout, component.id);
    }
  }
}

async function progressOf(
  db: Db, { id, status }: Component, before: ComponentStatus, wasPaying: boolean, now: Date,
): Promise<Pick<NewMessage, "template" | "payload" | "dueAt"> | null> {
  if (isBooked(status) && !isBooked(before)) return { template: "booking-confirmed-v1", dueAt: new Date(now.getTime() + referenceWaitMs) };
  if (isStopped(status) && status !== "Cancelled" && unsettled.includes(before) && wasPaying) return { template: "booking-failed-v1" };
  if (status !== "Cancelled" || !isBooked(before)) return null;
  // Any other cancellation is the supplier's, and is reported with the rest of its changes.
  const request = await readCancellation(db, id);
  return isCustomersOwn(request, now) ? { template: "booking-cancelled-v1", payload: request } : null;
}

/** The booking's reference has arrived, so its confirmation need not wait any longer. */
export const releaseConfirmation = (db: Db, componentId: string, now: Date): Promise<number> => db.run(
  `update ${table} set not_before = $2
    where component_booking_id = $1 and template = 'booking-confirmed-v1' and status = 'Pending' and attempts = 0 and not_before > $2`,
  [componentId, now]);

/** The booking as its supplier last described it. */
const latestTrip = async (db: Db, componentId: string): Promise<Trip | null> => {
  const found = await db.one<{ metadata: string }>(
    "select metadata_json as metadata from booking.booking_versions where component_booking_id = $1 order by version_number desc limit 1", [componentId]);
  return found ? (JSON.parse(found.metadata) as { trip?: Trip }).trip ?? null : null;
};

/** Messages that are only worth sending while the booking still stands as they say. */
const requiredStatus: Partial<Record<Template, ComponentStatus[]>> = {
  "refund-known-v1": ["Cancelled"],
  "booking-confirmed-v1": booked, "cancellation-requested-v1": booked, "cancellation-declined-v1": booked, "booking-reminder-v1": booked, "cancellation-deadline-v1": booked, "stay-news-v1": booked, "ticket-news-v1": booked, "voucher-news-v1": booked, "organiser-message-v1": booked, "itinerary-v1": booked, "extras-failed-v1": booked, "booking-pending-v1": unsettled,
};
async function isStillTrue(db: Db, now: Date, { template, component_booking_id: componentId, time_zone_id: timeZone, payload_json: payload, customer_id: customerId }: Item): Promise<boolean> {
  if (template === "points-terms-v1") {
    const { version } = JSON.parse(payload) as TermsChanged;
    // Newer ones have an email of their own.
    return (await currentTerms(db))?.version === version && ((await acceptedTermsOf(db, [customerId])).get(customerId) ?? version) < version
      && await db.one("select 1 from consumer.customers where id = $1 and status = 'Active'", [customerId]) !== undefined;
  }
  if (isUsage(template)) return isUsageNews(db, now, (JSON.parse(payload) as UsagePayload).unitId, template);
  if (template === "payout-paid-v1") {
    return await db.one("select 1 from rewards.payouts where id = $1 and status = 'Paid'", [(JSON.parse(payload) as PayoutPayload).payoutId]) !== undefined;
  }
  if (template === "payout-requested-v1") {
    return await db.one("select 1 from rewards.payouts where id = $1 and ended_at is null", [(JSON.parse(payload) as PayoutPayload).payoutId]) !== undefined;
  }
  if (template === "booking-failed-v1" && (JSON.parse(payload) as Partial<UnpaidBooking>).isUnpaid) {
    // It may have been paid since. What became of it then has an email of its own.
    return await db.one(
      `select 1 from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id
        where c.id = $1 and c.status = 'PaymentPending' and s.status in ('Expired', 'Failed')`, [componentId]) !== undefined;
  }
  const statuses = requiredStatus[template];
  if (!statuses) return true;
  const found = await db.one<{ status: ComponentStatus; payment: string | null }>(
    `select c.status, (select p.status from booking.payment_attempts p where p.checkout_session_id = c.checkout_session_id
                        order by p.created_at desc, p.id desc limit 1) as payment
       from booking.component_bookings c where c.id = $1`, [componentId]);
  if (!found || !statuses.includes(found.status)) return false;
  if (template === "cancellation-requested-v1" || template === "cancellation-declined-v1") {
    const request = await readCancellation(db, componentId!);
    if (!request?.acceptedAt) return template === "cancellation-declined-v1";
    return template === "cancellation-requested-v1" && refundAcceptedAt(request as AcceptedCancellation) === refundAcceptedAt(JSON.parse(payload) as AcceptedCancellation);
  }
  if (template === "refund-known-v1") {
    const { amount, currency } = JSON.parse(payload) as KnownRefund;
    return await db.one("select 1 from booking.refunds where component_booking_id = $1 and amount = $2 and currency = $3 and paid_at is null", [componentId, amount, currency]) !== undefined;
  }
  if (template === "booking-reminder-v1") {
    const trip = await latestTrip(db, componentId!);
    const start = trip && startOf(trip, timeZone);
    return start !== null && start > now;
  }
  if (template === "cancellation-deadline-v1") {
    const { until, checkIn } = JSON.parse(payload) as Deadline;
    // A cancellation under way needs no reminder, and a stay that was moved has another deadline.
    return Date.parse(until) > now.getTime() && !(await readCancellation(db, componentId!))?.acceptedAt && ((await latestTrip(db, componentId!))?.hotel?.checkIn ?? checkIn) === checkIn;
  }
  if (template === "extras-failed-v1") return (JSON.parse(payload) as FailedExtras).extras.length > 0;
  return template !== "booking-pending-v1" || ["Authorised", "Captured", "OutcomeUnknown"].includes(found.payment ?? "");
}

/** What is left to say when the email is sent. The airline may have added some of the extras after all. */
async function asItStands(db: Db, item: Item): Promise<Item> {
  if (item.template !== "extras-failed-v1") return item;
  const { extras, ...rest } = JSON.parse(item.payload_json) as QueuedExtras;
  const failed = await db.query<{ id: string; changedAt: Date }>(
    `select id, updated_at as "changedAt" from booking.extra_sales where id = any($1::uuid[]) and status = 'Failed'`, [extras.map(({ id }) => id)]);
  const isStill = (extra: QueuedExtra) => failed.some(({ id, changedAt }) => id === extra.id && changedAt.getTime() === Date.parse(extra.changedAt));
  return { ...item, payload_json: JSON.stringify({ ...rest, extras: extras.filter(isStill) } satisfies QueuedExtras) };
}

interface Item {
  id: string; customer_id: string; checkout_id: string | null; component_booking_id: string | null; booking_version_id: string | null;
  dedupe_key: string; template: Template; locale: string; time_zone_id: string; payload_json: string; attempts: number;
}

/** Sends what is due. Without an email sender everything stays queued, and no attempts are used up. */
export async function deliverCustomerMessages(
  { db, now, sendCustomerMessage: send }: Pick<Services, "db" | "now" | "sendCustomerMessage">, limit = 50,
): Promise<void> {
  if (!send) return;
  for (let count = 0; count < limit; count++) {
    const claimed = await claimNext<Item>(db, table, "not_before", now());
    if (!claimed) return;
    const item = await asItStands(db, claimed);
    if (!(await isStillTrue(db, now(), item))) {
      // Removed, not marked, so the same message can be asked for again if it becomes true later.
      await db.transaction(async (tx) => {
        const isRemoved = await tx.run(`delete from ${table} where id = $1 and status = 'Processing' and attempts = $2`, [item.id, item.attempts]) > 0;
        if (isRemoved && isUsage(item.template)) await releaseUsageNews(tx, (JSON.parse(item.payload_json) as UsagePayload).unitId, item.template);
      });
      continue;
    }
    const result = await attemptSend(() => send({
      dedupeKey: item.dedupe_key, customerId: item.customer_id, checkoutId: item.checkout_id, componentBookingId: item.component_booking_id,
      template: item.template, locale: item.locale, payload: JSON.parse(item.payload_json) as unknown,
    }));
    await db.transaction(async (tx) => {
      const reason = await settleMessage(tx, table, item, result, now());
      if (!reason) return;
      await openCase(tx, now(), {
        scope: "notification", key: [item.booking_version_id ?? item.id], componentId: item.component_booking_id, category: "Notification", reason,
      });
    });
  }
}
