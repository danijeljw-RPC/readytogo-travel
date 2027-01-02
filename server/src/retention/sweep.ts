import type { FileStore, Services } from "../lib/api.ts";
import { forgetArrivalNotes } from "../booking/hotel-events.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { eraseRecipient, lockOwner } from "../rewards/payouts.ts";
import { deleteAttachment } from "../support/attachments.ts";
import { policies, policyVersion, type RecordClass, subjectColumns, type SweptClass } from "./policies.ts";

interface Sweep {
  recordClass: SweptClass;
  /** Names the work in operational cases. */
  scope: string;
  failure: string;
  /** Selects id, subject (what a hold would name, or null) and trigger_at (when the period started). */
  candidates: string;
  /** Classes whose holds also protect these records, because the action removes them too. */
  alsoHeldBy?: RecordClass[];
  /** True for a hold h on something that goes with the record c, whatever its class. */
  alsoHeldWith?: string;
  /** Makes others who change the record wait. It comes before the last look at holds, which then sees one saved during the wait. */
  lock?: (db: Db, id: string) => Promise<unknown>;
  /** Returns how many records changed. */
  act: (db: Db, id: string, now: Date, files: FileStore) => Promise<number>;
}

const deleteTicket = async (db: Db, id: string): Promise<number> => {
  const ofTicket = "where ticket_id = $1";
  for (const statement of [
    `delete from support.support_ticket_attachment_usage ${ofTicket}`,
    `delete from support.support_message_attachment_usage where message_id in (select id from support.support_ticket_messages ${ofTicket})`,
    `update support.support_guest_access_tokens set rotated_from_token_id = null ${ofTicket}`,
    `delete from support.support_guest_access_tokens ${ofTicket}`,
    `delete from support.support_notification_outbox ${ofTicket}`,
    `delete from support.support_audit_events ${ofTicket}`,
    `delete from support.support_ticket_messages ${ofTicket}`,
  ]) await db.run(statement, [id]);
  return db.run("delete from support.support_tickets where id = $1", [id]);
};
const closedTickets = (condition: string) =>
  `select id, id as subject, closed_at as trigger_at from support.support_tickets where closed_at is not null and ${condition}`;

const holdsNoPoints = "not exists (select 1 from rewards.redemptions d where d.checkout_session_id = s.id and d.status <> 'Returned')";

const sweeps: Sweep[] = [
  {
    // Before the tickets, which cannot go while they have files. Holding a ticket holds what came with it.
    recordClass: "SupportAttachment", scope: "support-attachment", failure: "delete_failed",
    candidates: `select a.id, t.id as subject, t.closed_at as trigger_at from support.support_attachments a
                   join support.support_tickets t on t.id = a.ticket_id where t.closed_at is not null`,
    alsoHeldBy: ["GeneralSupportTicket", "BookingRelatedSupportTicket"], act: (db, id, _, files) => deleteAttachment(db, files, id),
  },
  {
    recordClass: "GeneralSupportTicket", scope: "support-ticket", failure: "delete_failed", act: deleteTicket,
    candidates: closedTickets("coalesce(trim(booking_reference), '') = ''"), alsoHeldBy: ["SupportAttachment", "SecurityAuditRecord"],
  },
  {
    recordClass: "BookingRelatedSupportTicket", scope: "support-ticket", failure: "delete_failed", act: deleteTicket,
    candidates: closedTickets("trim(booking_reference) <> ''"), alsoHeldBy: ["SupportAttachment", "SecurityAuditRecord"],
  },
  {
    recordClass: "SecurityAuditRecord", scope: "security-audit-record", failure: "delete_failed",
    candidates: "select id, ticket_id as subject, created_at as trigger_at from support.support_audit_events",
    act: (db, id) => db.run("delete from support.support_audit_events where id = $1", [id]),
  },
  {
    recordClass: "WebhookPayloadBody", scope: "webhook-payload-body", failure: "redact_failed",
    candidates: `select id, component_booking_id as subject, completed_at as trigger_at from booking.webhook_inbox
                  where status = 'Completed' and completed_at is not null and raw_body <> ''`,
    act: (db, id) => db.run("update booking.webhook_inbox set raw_body = '' where id = $1 and raw_body <> ''", [id]),
  },
  {
    recordClass: "OrganiserMessages", scope: "organiser-messages", failure: "delete_failed",
    candidates: "select id, component_booking_id as subject, trip_ends_on::timestamptz as trigger_at from booking.organiser_messages",
    // They came in an event, which keeps no copy of them.
    alsoHeldBy: ["WebhookPayloadBody"],
    act: (db, id) => db.run("delete from booking.organiser_messages where id = $1", [id]),
  },
  {
    recordClass: "ArrivalNotes", scope: "arrival-notes", failure: "delete_failed",
    candidates: "select component_booking_id as id, component_booking_id as subject, stay_ends_on::timestamptz as trigger_at from booking.arrival_notes",
    act: (db, id) => forgetArrivalNotes(db, id),
  },
  {
    recordClass: "AddOnCodes", scope: "add-on-codes", failure: "delete_failed",
    candidates: "select component_booking_id as id, component_booking_id as subject, max(ends_on)::timestamptz as trigger_at from booking.add_on_codes group by component_booking_id",
    act: (db, id) => db.run("delete from booking.add_on_codes where component_booking_id = $1", [id]),
  },
  {
    recordClass: "StayRequests", scope: "stay-requests", failure: "delete_failed",
    candidates: "select id, component_booking_id as subject, least(stay_ends_on::timestamptz, withdrawn_at) as trigger_at from booking.stay_requests",
    act: (db, id) => db.run("delete from booking.stay_requests where id = $1", [id]),
  },
  {
    recordClass: "GuestNames", scope: "guest-names", failure: "delete_failed",
    candidates: "select id, component_booking_id as subject, stay_ends_on::timestamptz as trigger_at from booking.guest_name_changes",
    act: (db, id) => db.run("delete from booking.guest_name_changes where id = $1", [id]),
  },
  {
    recordClass: "FlightRequests", scope: "flight-requests", failure: "delete_failed",
    candidates: "select id, component_booking_id as subject, least(trip_ends_on::timestamptz, withdrawn_at) as trigger_at from booking.flight_requests",
    act: (db, id) => db.run("delete from booking.flight_requests where id = $1", [id]),
  },
  {
    recordClass: "MembershipNumbers", scope: "membership-numbers", failure: "delete_failed",
    candidates: "select id, component_booking_id as subject, least(trip_ends_on::timestamptz, withdrawn_at) as trigger_at from booking.membership_choices",
    act: (db, id) => db.run("delete from booking.membership_choices where id = $1", [id]),
  },
  {
    recordClass: "FlightRequests", scope: "flight-request-withdrawals", failure: "delete_failed",
    candidates: "select request_id as id, component_booking_id as subject, trip_ends_on::timestamptz as trigger_at from booking.flight_request_withdrawals",
    act: (db, id) => db.run("delete from booking.flight_request_withdrawals where request_id = $1", [id]),
  },
  {
    recordClass: "NotificationRenderedContent", scope: "notification-rendered-content", failure: "redact_failed",
    candidates: `select id, component_booking_id as subject, updated_at as trigger_at from booking.notification_outbox
                  where status in ('Sent', 'Failed', 'Bounced') and payload_json <> ''`,
    act: (db, id) => db.run("update booking.notification_outbox set payload_json = '' where id = $1 and payload_json <> ''", [id]),
  },
  {
    // Once payment has begun there is something to explain later, so those checkouts are kept.
    recordClass: "AbandonedCheckoutState", scope: "abandoned-checkout-state", failure: "delete_failed",
    // Points still held for one go back first.
    candidates: `select id, customer_id as subject, updated_at as trigger_at from booking.checkout_sessions s
                  where status in ('AwaitingAcceptance', 'ReadyForPayment') and ${holdsNoPoints}`,
    alsoHeldWith: "h.component_booking_id in (select b.id from booking.component_bookings b where b.checkout_session_id = c.id)",
    act: (db, id) => db.run(`delete from booking.checkout_sessions s where id = $1 and status in ('AwaitingAcceptance', 'ReadyForPayment') and ${holdsNoPoints}`, [id]),
  },
  {
    recordClass: "AbandonedCheckoutState", scope: "abandoned-esim-quote", failure: "delete_failed",
    candidates: "select id, customer_id as subject, created_at as trigger_at from esim.quotes q where not exists (select 1 from esim.orders o where o.quote_id = q.id)",
    act: (db, id) => db.run("delete from esim.quotes q where id = $1 and not exists (select 1 from esim.orders o where o.quote_id = q.id)", [id]),
  },
  {
    recordClass: "PayoutRecipient", scope: "payout-recipient", failure: "minimise_failed",
    candidates: "select id, customer_id as subject, ended_at as trigger_at from rewards.payouts where recipient is not null",
    lock: lockOwner,
    act: (db, id, now) => eraseRecipient(db, now, id),
  },
  {
    // Customers with bookings or tickets still on file keep the link that explains them.
    recordClass: "CustomerAccountClosure", scope: "customer-account-closure", failure: "minimise_failed",
    candidates: `select id, id as subject, closed_at as trigger_at from consumer.customers u
                  where status = 'Closed' and closed_at is not null and (preferred_locale <> 'en-AU' or display_currency <> 'AUD')
                    and not exists (select 1 from booking.checkout_sessions s join booking.component_bookings b on b.checkout_session_id = s.id
                                     where s.customer_id = u.id and b.status <> 'OfferSelected')
                    and not exists (select 1 from esim.orders o where o.customer_id = u.id)
                    and not exists (select 1 from support.support_tickets t where t.customer_subject = u.subject)`,
    act: (db, id, now) => db.run(
      "update consumer.customers set preferred_locale = 'en-AU', display_currency = 'AUD', updated_at = $2 where id = $1", [id, now]),
  },
];

const batchSize = 100;
const maximumBatches = 10;

/** Deletes or minimises what has passed its retention period and is not under a legal hold. */
export async function sweepRetention({ db, now, files }: Pick<Services, "db" | "now" | "files">): Promise<void> {
  for (const sweep of sweeps) await run(db, files, now(), sweep);
}

async function run(db: Db, files: FileStore, now: Date, sweep: Sweep): Promise<void> {
  const { period, action, subject } = policies[sweep.recordClass];
  const classes = [sweep.recordClass, ...(sweep.alsoHeldBy ?? [])];
  const expired = `(select * from (${sweep.candidates}) x where trigger_at + interval '${period}' <= $1) c`;
  const isHeld = `(h.record_class = any($2) and h.${subjectColumns[subject]} = c.subject${sweep.alsoHeldWith ? ` or ${sweep.alsoHeldWith}` : ""})`;
  const free = `from ${expired} where not exists (
    select 1 from retention.legal_hold_scopes h join retention.legal_holds l on l.id = h.legal_hold_id and l.released_at_utc is null where ${isHeld})`;

  // Each time a hold saves a record, the hold's own history says so.
  await db.run(
    `insert into retention.legal_hold_audit_events (id, legal_hold_id, event_type, detail, created_at_utc)
     select uuidv7(), found.hold_id, 'GuardCheckHeld', found.detail, $1 from (
       select distinct l.id as hold_id, 'Guard check found a held ' || h.record_class || ' record (' || coalesce(h.customer_id, h.component_booking_id, h.support_ticket_id) || ').' as detail
         from ${expired} join retention.legal_hold_scopes h on ${isHeld}
         join retention.legal_holds l on l.id = h.legal_hold_id and l.released_at_utc is null) found`,
    [now, classes]);

  let done = 0;
  let failed = 0;
  for (let batch = 0; batch < maximumBatches && failed === 0; batch++) {
    const items = await db.query<{ id: string }>(`select c.id ${free} order by c.trigger_at, c.id limit ${batchSize}`, [now, classes]);
    for (const { id } of items) {
      try {
        done += await db.transaction(async (tx) => {
          await sweep.lock?.(tx, id);
          // Checked again right before acting: the record may be in use again, or a hold just placed.
          const stillFree = await tx.one(`select c.id ${free} and c.id = $3`, [now, classes, id]);
          return stillFree ? sweep.act(tx, id, now, files) : 0;
        });
      } catch (error) {
        failed++;
        console.error(JSON.stringify({ message: "retention sweep item failed", recordClass: sweep.recordClass, error: String(error) }));
      }
    }
    if (items.length < batchSize) break;
  }
  if (done + failed === 0) return;
  if (failed > 0) {
    const key = `retention:${sweep.scope}:${sha256Hex(`${sweep.recordClass}\u001f${sweep.failure}`).toUpperCase()}`;
    await db.run(
      `insert into retention.retention_operational_cases (id, record_class, scope, dedupe_key, reason, created_at_utc)
       values ($1, $2, $3, $4, $5, $6) on conflict (dedupe_key) do nothing`,
      [uuidv7(now), sweep.recordClass, sweep.scope, key, sweep.failure, now]);
  }
  await db.run(
    `insert into retention.retention_deletion_receipts
       (id, record_class, policy_version, action, success_count, failure_count, completed_at_utc, failure_summary)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [uuidv7(now), sweep.recordClass, policyVersion, action, done, failed, now, failed ? `${sweep.failure} occurred` : null]);
}
