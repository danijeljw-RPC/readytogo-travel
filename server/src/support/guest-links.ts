import { createHmac, randomBytes } from "node:crypto";
import type { DataKeys } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";

// A guest reads their ticket with a link sent by email. Only a hash of the link's token is stored.
// Each ticket has at most one live link; changes lock the ticket so they happen one at a time.

const lifetimeMs = 30 * 24 * 60 * 60_000;
const hash = (token: string) => sha256Hex(token).toUpperCase();

export type AuditType =
  | "GuestLinkIssued" | "GuestLinkRotated" | "GuestLinkRevoked" | "GuestLinkAuthenticated" | "GuestLinkAuthenticationFailed"
  | "TicketLocked" | "AttachmentUploaded" | "AttachmentDownloaded" | "AttachmentDownloadDenied";

export const audit = (db: Db, now: Date, ticketId: string | null, type: AuditType, detail: string, actor: string | null = null) => db.run(
  `insert into support.support_audit_events (id, ticket_id, event_type, detail, created_at, actor_subject) values ($1, $2, $3, $4, $5, $6)`,
  [uuidv7(now), ticketId, type, detail, now, actor]);

const insertLink = (db: Db, now: Date, ticketId: string, token: string, replaces: string | null, outboxItemId: string | null) => db.run(
  `insert into support.support_guest_access_tokens
     (id, ticket_id, token_hash, issued_at, expires_at, rotated_from_token_id, issued_for_outbox_item_id)
   values ($1, $2, $3, $4, $5, $6, $7)`,
  [uuidv7(now), ticketId, hash(token), now, new Date(now.getTime() + lifetimeMs), replaces, outboxItemId]);

const lockTicket = (db: Db, ticketId: string) => db.one("select id from support.support_tickets where id = $1 for update", [ticketId]);
/** Expired links count too: a ticket may only have one link that was never revoked. */
const revokeCurrent = async (db: Db, now: Date, ticketId: string): Promise<string | null> => (await db.one<{ id: string }>(
  "update support.support_guest_access_tokens set revoked_at = $2 where ticket_id = $1 and revoked_at is null returning id", [ticketId, now]))?.id ?? null;

/**
 * Reserves the ticket's first link in the same transaction as the ticket, so staff can revoke or
 * replace it before the email carrying it has gone out.
 */
export async function reserveGuestLink(db: Db, now: Date, ticketId: string, outboxItemId: string): Promise<void> {
  await insertLink(db, now, ticketId, randomBytes(32).toString("base64url"), null, outboxItemId);
  await audit(db, now, ticketId, "GuestLinkIssued", "Guest link issued.");
}

/** Replaces the ticket's link and returns the new token, which exists nowhere else. */
export const rotateGuestLink = (db: Db, now: Date, ticketId: string, actor: string): Promise<string> => db.transaction(async (tx) => {
  await lockTicket(tx, ticketId);
  const token = randomBytes(32).toString("base64url");
  const previous = await revokeCurrent(tx, now, ticketId);
  await insertLink(tx, now, ticketId, token, previous, null);
  await audit(tx, now, ticketId, "GuestLinkRotated", "Guest link rotated.", actor);
  return token;
});

export const revokeGuestLink = (db: Db, now: Date, ticketId: string, actor: string): Promise<void> => db.transaction(async (tx) => {
  await lockTicket(tx, ticketId);
  if (await revokeCurrent(tx, now, ticketId)) await audit(tx, now, ticketId, "GuestLinkRevoked", "Guest link revoked.", actor);
});

/**
 * The token for one acknowledgement email. It is derived from a secret, so a repeated delivery
 * carries the same link and an email that did arrive keeps working. Returns null when staff have
 * since revoked or replaced the link, in which case the email must not go out. While the secret is being
 * changed, a link made with the previous one is sent again as it was.
 */
export const guestLinkFor = (
  db: Db, now: Date, keys: DataKeys, ticketId: string, outboxItemId: string,
): Promise<string | null> => db.transaction(async (tx) => {
  await lockTicket(tx, ticketId);
  const current = await tx.one<{ token_hash: string; issued_for_outbox_item_id: string | null }>(
    "select token_hash, issued_for_outbox_item_id from support.support_guest_access_tokens where ticket_id = $1 and revoked_at is null", [ticketId]);
  if (current?.issued_for_outbox_item_id !== outboxItemId) return null;
  const [token, earlier] = keys.map((key) => key && createHmac("sha256", key).update(`guest-link:${ticketId}:${outboxItemId}`).digest("base64url"));
  if (current.token_hash === hash(token!)) return token!;
  if (earlier && current.token_hash === hash(earlier)) return earlier;
  await insertLink(tx, now, ticketId, token!, await revokeCurrent(tx, now, ticketId), outboxItemId);
  await audit(tx, now, ticketId, "GuestLinkRotated", "Guest link rotated for notification delivery.");
  return token!;
});

/** Returns the ticket a link opens. Every attempt, good or bad, is audited once. */
export async function openGuestLink(db: Db, now: Date, token: string): Promise<string | null> {
  const link = token.trim() ? await db.one<{ ticket_id: string }>(
    `update support.support_guest_access_tokens set last_used_at = $2
      where token_hash = $1 and revoked_at is null and expires_at > $2 returning ticket_id`,
    [hash(token), now]) : undefined;
  if (link) await audit(db, now, link.ticket_id, "GuestLinkAuthenticated", "Guest link authenticated.");
  else await audit(db, now, null, "GuestLinkAuthenticationFailed", "Guest link authentication failed.");
  return link?.ticket_id ?? null;
}
