import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AppEnv, clientAddress, type Ctx, limited, pathId, readBody, readFile, requireRole, requireUser, signedIn } from "../lib/api.ts";
import { sha256Hex } from "../lib/ids.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { addAttachment, downloadAttachment, maximumFile } from "./attachments.ts";
import { openGuestLink, revokeGuestLink } from "./guest-links.ts";
import { replaceGuestLink } from "./notifications.ts";
import { archiveTicket, categories, closeTicket, createTicket, findTicket, listTickets, lockTicket, rateTicket, reply, ticketResponse } from "./tickets.ts";

const ticketBody = z.strictObject({
  contactName: z.string().nullish(), contactEmail: z.string().nullish(), category: z.string(), bookingReference: z.string().nullish(), message: z.string(),
});
const messageBody = z.strictObject({ body: z.string() });
const ratingBody = z.strictObject({ stars: z.int().min(1).max(5) });
const maximumMessage = 4000;

const problem = (status: ContentfulStatusCode, code: string) => new Problem(status, code, requestFailed(status).title);
export const checkMessage = (body: string): void => {
  if (!body.trim()) throw problem(400, "support_message_required");
  if (body.length > maximumMessage) throw problem(400, "support_message_too_long");
};
const readMessage = async (c: Ctx): Promise<string> => {
  const { body } = await readBody(c, messageBody);
  checkMessage(body);
  return body;
};

/** The ticket in the address, if this customer owns it. Someone else's looks like one that does not exist. */
const ownTicket = async (c: Ctx, customerSubject: string | null) => {
  const ticket = await findTicket(c.get("services").db, pathId(c, "ticketId"), customerSubject);
  if (!ticket) throw problem(404, "ticket_not_found");
  return ticket;
};
const customerTicket = (c: Ctx) => ownTicket(c, signedIn(c).subject);
const staffTicket = (c: Ctx) => ownTicket(c, null);

/** Anything but a bearer credential belongs to another scheme and is treated as no link at all. */
const guestToken = (c: Ctx): string => /^Bearer (.*)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
const guestTicketId = async (c: Ctx): Promise<string> => {
  const { db, now } = c.get("services");
  const ticketId = await openGuestLink(db, now(), guestToken(c));
  if (!ticketId) throw problem(401, "guest_link_invalid");
  return ticketId;
};

const download = async (c: Ctx, { id }: { id: string }) => {
  const file = await downloadAttachment(c.get("services"), id, pathId(c, "attachmentId"), signedIn(c).subject);
  if (!file) throw problem(404, "attachment_not_available");
  return file;
};
const refusals = { attachment_type_unsupported: 422, attachment_limit_reached: 409, message_not_found: 404, ticket_locked: 409 } as const;
const upload = async (c: Ctx) => {
  const { id } = await customerTicket(c);
  const messageId = pathId(c, "messageId");
  const file = await readFile(c, maximumFile);
  if (!file) throw problem(413, "attachment_too_large");
  let name = "";
  try {
    name = decodeURIComponent(c.req.header("x-file-name") ?? "");
  } catch {
    throw problem(400, "attachment_name_invalid");
  }
  const outcome = await addAttachment(c.get("services"), id, messageId, signedIn(c).subject, name, file);
  if ("refused" in outcome) throw problem(refusals[outcome.refused], outcome.refused);
  return c.json(outcome.added, 201);
};

const whenClosed = async (c: Ctx, id: string, isDone: boolean) => {
  if (!isDone) throw problem(409, "ticket_open");
  return c.json(await ticketResponse(c.get("services").db, id));
};

const addReply = async (c: Ctx, id: string, author: "Customer" | "Guest" | "Support", subject: string | null, body: string) => {
  const { db, now } = c.get("services");
  const refused = await reply(db, now(), id, author, subject, body);
  if (refused) throw problem(409, refused);
  return c.json(await ticketResponse(db, id));
};

const customer = new Hono<AppEnv>()
  .use(requireUser, limited("SUPPORT"))
  .get("/", async (c) => c.json(await listTickets(c.get("services").db, signedIn(c).subject)))
  .get("/:ticketId", async (c) => c.json(await ticketResponse(c.get("services").db, (await customerTicket(c)).id)))
  .post("/:ticketId/messages", async (c) => {
    const body = await readMessage(c);
    return addReply(c, (await customerTicket(c)).id, "Customer", signedIn(c).subject, body);
  })
  .post("/:ticketId/close", async (c) => {
    const { id } = await customerTicket(c);
    const { db, now } = c.get("services");
    await closeTicket(db, now(), id, signedIn(c).subject, "customer");
    return c.json(await ticketResponse(db, id));
  })
  .put("/:ticketId/rating", async (c) => {
    const { id } = await customerTicket(c);
    const { stars } = await readBody(c, ratingBody);
    return whenClosed(c, id, await rateTicket(c.get("services").db, id, stars));
  })
  .post("/:ticketId/archive", async (c) => {
    const { id } = await customerTicket(c);
    const { db, now } = c.get("services");
    return whenClosed(c, id, await archiveTicket(db, id, now()));
  })
  .post("/:ticketId/restore", async (c) => {
    const { id } = await customerTicket(c);
    return whenClosed(c, id, await archiveTicket(c.get("services").db, id, null));
  })
  .post("/:ticketId/messages/:messageId/attachments", upload)
  .get("/:ticketId/attachments/:attachmentId/download", async (c) => download(c, await customerTicket(c)));

const guest = new Hono<AppEnv>()
  // One link may be tried from many places, and one place may try many links.
  .use(limited("SUPPORT_GUEST_ADDRESS", clientAddress), limited("SUPPORT_GUEST", (c) => sha256Hex(guestToken(c))))
  .get("/ticket", async (c) => c.json(await ticketResponse(c.get("services").db, await guestTicketId(c))))
  .post("/ticket/messages", async (c) => {
    const body = await readMessage(c);
    return addReply(c, await guestTicketId(c), "Guest", null, body);
  });

const staff = new Hono<AppEnv>()
  .use(requireRole("support-agent"), limited("SUPPORT"))
  .get("/", async (c) => c.json(await listTickets(c.get("services").db)))
  .get("/:ticketId", async (c) => c.json(await ticketResponse(c.get("services").db, (await staffTicket(c)).id)))
  .post("/:ticketId/messages", async (c) => {
    const body = await readMessage(c);
    return addReply(c, (await staffTicket(c)).id, "Support", signedIn(c).subject, body);
  })
  .post("/:ticketId/close", async (c) => {
    const { id } = await staffTicket(c);
    const { db, now } = c.get("services");
    await closeTicket(db, now(), id, signedIn(c).subject);
    return c.body(null, 204);
  })
  .post("/:ticketId/lock", async (c) => {
    const { id } = await staffTicket(c);
    const { db, now } = c.get("services");
    if (!(await lockTicket(db, now(), id, signedIn(c).subject))) throw problem(409, "ticket_open");
    return c.body(null, 204);
  })
  .get("/:ticketId/attachments/:attachmentId/download", async (c) => download(c, await staffTicket(c)))
  .post("/:ticketId/guest-link/rotate", async (c) => {
    const ticket = await staffTicket(c);
    return c.json({ delivered: await replaceGuestLink(c.get("services"), ticket, signedIn(c).subject) });
  })
  .post("/:ticketId/guest-link/revoke", async (c) => {
    const { id } = await staffTicket(c);
    const { db, now } = c.get("services");
    await revokeGuestLink(db, now(), id, signedIn(c).subject);
    return c.body(null, 204);
  });

export const supportRoutes = new Hono<AppEnv>()
  .post("/tickets", limited("TICKET_CREATE"), async (c) => {
    const body = await readBody(c, ticketBody);
    const principal = c.get("principal");
    const category = categories.find((name) => name.toLowerCase() === body.category.toLowerCase());
    if (!category) throw problem(400, "support_category_invalid");
    checkMessage(body.message);
    const contactName = body.contactName ?? "";
    if (!contactName.trim()) throw problem(400, "support_contact_name_required");
    if (contactName.length > 200) throw problem(400, "support_contact_name_too_long");
    // A signed-in customer is always answered at their own address, whatever the request says.
    const contactEmail = (principal ? principal.email : body.contactEmail) ?? "";
    if (!contactEmail.includes("@")) throw problem(400, "support_contact_email_required");
    if (contactEmail.length > 320) throw problem(400, "support_contact_email_too_long");
    if ((body.bookingReference?.length ?? 0) > 120) throw problem(400, "support_booking_reference_too_long");
    const { db, now } = c.get("services");
    const id = await createTicket(db, now(), {
      customerSubject: principal?.subject ?? null, contactName, contactEmail, category, bookingReference: body.bookingReference ?? null, message: body.message,
    });
    return c.json(await ticketResponse(db, id), 201, { location: `/api/v1/support/tickets/${id}` });
  })
  .route("/guest", guest)
  .route("/staff/tickets", staff)
  .route("/tickets", customer);
