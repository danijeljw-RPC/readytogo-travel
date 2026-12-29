import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { SendResult } from "../src/lib/queue.ts";
import { deliverSupportMessages, type SupportMessage } from "../src/support/notifications.ts";
import { closeTicket, reply } from "../src/support/tickets.ts";
import { testClient, useDatabase } from "./harness.ts";

const guestTicket = { contactName: "Gale Guest", contactEmail: "gale@example.com", category: "General", message: "Where is my booking?" };

describe("support", () => {
  const database = useDatabase();
  let now: Date;
  let outbox: SupportMessage[];
  let sendResult: SendResult | Error;
  const services = () => ({
    db: database.db, now: () => now,
    support: {
      linkKey: "test-only-link-key",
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
        rating: null, archivedAt: null,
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
        { id, category: "General", isUrgent: false, status: "WaitingOnSupport", updatedAt: now.toISOString(), latestMessage: guestTicket.message, rating: null, archivedAt: null }]);
      expect((await client().send("GET", "/support/tickets")).status).toBe(401);
      const other = client().as("customer-2");
      expect((await other.send("GET", "/support/tickets")).body).toEqual([]);
      for (const [method, path, body] of [["GET", ""], ["POST", "/messages", { body: "Hi" }], ["POST", "/attachments"]] as const) {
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
      for (const [method, path] of [["GET", ""], ["GET", `/${id}`], ["POST", `/${id}/close`], ["POST", `/${id}/guest-link/rotate`], ["POST", `/${id}/guest-link/revoke`]] as const) {
        expect((await client().as("customer-1").send(method, `/support/staff/tickets${path}`)).status).toBe(403);
        expect((await client().send(method, `/support/staff/tickets${path}`)).status).toBe(401);
      }
    });

    it("accepts no files and offers none", async () => {
      const owner = client().as("customer-1");
      const { id } = await create(owner);
      const upload = await owner.send("POST", `/support/tickets/${id}/attachments`, "%PDF-");
      expect([upload.status, upload.body.code]).toEqual([422, "attachment_storage_unavailable"]);
      const download = await staff().send("GET", `/support/staff/tickets/${id}/attachments/${randomUUID()}/download`);
      expect([download.status, download.body.code]).toEqual([404, "attachment_not_available"]);
      expect(await audits("AttachmentDownloadDenied")).toMatchObject([{ ticket_id: id, actor_subject: "agent-1" }]);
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
      await deliverSupportMessages({ ...services(), support: { linkKey: "k", send: null } });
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
