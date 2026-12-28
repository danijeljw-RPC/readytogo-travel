import type { Db } from "../lib/db.ts";
import type { Services } from "../lib/api.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { guestLinkFor } from "./guest-links.ts";

export type SupportTemplate =
  | "SupportTicketAcknowledgementGuest" | "SupportTicketAcknowledgementCustomer" | "SupportTicketMessageAdded"
  | "SupportTicketClosed" | "SupportGuestLinkRotated";
export interface SupportMessage {
  /** The same for every attempt at one message, so the sender can drop repeats. */
  dedupeKey: string;
  recipientEmail: string;
  template: SupportTemplate;
  payload: { contactName: string; ticketId: string; category: string; guestToken?: string };
}
export type SendResult = { sent: true; reference: string } | { sent: false; retryable: boolean; errorCode: string };
export type SendSupportMessage = (message: SupportMessage) => Promise<SendResult>;

interface Recipient { id: string; contactName: string; contactEmail: string; category: string }
export const payloadFor = (ticket: Recipient): SupportMessage["payload"] =>
  ({ contactName: ticket.contactName, ticketId: ticket.id, category: ticket.category });

/** Queues a message in the caller's transaction and returns its id. */
export async function enqueueMessage(db: Db, now: Date, ticket: Recipient, messageId: string, template: SupportTemplate): Promise<string> {
  const id = uuidv7(now);
  await db.run(
    `insert into support.support_notification_outbox
       (id, ticket_id, message_id, dedupe_key, channel, recipient_email, template, payload_json, status, attempts, not_before, created_at, updated_at)
     values ($1, $2, $3, $4, 'Email', $5, $6, $7, 'Pending', 0, $8, $8, $8)`,
    [id, ticket.id, messageId, sha256Hex(`${ticket.id}:${messageId}:Email:${template}`).toUpperCase(), ticket.contactEmail, template,
      JSON.stringify(payloadFor(ticket)), now]);
  return id;
}

/** Sends one message and turns anything unexpected into a retry. */
export const attemptSend = (send: SendSupportMessage, message: SupportMessage): Promise<SendResult> =>
  send(message).catch(() => ({ sent: false, retryable: true, errorCode: "support_notification_delivery_failed" }));

const leaseMs = 2 * 60_000;
const maximumAttempts = 8;

interface Item {
  id: string; ticket_id: string; dedupe_key: string; recipient_email: string; template: SupportTemplate; payload_json: string; attempts: number;
}

/** Sends what is due. Without an email sender everything stays queued, and no attempts are used up. */
export async function deliverSupportMessages({ db, now, support }: Pick<Services, "db" | "now" | "support">, limit = 50): Promise<void> {
  if (!support.send) return;
  for (let count = 0; count < limit; count++) {
    const at = now();
    const item = await db.one<Item>(
      `update support.support_notification_outbox
          set status = 'Processing', lease_owner = 'worker', lease_expires_at = $2, attempts = attempts + 1, updated_at = $1
        where id = (select id from support.support_notification_outbox
                     where not_before <= $1 and (status = 'Pending' or (status = 'Processing' and lease_expires_at <= $1))
                     order by not_before, id limit 1 for update skip locked)
        returning id, ticket_id, dedupe_key, recipient_email, template, payload_json, attempts`,
      [at, new Date(at.getTime() + leaseMs)]);
    if (!item) return;
    await deliver(db, now, support.linkKey, support.send, item);
  }
}

async function deliver(db: Db, now: () => Date, linkKey: string, send: SendSupportMessage, item: Item): Promise<void> {
  const finish = (status: string, reference: string | null, errorCode: string | null, notBefore: Date | null = null) => db.run(
    `update support.support_notification_outbox
        set status = $2, delivery_reference = $3, error_code = $4, not_before = coalesce($5, not_before), lease_owner = null,
            lease_expires_at = null, updated_at = $6
      where id = $1 and status = 'Processing' and attempts = $7`,
    [item.id, status, reference, errorCode, notBefore, now(), item.attempts]);

  const payload = JSON.parse(item.payload_json) as SupportMessage["payload"];
  if (item.template === "SupportTicketAcknowledgementGuest") {
    const guestToken = await guestLinkFor(db, now(), linkKey, item.ticket_id, item.id);
    if (!guestToken) {
      await finish("Cancelled", null, "support_notification_superseded_by_guest_link_change");
      return;
    }
    payload.guestToken = guestToken;
  }
  const result = await attemptSend(send, {
    dedupeKey: item.dedupe_key, recipientEmail: item.recipient_email, template: item.template, payload,
  });
  if (result.sent) await finish("Sent", result.reference, null);
  else if (!result.retryable || item.attempts >= maximumAttempts) await finish("Failed", null, result.errorCode);
  else await finish("Pending", null, result.errorCode, new Date(now().getTime() + Math.min(60, 2 ** Math.min(item.attempts, 5)) * 60_000));
}
