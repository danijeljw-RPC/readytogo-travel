import { createHmac } from "node:crypto";
import { openCase } from "../booking/cases.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { secretsMatch } from "../lib/ids.ts";
import { claimNext, maximumAttempts, retryAt } from "../lib/queue.ts";
import { SupplierError } from "../suppliers/http.ts";
import { askForMovements } from "./movements.ts";
import { findPaymentByProvider, paymentCase, type PaymentServices, settlePayment } from "./payments.ts";
import type { StripeEvent } from "./stripe.ts";

// What Stripe tells us. An event is only a reason to ask how the payment stands now, so it can come twice, late or out of order.

/** Every event that can change what we know of a payment. They are chosen in Stripe's dashboard too. */
export const eventTypes = [
  "payment_intent.succeeded", "payment_intent.processing", "payment_intent.payment_failed", "payment_intent.canceled",
  "refund.created", "refund.updated", "refund.failed",
  "charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed", "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated",
] as const;
const isOurs = (type: string) => (eventTypes as readonly string[]).includes(type);

const signatureLastsMs = 5 * 60_000;
/** Stripe signs "time.body", once with each secret while one is being changed. */
export function isSignedByStripe(header: string, body: Uint8Array, secrets: readonly string[], now: Date): boolean {
  const parts = header.split(",").map((part) => part.trim().split("=", 2) as [string, string | undefined]);
  const time = parts.find(([name]) => name === "t")?.[1] ?? "";
  if (!/^\d{1,12}$/.test(time) || Math.abs(now.getTime() - Number(time) * 1000) > signatureLastsMs) return false;
  const given = parts.flatMap(([name, value]) => (name === "v1" && value ? [value] : []));
  return secrets.some((secret) => {
    const signature = createHmac("sha256", secret).update(`${time}.`).update(body).digest("hex");
    return given.some((one) => secretsMatch(signature, one));
  });
}

/** Keeps an event before it is answered, once. What is not about a payment is left out. */
export async function keepEvent(db: Db, now: Date, { id, type, account, paymentIntent }: StripeEvent, source: "Webhook" | "Read"): Promise<void> {
  // One of another account that is connected to ours is none of our business.
  if (!isOurs(type) || account || !paymentIntent) return;
  await db.run(
    `insert into esim.payment_events (id, type, provider_id, source, status, attempts, next_attempt_at, received_at) values ($1, $2, $3, $4, 'Pending', 0, $5, $5) on conflict (id) do nothing`,
    [id, type, paymentIntent, source, now]);
}

interface Item { id: string; type: string; provider_id: string; attempts: number }
export async function processPaymentEvents(services: PaymentServices, limit = 100): Promise<void> {
  const { db, now } = services;
  for (let count = 0; count < limit; count++) {
    const item = await claimNext<Item>(db, "esim.payment_events", "next_attempt_at", now());
    if (!item) return;
    // Anything else that goes wrong leaves the claim to run out, and the event is looked at again.
    await processEvent(services, item).catch((error: unknown) => console.error(JSON.stringify({ message: "payment event failed", eventId: item.id, error: String(error) })));
  }
}

async function processEvent(services: PaymentServices, item: Item): Promise<void> {
  const { db, now } = services;
  const payment = await findPaymentByProvider(db, item.provider_id);
  // Saved before any customer could pay, so one that is not there is not about an eSIM.
  const settled = payment && await settlePayment(services, payment);
  const outcome = settled?.outcome ?? "unknown_payment";
  // A refund or a dispute can move money without changing how the payment stands.
  if (settled?.payment.status === "Succeeded") await askForMovements(db, settled.payment.id, now());
  const at = now();
  const mayRetry = outcome === "unanswered" && item.attempts < maximumAttempts;
  await db.transaction(async (tx) => {
    const isOurClaim = await tx.run(
      `update esim.payment_events set status = $3, error_code = $4, next_attempt_at = $5, completed_at = $6, lease_owner = null, lease_expires_at = null
        where id = $1 and status = 'Processing' and attempts = $2`,
      [item.id, item.attempts, mayRetry ? "Retrying" : outcome === "unanswered" ? "Failed" : "Completed", outcome === "saved" ? null : outcome, mayRetry ? retryAt(item.attempts, at) : null, mayRetry ? null : at]) > 0;
    // It may have failed before anybody saw it go through, and then the payment looks as if nothing had happened.
    if (isOurClaim && payment && item.type === "refund.failed") await openCase(tx, at, paymentCase(payment, "esim_payment_refund_failed"));
    if (isOurClaim && outcome === "unanswered" && !mayRetry) await openCase(tx, at, paymentCase(payment!, "esim_payment_not_checked"));
  });
}

const readEveryMs = 5 * 60_000;
/** Stripe may list an event a little after it happened. */
const overlapMs = 15 * 60_000;
/** How far back its list goes. */
export const eventsLastMs = 30 * 24 * 60 * 60_000;
const keepEndedMs = 90 * 24 * 60 * 60_000;

/** Reads Stripe's own list, for events that never reached us. */
export async function readPaymentEvents({ db, now, esimPayments: { stripe } }: Pick<Services, "db" | "now" | "esimPayments">): Promise<void> {
  const at = now();
  await db.run("delete from esim.payment_events where completed_at < $1", [new Date(at.getTime() - keepEndedMs)]);
  if (!stripe) return;
  const claim = await db.one<{ read_to: Date }>(
    `insert into esim.payment_event_reads as r (is_live, read_to, started_at) values ($1, $2, $2)
     on conflict (is_live) do update set started_at = $2 where r.started_at <= $3 returning read_to`, [stripe.isLive, at, new Date(at.getTime() - readEveryMs)]);
  if (!claim) return;
  const since = new Date(Math.max(claim.read_to.getTime() - overlapMs, at.getTime() - eventsLastMs));
  try {
    let after: string | undefined;
    do {
      const page = await stripe.events({ types: eventTypes, since, until: at, after });
      for (const event of page.events) if (event.isLive === stripe.isLive) await keepEvent(db, at, event, "Read");
      after = page.hasMore ? page.events.at(-1)?.id : undefined;
    } while (after);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    // The next read starts where the last whole one ended.
    return logSupplierFailure(error);
  }
  // Staff may have asked for an earlier start meanwhile.
  await db.run("update esim.payment_event_reads set read_to = $2 where is_live = $1 and read_to = $3", [stripe.isLive, at, claim.read_to]);
}

/** Has the events since a day looked at again, also those that were given up. */
export const readAgainSince = (db: Db, isLive: boolean, since: Date, replay: { id: string; reason: string; by: string }, at: Date): Promise<void> => db.transaction(async (tx) => {
  const isNew = await tx.run(
    "insert into esim.payment_replays (id, events_since, reason, created_by, created_at) values ($1, $2, $3, $4, $5) on conflict (id) do nothing", [replay.id, since, replay.reason, replay.by, at]) > 0;
  if (!isNew) return;
  await tx.run(
    `insert into esim.payment_event_reads as r (is_live, read_to, started_at) values ($1, $2, '-infinity')
     on conflict (is_live) do update set read_to = least(r.read_to, $2), started_at = '-infinity'`, [isLive, since]);
  await tx.run("update esim.payment_events set status = 'Pending', attempts = 0, next_attempt_at = $2, completed_at = null where status in ('Completed', 'Failed') and received_at >= $1", [since, at]);
});
