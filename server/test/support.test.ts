import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DataKeys } from "../src/lib/api.ts";
import type { SendResult } from "../src/lib/queue.ts";
import { deliverSupportMessages, type SupportMessage } from "../src/support/notifications.ts";
import { closeTicket, lockOldTickets, reply } from "../src/support/tickets.ts";
import { MemoryFiles, samples } from "./files.ts";
import { testClient, useDatabase } from "./harness.ts";

const guestTicket = { contactName: "Gale Guest", contactEmail: "gale@example.com", category: "General", message: "Where is my booking?" };

describe("support", () => {
  const database = useDatabase();
  let now: Date;
  let outbox: SupportMessage[];
  let sendResult: SendResult | Error;
  let linkKeys: DataKeys;
  const services = () => ({
    db: database.db, now: () => now,
    support: {
      linkKeys,
      send: async (message: SupportMessage) => {
        outbox.push(message);
        if (sendResult instanceof Error) throw sendResult;
        return sendResult;
      },
    },
  });
  beforeEach(async () => {
    now = new Date("2026-12-28T08:00:00Z");
    outbox = [];
    linkKeys = ["test-only-link-key"];
    sendResult = { sent: true, reference: "sent-1" };
    await database.db.run("truncate support.support_tickets, support.support_audit_events cascade");
  });

  const client = () => testClient(database.db, services());
  const staff = () => client().as("agent-1", ["support-agent"]);
  const create = async (as = client(), body: object = guestTicket) => {
    const reply = await as.send("POST", "/support/tickets", body);
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    return reply.body;
  };
  const withLink = (token: string) => ({ authorization: `Bearer ${token}` });
  const openLink = (token: string) => client().send("GET", "/support/guest/ticket", undefined, withLink(token));
  const deliver = () => deliverSupportMessages(services());
  const queue = () => database.db.query<{ template: string; status: string; attempts: number; error_code: string | null; not_before: Date }>(
    "select template, status, attempts, error_code, not_before from support.support_notification_outbox order by created_at, id");
  const audits = async (type: string) => database.db.query<{ detail: string; ticket_id: string | null; actor_subject: string | null }>(
    "select detail, ticket_id, actor_subject from support.support_audit_events where event_type = $1", [type]);
  /** Creates a guest ticket and returns the link the guest was emailed. */
  const guestLink = async () => {
    const ticket = await create();
    await deliver();
    return { ticket, token: outbox.at(-1)!.payload.guestToken! };
  };

  describe("tickets", () => {
    it("opens a guest ticket and never shows internal fields", async () => {
      const ticket = await create();
      expect(ticket).toEqual({
        id: expect.any(String), contactName: "Gale Guest", contactEmail: "gale@example.com", category: "General", isUrgent: false,
        bookingReference: null, status: "WaitingOnSupport", createdAt: now.toISOString(), updatedAt: now.toISOString(), closedAt: null, attachments: [],
        rating: null, archivedAt: null, lockedAt: null,
        messages: [{ id: expect.any(String), sequenceNumber: 1, authorType: "Guest", body: guestTicket.message, createdAt: now.toISOString() }],
      });
    });

    it("answers a customer at their own address", async () => {
      const ticket = await create(client().as("customer-1"), { ...guestTicket, category: "travellersafety", contactEmail: "other@example.com" });
      expect(ticket).toMatchObject({ contactEmail: "customer-1@example.com", category: "TravellerSafety", isUrgent: true, messages: [{ authorType: "Customer" }] });
      expect(await queue()).toMatchObject([{ template: "SupportTicketAcknowledgementCustomer", status: "Pending" }]);
    });

    it.each([
      [{ category: "Nope" }, "support_category_invalid"], [{ message: " " }, "support_message_required"],
      [{ message: "x".repeat(4001) }, "support_message_too_long"], [{ contactName: "" }, "support_contact_name_required"],
      [{ contactName: "x".repeat(201) }, "support_contact_name_too_long"], [{ contactEmail: null }, "support_contact_email_required"],
      [{ contactEmail: `${"x".repeat(320)}@example.com` }, "support_contact_email_too_long"],
      [{ bookingReference: "x".repeat(121) }, "support_booking_reference_too_long"],
    ])("refuses %j", async (change, code) => {
      const reply = await client().send("POST", "/support/tickets", { ...guestTicket, ...change });
      expect([reply.status, reply.body.code]).toEqual([400, code]);
    });

    it("keeps a customer's tickets to that customer", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      expect((await owner.send("GET", "/support/tickets")).body).toEqual([
        { id, category: "General", isUrgent: false, status: "WaitingOnSupport", updatedAt: now.toISOString(), latestMessage: guestTicket.message, rating: null, archivedAt: null, lockedAt: null }]);
      expect((await client().send("GET", "/support/tickets")).status).toBe(401);
      const other = client().as("customer-2");
      expect((await other.send("GET", "/support/tickets")).body).toEqual([]);
      for (const [method, path, body] of [["GET", ""], ["POST", "/messages", { body: "Hi" }]] as const) {
        const reply = await other.send(method, `/support/tickets/${id}${path}`, body);
        expect([reply.status, reply.body.code]).toEqual([404, "ticket_not_found"]);
      }
    });

    it("moves between the customer and support, closes and reopens", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      const staffPath = `/support/staff/tickets/${id}`;
      expect((await staff().send("GET", staffPath)).body.id).toBe(id);
      expect((await staff().send("GET", "/support/staff/tickets")).body).toHaveLength(1);
      expect((await staff().send("POST", `${staffPath}/messages`, { body: "Looking" })).body.status).toBe("WaitingOnCustomer");
      expect((await owner.send("POST", `/support/tickets/${id}/messages`, { body: "Thanks" })).body.status).toBe("WaitingOnSupport");
      expect((await owner.send("POST", `/support/tickets/${id}/messages`, { body: "x".repeat(4001) })).body.code).toBe("support_message_too_long");

      now = new Date("2026-12-29T08:00:00Z");
      for (const _ of [1, 2]) expect((await staff().send("POST", `${staffPath}/close`)).status).toBe(204);
      expect((await owner.send("GET", `/support/tickets/${id}`)).body).toMatchObject({ status: "Closed", closedAt: now.toISOString() });
      const late = await staff().send("POST", `${staffPath}/messages`, { body: "One more thing" });
      expect([late.status, late.body.code]).toEqual([409, "ticket_closed"]);

      const reopened = (await owner.send("POST", `/support/tickets/${id}/messages`, { body: "Still broken" })).body;
      expect(reopened).toMatchObject({ status: "WaitingOnSupport", closedAt: null });
      expect(reopened.messages.map((message: any) => [message.sequenceNumber, message.authorType, message.body])).toEqual([
        [1, "Customer", guestTicket.message], [2, "Support", "Looking"], [3, "Customer", "Thanks"],
        [4, "System", "Ticket closed by support."], [5, "Customer", "Still broken"], [6, "System", "Ticket reopened."],
      ]);
      now = new Date("2026-12-30T08:00:00Z");
      await staff().send("POST", `${staffPath}/close`);
      expect((await staff().send("GET", staffPath)).body.closedAt).toBe(now.toISOString());
      expect((await queue()).map((item) => item.template).sort()).toEqual([
        "SupportTicketAcknowledgementCustomer", "SupportTicketClosed", "SupportTicketClosed",
        "SupportTicketMessageAdded", "SupportTicketMessageAdded", "SupportTicketMessageAdded"]);
    });

    it("shows the start of the newest message in the list, but not our own notes", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      await staff().send("POST", `/support/staff/tickets/${id}/messages`, { body: `Two\n\nlines ${"x".repeat(300)}` });
      await staff().send("POST", `/support/staff/tickets/${id}/close`);
      const [listed] = (await owner.send("GET", "/support/tickets")).body;
      expect(listed.latestMessage).toMatch(/^Two lines x+$/);
      expect(listed.latestMessage).toHaveLength(160);
    });

    it("lets the customer close, rate, put away and bring back a request", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      const path = `/support/tickets/${id}`;
      const at = async (action: string, body: object = {}, method = "POST") => {
        const { status, body: answer } = await owner.send(method, `${path}/${action}`, body);
        return [status, answer.code];
      };
      expect(await at("rating", { stars: 5 }, "PUT")).toEqual([409, "ticket_open"]);
      expect(await at("archive")).toEqual([409, "ticket_open"]);

      for (const _ of [1, 2]) expect((await owner.send("POST", `${path}/close`)).body).toMatchObject({ status: "Closed", closedAt: now.toISOString() });
      expect((await owner.send("GET", path)).body.messages.at(-1)).toMatchObject({ authorType: "System", body: "Ticket closed by customer." });
      // They closed it themselves, so there is no email to say so.
      expect((await queue()).map((item) => item.template)).toEqual(["SupportTicketAcknowledgementCustomer"]);

      const { updatedAt } = (await owner.send("GET", path)).body;
      for (const stars of [0, 6, 2.5, "5"]) expect((await at("rating", { stars }, "PUT"))[0]).toBe(400);
      expect((await owner.send("PUT", `${path}/rating`, { stars: 4 })).body).toMatchObject({ rating: 4, updatedAt });
      expect((await owner.send("POST", `${path}/archive`)).body.archivedAt).toBe(now.toISOString());
      expect((await staff().send("GET", "/support/staff/tickets")).body).toMatchObject([{ id, rating: 4, archivedAt: now.toISOString() }]);
      expect((await owner.send("POST", `${path}/restore`)).body.archivedAt).toBeNull();

      // A new message brings it back, and how it ends this time is a new question.
      await owner.send("POST", `${path}/archive`);
      expect((await owner.send("POST", `${path}/messages`, { body: "One more thing" })).body).toMatchObject({ status: "WaitingOnSupport", rating: null, archivedAt: null });

      const other = client().as("customer-2");
      for (const [method, action] of [["POST", "close"], ["PUT", "rating"], ["POST", "archive"], ["POST", "restore"]] as const) {
        expect((await other.send(method, `${path}/${action}`, { stars: 1 })).status).toBe(404);
        expect((await client().send(method, `${path}/${action}`, { stars: 1 })).status).toBe(401);
      }
    });

    it("locks a request once it has been closed for more than 48 hours", async () => {
      const owner = client().as("customer-1");
      const [{ id }, { id: open }] = [await create(owner), await create(owner)];
      const path = `/support/tickets/${id}`;
      const closed = now;
      await owner.send("POST", `${path}/close`);
      now = new Date(closed.getTime() + 48 * 60 * 60_000);
      await lockOldTickets(services());
      expect((await owner.send("GET", path)).body.lockedAt).toBeNull();
      now = new Date(now.getTime() + 1);
      const { updatedAt } = (await owner.send("GET", path)).body;
      await lockOldTickets(services());
      expect((await owner.send("GET", path)).body).toMatchObject({ status: "Closed", lockedAt: now.toISOString(), updatedAt });
      expect((await owner.send("GET", `/support/tickets/${open}`)).body.lockedAt).toBeNull();
      expect((await owner.send("GET", "/support/tickets")).body.find((ticket: any) => ticket.id === id).lockedAt).toBe(now.toISOString());
      expect(await audits("TicketLocked")).toEqual([{ ticket_id: id, actor_subject: null, detail: "Ticket locked 48 hours after it was closed." }]);

      const refused = await owner.send("POST", `${path}/messages`, { body: "Still broken" });
      expect([refused.status, refused.body.code]).toEqual([409, "ticket_locked"]);
      expect((await owner.send("GET", path)).body).toMatchObject({ status: "Closed", messages: [{ sequenceNumber: 1 }, { sequenceNumber: 2 }] });
      // How it went can still be said, and it can still be put away.
      expect((await owner.send("PUT", `${path}/rating`, { stars: 4 })).body.rating).toBe(4);
      expect((await owner.send("POST", `${path}/archive`)).body.archivedAt).toBe(now.toISOString());
      expect((await owner.send("POST", `${path}/restore`)).body).toMatchObject({ archivedAt: null, lockedAt: now.toISOString() });

      const lockedAt = now.toISOString();
      now = new Date(now.getTime() + 6 * 60 * 60_000);
      await lockOldTickets(services());
      expect((await owner.send("GET", path)).body.lockedAt).toBe(lockedAt);
      expect(await audits("TicketLocked")).toHaveLength(1);
    });

    it("counts the 48 hours from the last time it was closed", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      await owner.send("POST", `/support/tickets/${id}/close`);
      now = new Date(now.getTime() + 47 * 60 * 60_000);
      await owner.send("POST", `/support/tickets/${id}/messages`, { body: "Still broken" });
      await owner.send("POST", `/support/tickets/${id}/close`);
      now = new Date(now.getTime() + 47 * 60 * 60_000);
      await lockOldTickets(services());
      expect((await owner.send("GET", `/support/tickets/${id}`)).body.lockedAt).toBeNull();
    });

    it("lets staff lock a closed request at once, but not an open one", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      const path = `/support/staff/tickets/${id}`;
      const early = await staff().send("POST", `${path}/lock`);
      expect([early.status, early.body.code]).toEqual([409, "ticket_open"]);
      await staff().send("POST", `${path}/close`);
      for (const _ of [1, 2]) expect((await staff().send("POST", `${path}/lock`)).status).toBe(204);
      expect((await staff().send("GET", path)).body.lockedAt).toBe(now.toISOString());
      expect(await audits("TicketLocked")).toEqual([{ ticket_id: id, actor_subject: "agent-1", detail: "Ticket locked by support." }]);
      expect((await owner.send("POST", `/support/tickets/${id}/messages`, { body: "Hello?" })).body.code).toBe("ticket_locked");
      expect((await owner.send("POST", `${path}/lock`)).status).toBe(403);
    });

    it("keeps every message when many people write at once", async () => {
      const { id } = await create();
      await Promise.all([
        ...Array.from({ length: 6 }, (_, index) => reply(database.db, now, id, index % 2 ? "Guest" : "Support", null, `Message ${index}`)),
        closeTicket(database.db, now, id, "agent-1"),
      ]);
      const ticket = (await staff().send("GET", `/support/staff/tickets/${id}`)).body;
      expect(ticket.messages.map((message: any) => message.sequenceNumber)).toEqual(ticket.messages.map((_: unknown, index: number) => index + 1));
      expect(ticket.status === "Closed").toBe(ticket.closedAt !== null);
      const written = ticket.messages.filter((message: any) => message.body !== "Ticket reopened.").length;
      expect(await queue()).toHaveLength(written);
    });

    it("only lets support agents use staff routes", async () => {
      const { id } = await create();
      for (const [method, path] of [["GET", ""], ["GET", `/${id}`], ["POST", `/${id}/close`], ["POST", `/${id}/lock`], ["POST", `/${id}/guest-link/rotate`], ["POST", `/${id}/guest-link/revoke`]] as const) {
        expect((await client().as("customer-1").send(method, `/support/staff/tickets${path}`)).status).toBe(403);
        expect((await client().send(method, `/support/staff/tickets${path}`)).status).toBe(401);
      }
    });
  });

  describe("files", () => {
    let files: MemoryFiles;
    beforeEach(() => { files = new MemoryFiles(); });
    const owner = () => testClient(database.db, { ...services(), files }).as("customer-1");
    const agent = () => testClient(database.db, { ...services(), files }).as("agent-1", ["support-agent"]);
    const upload = (ticket: any, name: string, body: Uint8Array, by = owner(), message = ticket.messages.at(-1)) =>
      by.send("POST", `/support/tickets/${ticket.id}/messages/${message.id}/attachments`, body, { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(name) });

    it.each(Object.keys(samples))("takes a %s file, and gives it back as a download only", async (kind) => {
      const ticket = await create(owner());
      const added = await upload(ticket, `My file ü.${kind.toUpperCase()}`, samples[kind]!);
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      expect(added.body).toEqual({
        id: expect.any(String), messageId: ticket.messages[0].id, originalFileName: `My file ü.${kind.toUpperCase()}`, contentType: expect.any(String),
        sizeBytes: samples[kind]!.length, createdAt: now.toISOString(),
      });
      expect((await owner().send("GET", `/support/tickets/${ticket.id}`)).body.attachments).toEqual([added.body]);
      for (const path of [`/support/tickets/${ticket.id}`, `/support/staff/tickets/${ticket.id}`]) {
        const file = await (path.includes("staff") ? agent() : owner()).send("GET", `${path}/attachments/${added.body.id}/download`);
        expect(file.status).toBe(200);
        expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename="My file _\.\w+"; filename\*=UTF-8''My%20file%20%C3%BC\.\w+$/);
        expect(file.headers.get("content-type")).toBe("application/octet-stream");
        expect(file.headers.get("x-content-type-options")).toBe("nosniff");
        expect(file.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(await audits("AttachmentUploaded")).toMatchObject([{ actor_subject: "customer-1" }]);
      expect((await audits("AttachmentDownloaded")).map((event) => event.actor_subject).sort()).toEqual(["agent-1", "customer-1"]);
    });

    it("returns exactly what was sent", async () => {
      const ticket = await create(owner());
      const { id } = (await upload(ticket, "a.txt", samples["txt"]!)).body;
      expect((await owner().send("GET", `/support/tickets/${ticket.id}/attachments/${id}/download`)).body).toBe(samples["txt"]!.toString());
    });

    it("refuses other kinds, and contents that are not what the name says", async () => {
      const ticket = await create(owner());
      const macros = Buffer.concat([samples["docx"]!, Buffer.from("word/vbaProject.bin")]);
      const program = Buffer.from("MZ\0\0");
      for (const [name, body] of [
        ["a.zip", samples["docx"]!], ["a.xlsx", samples["docx"]!], ["a.exe", program], ["a", samples["pdf"]!], ["a.html", samples["txt"]!],
        ["a.pdf", program], ["a.jpg", samples["png"]!], ["a.doc", Buffer.from("d0cf11e0a1b11ae1", "hex")], ["a.docx", Buffer.from("PK\x03\x04xl/workbook.xml")],
        ["a.docx", macros], ["a.txt", program], ["a.txt", Buffer.alloc(0)], ["a.pdf.exe", samples["pdf"]!],
      ] as const) {
        const refused = await upload(ticket, name, body);
        expect([name, refused.status, refused.body.code]).toEqual([name, 422, "attachment_type_unsupported"]);
      }
      expect(files.kept.size).toBe(0);
    });

    it("keeps names harmless", async () => {
      const ticket = await create(owner());
      const name = async (given: string) => (await upload(ticket, given, samples["pdf"]!)).body.originalFileName;
      expect(await name("../../etc/a.pdf")).toBe("a.pdf");
      expect(await name("C:\\files\\b.pdf")).toBe("b.pdf");
      expect(await name("fdp.exe\u202e\r\nX: y.pdf")).toBe("fdp.exeX: y.pdf");
      expect(await name(`${"x".repeat(300)}.pdf`)).toMatch(/^x{196}\.pdf$/);
      expect(await name(`${"x".repeat(195)}${"\u{1F600}".repeat(9)}.pdf`)).toBe(`${"x".repeat(195)}\u{1F600}.pdf`);
    });

    it("limits the size of a file, the files on a message, and the total on a request", async () => {
      const ticket = await create(owner());
      const pdf = (size: number) => Buffer.concat([samples["pdf"]!, Buffer.alloc(size - samples["pdf"]!.length)]);
      const mebibyte = 1024 * 1024;
      const big = await upload(ticket, "a.pdf", pdf(10 * mebibyte + 1));
      expect([big.status, big.body.code]).toEqual([413, "attachment_too_large"]);
      const all = await Promise.all(Array.from({ length: 7 }, () => upload(ticket, "a.pdf", pdf(9 * mebibyte))));
      expect(all.map(({ status }) => status).sort()).toEqual([201, 201, 201, 201, 201, 409, 409]);
      expect(all.find(({ status }) => status === 409)!.body.code).toBe("attachment_limit_reached");
      const next = (await owner().send("POST", `/support/tickets/${ticket.id}/messages`, { body: "More" })).body;
      expect((await upload(next, "a.pdf", pdf(6 * mebibyte))).status).toBe(409);
      expect((await upload(next, "a.pdf", pdf(5 * mebibyte))).status).toBe(201);
      expect(files.kept.size).toBe(6);
    });

    it("keeps files to their owner and staff, on the owner's own new messages", async () => {
      const ticket = await create(owner());
      const { id } = (await upload(ticket, "a.pdf", samples["pdf"]!)).body;
      const path = `/support/tickets/${ticket.id}/attachments/${id}/download`;
      const stranger = testClient(database.db, { ...services(), files }).as("customer-2");
      expect((await stranger.send("GET", path)).status).toBe(404);
      expect((await stranger.as(null).send("GET", path)).status).toBe(401);
      expect((await stranger.send("GET", `/support/staff/tickets/${ticket.id}/attachments/${id}/download`)).status).toBe(403);
      expect((await upload(ticket, "a.pdf", samples["pdf"]!, stranger)).status).toBe(404);
      const own = await create(stranger);
      expect((await stranger.send("GET", `/support/tickets/${own.id}/attachments/${id}/download`)).status).toBe(404);
      expect(await audits("AttachmentDownloadDenied")).toMatchObject([{ ticket_id: own.id, actor_subject: "customer-2" }]);
      const answered = (await agent().send("POST", `/support/staff/tickets/${ticket.id}/messages`, { body: "Thanks" })).body;
      expect((await upload(answered, "a.pdf", samples["pdf"]!)).status).toBe(404);
      now = new Date(now.getTime() + 61 * 60_000);
      expect((await upload(ticket, "a.pdf", samples["pdf"]!)).status).toBe(404);
    });

    it("takes no file on a locked request, but still gives back what was sent", async () => {
      const ticket = await create(owner());
      const { body: sent } = await upload(ticket, "a.pdf", samples.pdf!);
      await agent().send("POST", `/support/staff/tickets/${ticket.id}/close`);
      await agent().send("POST", `/support/staff/tickets/${ticket.id}/lock`);
      const late = await upload(ticket, "b.pdf", samples.pdf!);
      expect([late.status, late.body.code]).toEqual([409, "ticket_locked"]);
      expect((await owner().send("GET", `/support/tickets/${ticket.id}/attachments/${sent.id}/download`)).status).toBe(200);
    });

    it("lists no file that was not stored", async () => {
      const ticket = await create(owner());
      files.isBroken = true;
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await upload(ticket, "a.pdf", samples["pdf"]!)).status).toBe(500);
      errors.mockRestore();
      expect((await owner().send("GET", `/support/tickets/${ticket.id}`)).body.attachments).toEqual([]);
    });

    it("keeps no file that could not be listed", async () => {
      const ticket = await create(owner());
      const put = files.put;
      files.put = async (key, body) => { await put(key, body); throw new Error("no answer"); };
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await upload(ticket, "a.pdf", samples["pdf"]!)).status).toBe(500);
      errors.mockRestore();
      expect(files.kept.size).toBe(0);
    });
  });

  describe("guest links", () => {
    it("opens only its own ticket, without storing the link itself", async () => {
      const { ticket, token } = await guestLink();
      const other = await guestLink();
      expect((await openLink(token)).body.id).toBe(ticket.id);
      expect((await openLink(other.token)).body.id).toBe(other.ticket.id);
      const stored = await database.db.query("select t::text from support.support_guest_access_tokens t union all select o::text from support.support_notification_outbox o");
      expect(JSON.stringify(stored)).not.toContain(token);
      expect(await audits("GuestLinkAuthenticated")).toHaveLength(2);
      expect(await audits("GuestLinkAuthenticationFailed")).toHaveLength(0);
    });

    it("lets the guest reply and reopen", async () => {
      const { ticket, token } = await guestLink();
      await staff().send("POST", `/support/staff/tickets/${ticket.id}/close`);
      const reply = await client().send("POST", "/support/guest/ticket/messages", { body: "Hello?" }, withLink(token));
      expect(reply.body).toMatchObject({ status: "WaitingOnSupport", closedAt: null });

      for (const action of ["close", "lock"]) await staff().send("POST", `/support/staff/tickets/${ticket.id}/${action}`);
      const late = await client().send("POST", "/support/guest/ticket/messages", { body: "Hello again?" }, withLink(token));
      expect([late.status, late.body.code]).toEqual([409, "ticket_locked"]);
      expect((await openLink(token)).body.lockedAt).toBe(now.toISOString());
    });

    it.each([[{}], [{ authorization: "" }], [{ authorization: "Basic c2VjcmV0" }], [{ authorization: "Bearer " }], [{ authorization: "Bearer %%%" }]])(
      "refuses and audits %j", async (headers) => {
        const reply = await client().send("GET", "/support/guest/ticket", undefined, headers as Record<string, string>);
        expect([reply.status, reply.body.code]).toEqual([401, "guest_link_invalid"]);
        const [event, ...others] = await audits("GuestLinkAuthenticationFailed");
        expect(others).toEqual([]);
        expect(event!.detail).not.toMatch(/c2VjcmV0|%%%/);
      });

    it("expires, and can be replaced after that", async () => {
      const { ticket, token } = await guestLink();
      now = new Date(now.getTime() + 30 * 24 * 60 * 60_000);
      expect((await openLink(token)).status).toBe(401);
      expect((await staff().send("POST", `/support/staff/tickets/${ticket.id}/guest-link/rotate`)).body).toEqual({ delivered: true });
      expect((await openLink(outbox.at(-1)!.payload.guestToken!)).status).toBe(200);
    });

    it("is replaced or revoked by staff, who never see it", async () => {
      const { ticket, token } = await guestLink();
      const path = `/support/staff/tickets/${ticket.id}/guest-link`;
      const rotated = await staff().send("POST", `${path}/rotate`);
      const replacement = outbox.at(-1)!.payload.guestToken!;
      expect(JSON.stringify(rotated.body)).not.toContain(replacement);
      expect((await openLink(token)).status).toBe(401);
      expect((await openLink(replacement)).status).toBe(200);
      for (const _ of [1, 2]) expect((await staff().send("POST", `${path}/revoke`)).status).toBe(204);
      expect((await openLink(replacement)).status).toBe(401);
      expect((await audits("GuestLinkRotated")).map((event) => event.actor_subject).sort()).toEqual(["agent-1", null].sort());
      expect(await audits("GuestLinkRevoked")).toMatchObject([{ actor_subject: "agent-1" }]);
      sendResult = new Error("offline");
      expect((await staff().send("POST", `${path}/rotate`)).body).toEqual({ delivered: false });
    });

    it("never has two live links", async () => {
      const { ticket } = await guestLink();
      await Promise.all([1, 2, 3, 4].map(() => staff().send("POST", `/support/staff/tickets/${ticket.id}/guest-link/rotate`)));
      const live = await Promise.all(outbox.slice(1).map(async (message) => (await openLink(message.payload.guestToken!)).status));
      expect(live.sort()).toEqual([200, 401, 401, 401]);
    });
  });

  describe("messages", () => {
    it("sends each once", async () => {
      await create(client().as("customer-1"));
      await deliver();
      await deliver();
      expect(outbox).toMatchObject([{ recipientEmail: "customer-1@example.com", payload: { contactName: "Gale Guest", category: "General" } }]);
      expect(outbox[0]!.payload.guestToken).toBeUndefined();
      expect(await queue()).toMatchObject([{ status: "Sent", attempts: 1 }]);
    });

    it("waits, untouched, until there is a sender", async () => {
      await create();
      await deliverSupportMessages({ ...services(), support: { linkKeys: ["k"] as const, send: null } });
      expect(await queue()).toMatchObject([{ status: "Pending", attempts: 0 }]);
    });

    it("repeats a delivery with the same link and the same key", async () => {
      sendResult = new Error("lost reply");
      await create();
      for (const minutes of [2, 4]) {
        await deliver();
        expect(await queue()).toMatchObject([{ status: "Pending", not_before: new Date(now.getTime() + minutes * 60_000) }]);
        now = new Date(now.getTime() + minutes * 60_000);
      }
      sendResult = { sent: true, reference: "sent-2" };
      await deliver();
      expect(outbox).toHaveLength(3);
      expect(new Set(outbox.map((message) => `${message.dedupeKey} ${message.payload.guestToken}`)).size).toBe(1);
      expect((await openLink(outbox[0]!.payload.guestToken!)).status).toBe(200);
    });

    it.each([[["new", "test-only-link-key"], true], [["new"], false]] as const)(
      "repeats a delivery after the key changed to %j (same link: %s)", async (changed, isSame) => {
        sendResult = new Error("lost reply");
        await create();
        await deliver();
        linkKeys = changed;
        now = new Date(now.getTime() + 2 * 60_000);
        sendResult = { sent: true, reference: "sent-2" };
        await deliver();
        const [first, second] = outbox.map((message) => message.payload.guestToken!);
        expect(first === second).toBe(isSame);
        expect((await openLink(first!)).status === 200).toBe(isSame);
        expect((await openLink(second!)).status).toBe(200);
      });

    it("makes new links with the new key while it is being changed", async () => {
      linkKeys = ["new", "test-only-link-key"];
      await create();
      await deliver();
      linkKeys = ["new"];
      await database.db.run("update support.support_notification_outbox set status = 'Pending'");
      await deliver();
      expect(outbox).toHaveLength(2);
      expect(outbox[0]!.payload.guestToken).toBe(outbox[1]!.payload.guestToken);
    });

    it("gives up after eight attempts, or at once when trying again cannot help", async () => {
      sendResult = { sent: false, retryable: true, errorCode: "offline" };
      await create();
      for (let attempt = 0; attempt < 10; attempt++) {
        await deliver();
        now = new Date(now.getTime() + 60 * 60_000);
      }
      expect(outbox).toHaveLength(8);
      expect(await queue()).toMatchObject([{ status: "Failed", attempts: 8, error_code: "offline" }]);
      sendResult = { sent: false, retryable: false, errorCode: "bad_address" };
      await create();
      await deliver();
      expect((await queue())[1]).toMatchObject({ status: "Failed", attempts: 1, error_code: "bad_address" });
    });

    it.each(["rotate", "revoke"])("drops the first link email once staff %s it", async (action) => {
      for (const alreadyTried of [false, true]) {
        const ticket = await create();
        if (alreadyTried) {
          sendResult = new Error("offline");
          await deliver();
        }
        sendResult = { sent: true, reference: "sent" };
        await staff().send("POST", `/support/staff/tickets/${ticket.id}/guest-link/${action}`);
        const sent = outbox.length;
        const staffLink = outbox.at(-1)?.payload.guestToken;
        now = new Date(now.getTime() + 60 * 60_000);
        await deliver();
        expect(outbox).toHaveLength(sent);
        expect((await queue()).at(-1)!.status).toBe("Cancelled");
        if (action === "rotate") expect((await openLink(staffLink!)).status).toBe(200);
      }
    });
  });

  it("limits guests by link and by address", async () => {
    const keys: string[] = [];
    const limitedClient = testClient(database.db, { ...services(), allow: async (limit, key) => { keys.push(`${limit} ${key}`); return true; } });
    await limitedClient.send("GET", "/support/guest/ticket", undefined, { ...withLink("some-link"), "cf-connecting-ip": "192.0.2.1" });
    await limitedClient.send("POST", "/support/tickets", guestTicket, { "cf-connecting-ip": "192.0.2.1" });
    expect(keys).toEqual(["SUPPORT_GUEST_ADDRESS 192.0.2.1", expect.stringMatching(/^SUPPORT_GUEST [0-9a-f]{64}$/), "TICKET_CREATE direct:192.0.2.1"]);
  });
});
