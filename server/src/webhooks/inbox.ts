import { openCase } from "../booking/cases.ts";
import type { Product } from "../booking/checkout.ts";
import { enqueueCheck } from "../booking/store.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { claimNext, retryAt } from "../lib/queue.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import type { Json } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

// Suppliers may send an event twice, late or out of order. Each is stored before it is answered,
// then only used as a hint to ask the supplier how the booking stands.

export type Provider = typeof LITEAPI | typeof DUFFEL;
export interface SupplierEvent {
  provider: Provider; isLive: boolean; eventId: string; eventName: string; rawBody: string; correlationId: string;
}

const inbox = "booking.webhook_inbox";

/** Stores an event once. A LiteAPI event that comes back with different content is set aside. */
export async function acceptEvent(db: Db, now: Date, event: SupplierEvent): Promise<"accepted" | "duplicate" | "conflict"> {
  const identity = [event.provider, event.isLive ? "Production" : "Sandbox", event.eventId];
  const hash = sha256Hex(event.rawBody).toUpperCase();
  const stored = await db.run(
    `insert into ${inbox}
       (id, provider, environment, event_id, event_name, raw_body, payload_hash, sandbox, correlation_id, status, attempts, next_attempt_at, received_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', 0, $10, $10)
     on conflict (provider, environment, event_id) do nothing`,
    [uuidv7(now), ...identity, event.eventName, event.rawBody, hash, !event.isLive, event.correlationId, now]);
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
  ]),
  [DUFFEL]: new Set([
    "order.created", "order.updated", "order.airline_initiated_change_detected", "air.order.changed", "order_cancellation.created",
    "order_cancellation.confirmed",
  ]),
};

interface Item {
  id: string; provider: Provider; environment: string; event_id: string; event_name: string; raw_body: string; correlation_id: string; attempts: number;
}

export async function processEvents({ db, now }: Pick<Services, "db" | "now">, limit = 100): Promise<void> {
  for (let count = 0; count < limit; count++) {
    const item = await claimNext<Item>(db, inbox, "next_attempt_at", now());
    if (!item) return;
    try {
      await db.transaction((tx) => process(tx, now(), item));
    } catch (error) {
      // Nothing was saved. The claim runs out and the event is processed again.
      console.error(JSON.stringify({ message: "webhook event failed", eventId: item.event_id, error: String(error) }));
    }
  }
}

/** An event can arrive before our own booking request has been answered and saved. */
const attemptsToFindBooking = 4;

async function process(db: Db, now: Date, item: Item): Promise<void> {
  const finish = (status: "Completed" | "Retrying" | "Quarantined", errorCode: string | null, componentId: string | null = null) => db.run(
    `update ${inbox}
        set status = $3, error_code = $4, component_booking_id = $5, next_attempt_at = $6, completed_at = $7, lease_owner = null, lease_expires_at = null
      where id = $1 and status = 'Processing' and attempts = $2`,
    [item.id, item.attempts, status, errorCode, componentId, status === "Retrying" ? retryAt(item.attempts, now) : null,
      status === "Retrying" ? null : now]);
  const report = (category: string, reason: string) => openCase(db, now, {
    scope: "webhook", key: [item.provider, item.environment, item.event_id], componentId: null, category, reason,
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
  const reference = item.provider === DUFFEL ? duffelReference(item.raw_body) : liteApiReference(item.raw_body);
  if (reference === undefined) {
    await report("WebhookPayload", "webhook_nested_payload_invalid");
    await finish("Quarantined", "webhook_nested_payload_invalid");
    return;
  }
  const component = reference ? await db.one<{ id: string; product: Product }>(
    "select id, product from booking.component_bookings where provider_booking_reference = $1 and starts_with(provider_binding, $2 || ':')",
    [reference, item.provider]) : undefined;
  if (component) {
    await enqueueCheck(db, component, "Webhook", item.correlation_id, now);
    await finish("Completed", null, component.id);
  } else if (reference && item.attempts < attemptsToFindBooking) {
    await finish("Retrying", "webhook_booking_not_found");
  } else {
    await report("WebhookCorrelation", reference ? "webhook_booking_not_found" : "webhook_booking_reference_missing");
    await finish("Completed", null);
  }
}

/** Finds the first matching text anywhere in the value, or null. */
function find(value: Json, matches: (name: string, text: string) => boolean): string | null {
  if (typeof value !== "object" || value === null) return null;
  for (const [name, child] of Object.entries(value)) {
    const found = typeof child === "string" ? (matches(name, child) ? child : null) : find(child, matches);
    if (found) return found;
  }
  return null;
}

const duffelReference = (body: string): string | null =>
  find((JSON.parse(body) as { data?: Json }).data, (name, text) => (name === "id" || name === "order_id") && text.startsWith("ord_"));

/** LiteAPI sends its request and response as JSON inside text. Undefined means they cannot be read. */
function liteApiReference(body: string): string | null | undefined {
  try {
    const { request, response } = JSON.parse(body) as { request: string; response: string };
    const parts = [JSON.parse(response), JSON.parse(request)] as Json[];
    const isReference = (name: string) => ["booking_id", "bookingId", "booking_reference", "bookingReference"].includes(name);
    return find(parts, isReference);
  } catch {
    return undefined;
  }
}
