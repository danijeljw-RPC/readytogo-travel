import type { Db } from "../lib/db.ts";
import type { Services } from "../lib/api.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { attemptSend, claimNext, type SendResult, settleMessage } from "../lib/queue.ts";
import { guestLinkFor, rotateGuestLink } from "./guest-links.ts";

export type SupportTemplate =
  | "SupportTicketAcknowledgementGuest" | "SupportTicketAcknowledgementCustomer" | "SupportTicketMessageAdded"
  | "SupportTicketClosed" | "SupportGuestLinkRotated";
export interface SupportMessage {
  /** The same for every attempt at one message, so the sender can drop repeats. */
  dedupeKey: string;
  recipientEmail: string;
  template: SupportTemplate;
  /** The customer's language. Guests have none. */
  locale?: string | undefined;
  payload: {
    contactName: string; ticketId: string; category: string; guestToken?: string;
    /** Guests read their ticket with an emailed link, customers by signing in. */
    isGuest?: boolean;
    isFromSupport?: boolean;
  };
}
export type SendSupportMessage = (message: SupportMessage) => Promise<SendResult>;

const table = "support.support_notification_outbox";

interface Recipient { id: string; contactName: string; contactEmail: string; category: string }
const payloadFor = (ticket: Recipient): SupportMessage["payload"] =>
  ({ contactName: ticket.contactName, ticketId: ticket.id, category: ticket.category });

/** Queues a message in the caller's transaction and returns its id. */
export async function enqueueMessage(db: Db, now: Date, ticket: Recipient, messageId: string, template: SupportTemplate): Promise<string> {
  const id = uuidv7(now);
  await db.run(
    `insert into ${table}
       (id, ticket_id, message_id, dedupe_key, channel, recipient_email, template, payload_json, status, attempts, not_before, created_at, updated_at)
     values ($1, $2, $3, $4, 'Email', $5, $6, $7, 'Pending', 0, $8, $8, $8)`,
    [id, ticket.id, messageId, sha256Hex(`${ticket.id}:${messageId}:Email:${template}`).toUpperCase(), ticket.contactEmail, template,
      JSON.stringify(payloadFor(ticket)), now]);
  return id;
}

interface Item {
  id: string; ticket_id: string; message_id: string; dedupe_key: string; recipient_email: string; template: SupportTemplate; payload_json: string; attempts: number;
}

/** Sends what is due. Without an email sender everything stays queued, and no attempts are used up. */
export async function deliverSupportMessages({ db, now, support }: Pick<Services, "db" | "now" | "support">, limit = 50): Promise<void> {
  const { send, linkKeys } = support;
  if (!send) return;
  for (let count = 0; count < limit; count++) {
    const item = await claimNext<Item>(db, table, "not_before", now());
    if (!item) return;
    const payload = JSON.parse(item.payload_json) as SupportMessage["payload"];
    const { locale, ...about } = (await db.one<{ locale: string | null; isGuest: boolean; isFromSupport: boolean }>(
      `select t.customer_subject is null as "isGuest", m.author_type = 'Support' as "isFromSupport", c.preferred_locale as locale
         from support.support_ticket_messages m join support.support_tickets t on t.id = m.ticket_id
         left join consumer.customers c on c.subject = t.customer_subject where m.id = $1`, [item.message_id]))!;
    Object.assign(payload, about);
    if (item.template === "SupportTicketAcknowledgementGuest") {
      const guestToken = await guestLinkFor(db, now(), linkKeys, item.ticket_id, item.id);
      if (!guestToken) {
        await cancelMessage(db, now(), item, "support_notification_superseded_by_guest_link_change");
        continue;
      }
      payload.guestToken = guestToken;
    }
    const result = await attemptSend(() => send({
      dedupeKey: item.dedupe_key, recipientEmail: item.recipient_email, template: item.template, payload, locale: locale ?? undefined,
    }));
    await settleMessage(db, table, item, result, now());
  }
}

/** Why the emails about a ticket did not arrive, by the message they were about. */
export const undeliveredEmails = async (db: Db, ticketId: string): Promise<Map<string, string>> => new Map((await db.query<{ messageId: string; reason: string }>(
  `select message_id as "messageId", coalesce(error_code, 'email_delivery_failed') as reason from ${table} where ticket_id = $1 and status in ('Failed', 'Bounced')`,
  [ticketId])).map(({ messageId, reason }) => [messageId, reason]));

/** Gives the guest a new link and says whether it was delivered. Staff never see the link itself. */
export async function replaceGuestLink(
  { db, now, support: { send } }: Pick<Services, "db" | "now" | "support">, ticket: Recipient, actor: string,
): Promise<boolean> {
  const guestToken = await rotateGuestLink(db, now(), ticket.id, actor);
  const result = send && await attemptSend(() => send({
    dedupeKey: `${ticket.id}:guest-link-rotated:${uuidv7(now())}`, recipientEmail: ticket.contactEmail,
    template: "SupportGuestLinkRotated", payload: { ...payloadFor(ticket), guestToken, isGuest: true },
  }));
  return result?.sent ?? false;
}

const cancelMessage = (db: Db, now: Date, item: Item, reason: string) => db.run(
  `update ${table} set status = 'Cancelled', error_code = $3, lease_owner = null, lease_expires_at = null, updated_at = $4
    where id = $1 and status = 'Processing' and attempts = $2`,
  [item.id, item.attempts, reason, now]);
