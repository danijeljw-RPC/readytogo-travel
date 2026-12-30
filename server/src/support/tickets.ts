import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { attachmentsOf } from "./attachments.ts";
import { audit, reserveGuestLink } from "./guest-links.ts";
import { enqueueMessage } from "./notifications.ts";

export const categories = [
  "General", "TravelWithin24Hours", "PaymentBookingMismatch", "SupplierCancellationOrRelocation", "TravellerSafety", "AccountOrOther",
] as const;
export type Category = (typeof categories)[number];
export const isUrgent = (category: Category) => category !== "General" && category !== "AccountOrOther";

export type Author = "Customer" | "Guest" | "Support" | "System";
interface TicketRow {
  id: string; customerSubject: string | null; contactName: string; contactEmail: string; category: Category; bookingReference: string | null;
  rating: number | null; archivedAt: Date | null; lockedAt: Date | null;
  status: "New" | "WaitingOnSupport" | "WaitingOnCustomer" | "Closed"; createdAt: Date; updatedAt: Date; closedAt: Date | null;
}
const columns = `id, customer_subject as "customerSubject", contact_name as "contactName", contact_email as "contactEmail", category,
  booking_reference as "bookingReference", status, created_at as "createdAt", updated_at as "updatedAt", closed_at as "closedAt",
  rating, archived_at as "archivedAt", locked_at as "lockedAt"`;

/** Finds a ticket, or only one that belongs to the given customer. */
export const findTicket = (db: Db, id: string, customerSubject: string | null = null) => db.one<TicketRow>(
  `select ${columns} from support.support_tickets where id = $1 and ($2::text is null or customer_subject = $2)`, [id, customerSubject]);

export async function ticketResponse(db: Db, id: string) {
  const [ticket, messages, attachments] = await Promise.all([
    findTicket(db, id),
    db.query<{ id: string; sequenceNumber: number; authorType: Author; body: string; createdAt: Date }>(
      `select id, sequence_number as "sequenceNumber", author_type as "authorType", body, created_at as "createdAt"
         from support.support_ticket_messages where ticket_id = $1 order by sequence_number`, [id]),
    attachmentsOf(db, id),
  ]);
  const { customerSubject: _, ...visible } = ticket!;
  return { ...visible, isUrgent: isUrgent(visible.category), messages, attachments };
}

type ListedTicket = Pick<TicketRow, "id" | "category" | "status" | "updatedAt" | "rating" | "archivedAt" | "lockedAt"> & { latestMessage: string };
export const listTickets = async (db: Db, customerSubject: string | null = null) => (await db.query<ListedTicket>(
  `select t.id, t.category, t.status, t.updated_at as "updatedAt", t.rating, t.archived_at as "archivedAt", t.locked_at as "lockedAt",
          coalesce(left(regexp_replace(trim(m.body), '\\s+', ' ', 'g'), 160), '') as "latestMessage"
     from support.support_tickets t left join lateral (
       select body from support.support_ticket_messages where ticket_id = t.id and author_type <> 'System' order by sequence_number desc limit 1) m on true
    where $1::text is null or t.customer_subject = $1 order by t.updated_at desc, t.id desc`, [customerSubject]))
  .map((ticket) => ({ ...ticket, isUrgent: isUrgent(ticket.category) }));

/** Adds a message to a ticket that the caller's transaction has just created or locked. */
async function append(db: Db, now: Date, ticketId: string, author: Author, subject: string | null, body: string): Promise<string> {
  const id = uuidv7(now);
  await db.run(
    `insert into support.support_ticket_messages (id, ticket_id, sequence_number, author_type, author_subject, body, created_at)
     select $1, $2, coalesce(max(sequence_number), 0) + 1, $3, $4, $5, $6 from support.support_ticket_messages where ticket_id = $2`,
    [id, ticketId, author, subject, body, now]);
  return id;
}

export interface NewTicket {
  customerSubject: string | null; contactName: string; contactEmail: string; category: Category; bookingReference: string | null; message: string;
}
export const createTicket = (db: Db, now: Date, input: NewTicket): Promise<string> => db.transaction(async (tx) => {
  const id = uuidv7(now);
  await tx.run(
    `insert into support.support_tickets
       (id, customer_subject, contact_name, contact_email, category, booking_reference, status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 'WaitingOnSupport', $7, $7)`,
    [id, input.customerSubject, input.contactName, input.contactEmail, input.category, input.bookingReference, now]);
  const isGuest = input.customerSubject === null;
  const messageId = await append(tx, now, id, isGuest ? "Guest" : "Customer", input.customerSubject, input.message);
  const outboxItemId = await enqueueMessage(tx, now, { id, ...input }, messageId,
    isGuest ? "SupportTicketAcknowledgementGuest" : "SupportTicketAcknowledgementCustomer");
  if (isGuest) await reserveGuestLink(tx, now, id, outboxItemId);
  return id;
});

/** Runs a change with the ticket locked, so replies and closures happen one after another. */
const change = <T>(db: Db, ticketId: string, action: (tx: Db, ticket: TicketRow) => Promise<T>): Promise<T> => db.transaction(async (tx) => {
  const ticket = await tx.one<TicketRow>(`select ${columns} from support.support_tickets where id = $1 for update`, [ticketId]);
  if (!ticket) throw new Error(`Support ticket ${ticketId} was not found.`);
  return action(tx, ticket);
});
const setStatus = (db: Db, now: Date, ticketId: string, status: TicketRow["status"], closedAt: Date | null) => db.run(
  `update support.support_tickets
      set status = $2, closed_at = $3, rating = null, archived_at = null, updated_at = greatest($4, updated_at + interval '1 millisecond') where id = $1`,
  [ticketId, status, closedAt, now]);

/** Says why the reply was not added, or null. A customer's or guest's reply reopens a closed ticket until it is locked. */
export const reply = (
  db: Db, now: Date, ticketId: string, author: Exclude<Author, "System">, subject: string | null, body: string,
): Promise<"ticket_closed" | "ticket_locked" | null> => change(db, ticketId, async (tx, ticket) => {
  const isClosed = ticket.status === "Closed";
  if (isClosed && author === "Support") return "ticket_closed";
  if (ticket.lockedAt) return "ticket_locked";
  const messageId = await append(tx, now, ticketId, author, subject, body);
  if (isClosed) await append(tx, now, ticketId, "System", null, "Ticket reopened.");
  await setStatus(tx, now, ticketId, author === "Support" ? "WaitingOnCustomer" : "WaitingOnSupport", null);
  await enqueueMessage(tx, now, ticket, messageId, "SupportTicketMessageAdded");
  return null;
});

export const closeTicket = (
  db: Db, now: Date, ticketId: string, subject: string, by: "support" | "customer" = "support",
): Promise<void> => change(db, ticketId, async (tx, ticket) => {
  if (ticket.status === "Closed") return;
  const messageId = await append(tx, now, ticketId, "System", subject, `Ticket closed by ${by}.`);
  await setStatus(tx, now, ticketId, "Closed", now);
  // Customers know when they closed it themselves.
  if (by === "support") await enqueueMessage(tx, now, ticket, messageId, "SupportTicketClosed");
});

/** Returns false while the ticket is open. Staff need not wait for the job below. */
export const lockTicket = (db: Db, now: Date, ticketId: string, subject: string): Promise<boolean> => change(db, ticketId, async (tx, ticket) => {
  if (ticket.status !== "Closed") return false;
  if (ticket.lockedAt) return true;
  await tx.run("update support.support_tickets set locked_at = $2 where id = $1", [ticketId, now]);
  await audit(tx, now, ticketId, "TicketLocked", "Ticket locked by support.", subject);
  return true;
});

const hoursUntilLocked = 48;
/** Locks what has been closed for long enough. Runs every six hours. */
export const lockOldTickets = ({ db, now }: Pick<Services, "db" | "now">): Promise<void> => db.transaction(async (tx) => {
  const at = now();
  const locked = await tx.query<{ id: string }>(
    "update support.support_tickets set locked_at = $1 where status = 'Closed' and locked_at is null and closed_at < $2 returning id",
    [at, new Date(at.getTime() - hoursUntilLocked * 60 * 60_000)]);
  for (const { id } of locked) await audit(tx, at, id, "TicketLocked", `Ticket locked ${hoursUntilLocked} hours after it was closed.`);
});

/** Both return false while the ticket is open. Neither counts as an update to it. */
export const rateTicket = async (db: Db, ticketId: string, stars: number): Promise<boolean> =>
  (await db.run("update support.support_tickets set rating = $2 where id = $1 and status = 'Closed'", [ticketId, stars])) > 0;
export const archiveTicket = async (db: Db, ticketId: string, at: Date | null): Promise<boolean> =>
  (await db.run("update support.support_tickets set archived_at = $2 where id = $1 and status = 'Closed'", [ticketId, at])) > 0;
