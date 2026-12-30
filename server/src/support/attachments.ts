import { createHash } from "node:crypto";
import type { FileStore, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { contentTypeOf, safeName } from "./file-types.ts";
import { audit } from "./guest-links.ts";

// Files customers send with a request. They are kept in a private bucket exactly as sent and are not scanned (ADR-0016),
// so they only ever leave as downloads, to staff and to the customer who sent them.

const mebibyte = 1024 * 1024;
export const maximumFile = 10 * mebibyte;
const maximumPerMessage = 5;
const maximumPerTicket = 50 * mebibyte;
/** Long enough to try again after a bad connection. */
const uploadWindowMs = 60 * 60_000;

export interface Attachment { id: string; messageId: string; originalFileName: string; contentType: string; sizeBytes: number; createdAt: Date }
const columns = `id, message_id as "messageId", original_file_name as "originalFileName", content_type as "contentType",
  size_bytes::float8 as "sizeBytes", created_at as "createdAt"`;

export const attachmentsOf = (db: Db, ticketId: string) => db.query<Attachment>(
  `select ${columns} from support.support_attachments where ticket_id = $1 order by support_attachments.created_at, support_attachments.id`, [ticketId]);

type Stores = Pick<Services, "db" | "now" | "files">;
export type UploadRefusal = "attachment_type_unsupported" | "attachment_limit_reached" | "message_not_found" | "ticket_locked";

/** Adds a file to a message the customer has just written. */
export async function addAttachment(
  { db, now, files }: Stores, ticketId: string, messageId: string, subject: string, givenName: string, file: Uint8Array,
): Promise<{ added: Attachment } | { refused: UploadRefusal }> {
  const at = now();
  const name = safeName(givenName);
  const contentType = contentTypeOf(name, file);
  if (!contentType) return { refused: "attachment_type_unsupported" };
  const id = uuidv7(at);
  const key = `support/${ticketId}/${id}`;
  // The ticket stays locked while the file is stored, so uploads at the same moment cannot pass the limits together.
  const store = db.transaction(async (tx): Promise<{ added: Attachment } | { refused: UploadRefusal }> => {
    const ticket = await tx.one<{ isLocked: boolean }>(
      'select locked_at is not null as "isLocked" from support.support_tickets where id = $1 for update', [ticketId]);
    if (ticket!.isLocked) return { refused: "ticket_locked" };
    const isOwnNewMessage = await tx.one(
      "select 1 from support.support_ticket_messages where id = $1 and ticket_id = $2 and author_subject = $3 and author_type = 'Customer' and created_at > $4",
      [messageId, ticketId, subject, new Date(at.getTime() - uploadWindowMs)]);
    if (!isOwnNewMessage) return { refused: "message_not_found" };
    const used = (await tx.one<{ files: number; bytes: number }>(
      `select count(*) filter (where message_id = $2)::int as files, coalesce(sum(size_bytes), 0)::float8 as bytes
         from support.support_attachments where ticket_id = $1`, [ticketId, messageId]))!;
    if (used.files >= maximumPerMessage || used.bytes + file.byteLength > maximumPerTicket) return { refused: "attachment_limit_reached" };
    const added = await tx.one<Attachment>(
      `insert into support.support_attachments
         (id, ticket_id, message_id, original_file_name, content_type, size_bytes, storage_key, sha256_checksum, uploader_customer_subject, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning ${columns}`,
      [id, ticketId, messageId, name, contentType, file.byteLength, key, createHash("sha256").update(file).digest("hex"), subject, at]);
    await audit(tx, at, ticketId, "AttachmentUploaded", `Attachment ${id} was added.`, subject);
    // Last, so that a file that cannot be stored is never listed.
    await files.put(key, file);
    return { added: added! };
  });
  try {
    return await store;
  } catch (error) {
    // The file may be stored all the same, and nothing would ever delete it.
    await files.delete(key).catch(() => {});
    throw error;
  }
}

/** The file as a download, or null when this ticket has no such file. The caller has checked who is asking. */
export async function downloadAttachment({ db, now, files }: Stores, ticketId: string, id: string, actor: string): Promise<Response | null> {
  const found = await db.one<{ name: string; key: string; size: string }>(
    "select original_file_name as name, storage_key as key, size_bytes::text as size from support.support_attachments where id = $1 and ticket_id = $2", [id, ticketId]);
  const file = found && await files.get(found.key);
  if (!file) {
    await audit(db, now(), ticketId, "AttachmentDownloadDenied", "Attachment not found for ticket.", actor);
    return null;
  }
  await audit(db, now(), ticketId, "AttachmentDownloaded", `Attachment ${id} was downloaded.`, actor);
  const encoded = encodeURIComponent(found.name).replace(/['()*]/g, (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(file.body, {
    headers: {
      // Never the file's own type, so no browser opens it on our address.
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${found.name.replace(/[^\x20-\x7e]|["\\%]/g, "_")}"; filename*=UTF-8''${encoded}`,
      "content-length": found.size,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

export async function deleteAttachment(db: Db, files: FileStore, id: string): Promise<number> {
  const found = await db.one<{ key: string }>("select storage_key as key from support.support_attachments where id = $1 for update", [id]);
  if (!found) return 0;
  await files.delete(found.key);
  return db.run("delete from support.support_attachments where id = $1", [id]);
}
