import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import type { DataKeys } from "../lib/api.ts";
import { seal, unseal } from "../lib/protect.ts";
import { endOfTrip } from "../rewards/earn.ts";
import { paragraphs } from "../search/hotel-content.ts";
import { instant, items, type Json, text } from "../suppliers/json.ts";
import { openCase } from "./cases.ts";
import type { Checkout } from "./checkout.ts";
import { enqueueOrganiserMessage } from "./customer-messages.ts";

// What organisers of tours and activities write to their guests. Nuitée only passes it on, and takes no answers.

export const organiserEvent = "experience.supplier.message";
const purpose = "organiser-message";
interface Written { sender: string | null; subject: string | null; text: string[] }

/** What is kept of the event: whose it is, and its text encrypted. Guests, addresses and files are left out. */
export function sealMessage(keys: DataKeys, rawBody: string, now: Date): string {
  const envelope = JSON.parse(rawBody) as { response: string };
  const kept = (response: unknown) => JSON.stringify({ ...envelope, request: "null", response: JSON.stringify(response) });
  let body: Json;
  try {
    body = JSON.parse(envelope.response) as Json;
  } catch {
    return kept(null);
  }
  const [messageId, bookingId] = [text(body, "messageId"), text(body, "bookingId")];
  if (!messageId || messageId.length > 255) return kept({ bookingId });
  const said = (name: string) => text(body, "supplierMessage", name);
  const message: Written = { sender: said("senderName")?.slice(0, 200) ?? null, subject: said("subject")?.slice(0, 500) ?? null, text: paragraphs(said("messageText")) };
  return kept({
    messageId, bookingId, sealed: seal(keys[0], purpose, messageId, message), attachments: items(body, "supplierMessage", "attachments").length,
    receivedAt: (instant(body, "supplierMessage", "receivedAt") ?? now).toISOString(),
  });
}

/** Saves a message and tells the customer of it, once however often it is sent. False when nothing in the event can be read. */
export async function keepMessage(db: Db, now: Date, checkout: Checkout, componentId: string, rawBody: string): Promise<boolean> {
  const body = JSON.parse((JSON.parse(rawBody) as { response: string }).response) as { messageId?: string; sealed?: string; attachments?: number; receivedAt?: string } | null;
  if (!body?.messageId || !body.sealed) return false;
  const { messageId, sealed, attachments = 0, receivedAt = now.toISOString() } = body;
  const isNew = await db.run(
    `insert into booking.organiser_messages (id, component_booking_id, message_id, protected_text, attachment_count, received_at, trip_ends_on) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (component_booking_id, message_id) do nothing`,
    [uuidv7(now), componentId, messageId, sealed, attachments, receivedAt, endOfTrip(checkout, componentId) ?? now.toISOString().slice(0, 10)]);
  if (!isNew) return true;
  await enqueueOrganiserMessage(db, now, checkout, componentId, messageId);
  // Nobody else can get the files to the customer.
  if (attachments > 0) await openCase(db, now, { scope: "organiser-files", key: [componentId, messageId], componentId, category: "Experience", reason: "organiser_sent_files" });
  return true;
}

export interface OrganiserMessage extends Written { messageId: string; hasFiles: boolean; receivedAt: Date }
export async function readMessages(db: Db, keys: DataKeys, componentId: string): Promise<OrganiserMessage[]> {
  const rows = await db.query<{ id: string; messageId: string; sealed: string; files: number; receivedAt: Date }>(
    `select id, message_id as "messageId", protected_text as sealed, attachment_count as files, received_at as "receivedAt" from booking.organiser_messages
      where component_booking_id = $1 order by received_at desc, id desc limit 100`, [componentId]);
  return rows.flatMap(({ id, messageId, sealed, files, receivedAt }) => {
    try {
      return [{ messageId: id, ...unseal<Written>(keys, purpose, messageId, sealed), hasFiles: files > 0, receivedAt }];
    } catch {
      // The key that it was sealed with is gone.
      return [];
    }
  });
}

/** What staff see: that the organiser has written, but never what. */
export interface MessageRecord { receivedAt: Date; files: number }
export async function messageRecords(db: Db, componentIds: string[]): Promise<Map<string, MessageRecord[]>> {
  const rows = await db.query<MessageRecord & { id: string }>(
    `select component_booking_id as id, received_at as "receivedAt", attachment_count as files from booking.organiser_messages where component_booking_id = any($1::uuid[]) order by received_at, id`, [componentIds]);
  const found = new Map<string, MessageRecord[]>(componentIds.map((id) => [id, []]));
  for (const { id, ...record } of rows) found.get(id)!.push(record);
  return found;
}
