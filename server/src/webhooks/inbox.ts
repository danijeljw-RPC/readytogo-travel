import { openCase } from "../booking/cases.ts";
import type { ComponentStatus, Product } from "../booking/checkout.ts";
import { isBooked } from "../booking/customer-messages.ts";
import { askStaff, isPaidElsewhere } from "../booking/hotel-events.ts";
import { findReplacement, followReplacement, type Replacement } from "../booking/replaced.ts";
import { keepMessage, organiserEvent, sealMessage } from "../booking/organiser-messages.ts";
import { enqueueCheck, loadCheckout } from "../booking/store.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import type { DataKeys } from "../lib/api.ts";
import { claimNext, retryAt } from "../lib/queue.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { SupplierError } from "../suppliers/http.ts";
import { type Json, text } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

// Suppliers may send an event twice, late or out of order. Each is stored before it is answered,
// then only used as a hint to ask the supplier how the booking stands.

export type Provider = typeof LITEAPI | typeof DUFFEL;
export interface SupplierEvent {
  provider: Provider; isLive: boolean; eventId: string; eventName: string; rawBody: string; correlationId: string;
}

const inbox = "booking.webhook_inbox";
const arrivalEvent = "booking.checkinInstruction";

/** What a hotel writes to its guest may hold door codes, so it is never kept as it came. The check that follows fetches it. An organiser's message comes only once. */
const withoutSecrets = ({ eventName, rawBody }: SupplierEvent, keys: DataKeys, now: Date): string => eventName === arrivalEvent ? JSON.stringify({ ...JSON.parse(rawBody) as object, response: "null" })
  : eventName === organiserEvent ? sealMessage(keys, rawBody, now) : rawBody;

/** Stores an event once. A LiteAPI event that comes back with different content is set aside. */
export async function acceptEvent(db: Db, now: Date, keys: DataKeys, event: SupplierEvent): Promise<"accepted" | "duplicate" | "conflict"> {
  const identity = [event.provider, event.isLive ? "Production" : "Sandbox", event.eventId];
  const hash = sha256Hex(event.rawBody).toUpperCase();
  const stored = await db.run(
    `insert into ${inbox}
       (id, provider, environment, event_id, event_name, raw_body, payload_hash, sandbox, correlation_id, status, attempts, next_attempt_at, received_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', 0, $10, $10)
     on conflict (provider, environment, event_id) do nothing`,
    [uuidv7(now), ...identity, event.eventName, withoutSecrets(event, keys, now), hash, !event.isLive, event.correlationId, now]);
  if (stored) return "accepted";
  if (event.provider === DUFFEL) return "duplicate";
  const conflicts = await db.run(
    `update ${inbox}
        set status = 'Quarantined', error_code = 'event_identity_payload_conflict', next_attempt_at = null, lease_owner = null,
            lease_expires_at = null, completed_at = $5
      where provider = $1 and environment = $2 and event_id = $3 and payload_hash <> $4`,
    [...identity, hash, now]);
  return conflicts ? "conflict" : "duplicate";
}

/** Events that mean a booking may have changed. */
const bookingEvents: Record<Provider, ReadonlySet<string>> = {
  [LITEAPI]: new Set([
    "booking.book", "booking.cancel", "booking.book.hotelConfirmationNumber", "booking.checkinInstruction", "booking.book_error",
    "booking.cancel_error", "booking.rebook.rfn", "booking.rebook.nrfn", "booking.amendment", "booking.amendment.relocation", "booking.refund",
    "booking.compensation", "flight.attachServices", "flight.book.created", "flight.book.pending.confirmation", "flight.book.confirmed",
    "flight.book.cancelled", "flight.book.failed", "flight.book.expired",
    "flight.book.schedule_changed", "flight.book.provider_notification", "flight.book.compensation", "flight.book.services_sold", "flight.book.services_failed",
    "experience.book.pending.confirmation", "experience.book.confirmed", "experience.book.voucher.available", "experience.book.updated.datetime",
    "experience.book.updated.price", "experience.book.cancelled", "experience.book.failed", organiserEvent,
  ]),
  [DUFFEL]: new Set([
    "order.created", "order.updated", "order.airline_initiated_change_detected", "air.order.changed", "order_cancellation.created",
    "order_cancellation.confirmed",
  ]),
};

interface Item {
  id: string; provider: Provider; environment: string; event_id: string; event_name: string; raw_body: string; correlation_id: string; attempts: number;
}

/** Events after which a stay may have another booking, made in place of ours. */
const replacing = new Set(["booking.rebook.rfn", "booking.rebook.nrfn", "booking.amendment.relocation"]);

/** What the supplier says took the place of our booking. "unanswered" when it cannot be asked now. */
async function replacementIn(services: EventServices, { provider, event_name: name, raw_body: body }: Item): Promise<Replacement | "unanswered" | null> {
  if (provider !== LITEAPI || !replacing.has(name)) return null;
  try {
    return await findReplacement(services, provider, liteApiReferences(body) ?? []);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return error.kind === "NotFound" ? null : "unanswered";
  }
}

type EventServices = Pick<Services, "db" | "now" | "suppliers">;
export async function processEvents(services: EventServices, limit = 100): Promise<void> {
  const { db, now } = services;
  for (let count = 0; count < limit; count++) {
    const item = await claimNext<Item>(db, inbox, "next_attempt_at", now());
    if (!item) return;
    try {
      const replacement = await replacementIn(services, item);
      await db.transaction((tx) => process(tx, now(), item, replacement));
    } catch (error) {
      // Nothing was saved. The claim runs out and the event is processed again.
      console.error(JSON.stringify({ message: "webhook event failed", eventId: item.event_id, error: String(error) }));
    }
  }
}

/** An event can arrive before our own booking request has been answered and saved. */
const attemptsToFindBooking = 4;

async function process(db: Db, now: Date, item: Item, replacement: Replacement | "unanswered" | null): Promise<void> {
  const finish = (status: "Completed" | "Retrying" | "Quarantined", errorCode: string | null, componentId: string | null = null) => db.run(
    `update ${inbox}
        set status = $3, error_code = $4, component_booking_id = $5, next_attempt_at = $6, completed_at = $7, lease_owner = null, lease_expires_at = null
      where id = $1 and status = 'Processing' and attempts = $2`,
    [item.id, item.attempts, status, errorCode, componentId, status === "Retrying" ? retryAt(item.attempts, now) : null,
      status === "Retrying" ? null : now]);
  const report = (category: string, reason: string, componentId: string | null = null) => openCase(db, now, {
    scope: "webhook", key: [item.provider, item.environment, item.event_id], componentId, category, reason,
  });

  if (item.event_name === "ping.triggered") {
    await finish("Completed", null);
    return;
  }
  if (!bookingEvents[item.provider].has(item.event_name)) {
    await report("UnsupportedWebhook", "unsupported_webhook_event");
    await finish("Completed", null);
    return;
  }
  const references = item.provider === DUFFEL ? duffelReferences(item.raw_body) : liteApiReferences(item.raw_body);
  if (references === undefined) {
    await report("WebhookPayload", "webhook_nested_payload_invalid");
    await finish("Quarantined", "webhook_nested_payload_invalid");
    return;
  }
  const mayAskAgain = item.attempts < attemptsToFindBooking;
  if (replacement === "unanswered" && mayAskAgain) {
    await finish("Retrying", "webhook_supplier_unanswered");
    return;
  }
  const replaced = replacement === "unanswered" ? null : replacement;
  const isFollowed = replaced !== null && await followReplacement(db, now, replaced);
  const component = await db.one<{ id: string; product: Product; status: ComponentStatus; isCancelling: boolean; checkoutId: string }>(
    `select id, checkout_session_id as "checkoutId", product, status, cancellation_request is not null as "isCancelling" from booking.component_bookings
      where id = $3 or (provider_booking_reference = any($1) and starts_with(provider_binding, $2 || ':')) order by id = $3 desc nulls last limit 1`,
    [references, item.provider, replaced?.componentId ?? null]);
  if (component) {
    if (replaced && !isFollowed) await report("WebhookCorrelation", "replaced_booking_not_followed", component.id);
    const question = isFollowed ? null : questionIn(item, component);
    if (question) await askStaff(db, now, component.id, question);
    // Where or when to meet may have changed with it.
    if (item.event_name === organiserEvent) {
      if (!await keepMessage(db, now, (await loadCheckout(db, component.checkoutId))!, component.id, item.raw_body)) await report("WebhookPayload", "organiser_message_unreadable", component.id);
      // It is kept with the booking now, and is deleted there. A second copy would stay longer.
      else await db.run(`update ${inbox} set raw_body = '' where id = $1`, [item.id]);
    }
    await enqueueCheck(db, component, "Webhook", item.correlation_id, now);
    await finish("Completed", null, component.id);
  } else if (references.length > 0 && mayAskAgain) {
    await finish("Retrying", "webhook_booking_not_found");
  } else {
    await report("WebhookCorrelation", references.length > 0 ? "webhook_booking_not_found" : "webhook_booking_reference_missing");
    await finish("Completed", null);
  }
}

/** What staff have to look into, as the booking itself need not say it later. */
const questionIn = ({ event_name: eventName, raw_body: body }: Item, { status, isCancelling }: { status: ComponentStatus; isCancelling: boolean }): Parameters<typeof askStaff>[3] | null => {
  if (eventName === "booking.amendment.relocation") return "hotel_relocation_reported";
  if (eventName.startsWith("booking.rebook.")) return "hotel_rebooking_reported";
  if (eventName === "booking.compensation") return "hotel_compensation_reported";
  if (eventName === "flight.book.compensation") return "flight_compensation_reported";
  // The customer has paid what they accepted.
  if (eventName === "experience.book.updated.price" && isBooked(status) && !isCancelling) return "experience_price_changed";
  // Nuitée says here only that it happened. The booking may look the same.
  if (eventName === "flight.book.provider_notification" && isBooked(status) && !isCancelling && noticeIn(body) === "flight_cancellation") return "flight_cancellation_reported";
  if (eventName === "flight.book.cancelled" && isPaidElsewhere(destinationIn(body))) return "refund_paid_elsewhere";
  return eventName === "booking.refund" && isBooked(status) && !isCancelling ? "supplier_refund_reported" : null;
};

/** What kind of notice of an airline Nuitée passes on. The body was readable before. */
const noticeIn = (body: string): string | null => {
  const { response } = JSON.parse(body) as { response: string };
  return text(JSON.parse(response) as Json, "providerNotification", "notificationType");
};

/** Where Nuitée says the money of a cancelled flight goes. */
const destinationIn = (body: string): string | null => {
  const { response } = JSON.parse(body) as { response: string };
  const result = JSON.parse(response) as Json;
  return text(result, "destination") ?? text(result, "data", "destination");
};

/** Every matching text anywhere in the value, in its order. */
const find = (value: Json, matches: (name: string, text: string) => boolean): string[] => (typeof value !== "object" || value === null ? []
  : Object.entries(value).flatMap(([name, child]) => (typeof child === "string" ? (child && matches(name, child) ? [child] : []) : find(child, matches))));

const duffelReferences = (body: string): string[] =>
  find((JSON.parse(body) as { data?: Json }).data, (name, text) => (name === "id" || name === "order_id") && text.startsWith("ord_"));

/** LiteAPI sends its request and response as JSON inside text. Undefined means they cannot be read. */
function liteApiReferences(body: string): string[] | undefined {
  try {
    const { event_name: eventName, request, response } = JSON.parse(body) as { event_name: string; request: string; response: string };
    const parts = [JSON.parse(response), JSON.parse(request)] as Json[];
    const isReference = (name: string) => ["booking_id", "bookingId", "booking_reference", "bookingReference"].includes(name);
    // This event names its booking and nothing else there.
    const named = eventName === arrivalEvent && typeof parts[1] === "string" && parts[1] ? [parts[1]] : [];
    return [...new Set([...named, ...find(parts, isReference)])].slice(0, 5);
  } catch {
    return undefined;
  }
}
