import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { policies } from "../src/retention/policies.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { addAttachment } from "../src/support/attachments.ts";
import { closeTicket, createTicket, reply } from "../src/support/tickets.ts";
import { MemoryFiles, samples } from "./files.ts";
import { testClient, useDatabase } from "./harness.ts";

const now = new Date("2030-03-01T00:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60_000);

describe("retention", () => {
  const database = useDatabase();
  const count = async (table: string) => Number((await database.db.one<{ n: string }>(`select count(*) as n from ${table}`))!.n);
  const files = new MemoryFiles();
  const sweep = () => sweepRetention({ db: database.db, now: () => now, files });
  const receipts = () => database.db.query<object>(
    "select record_class, action, success_count, failure_count from retention.retention_deletion_receipts order by id");
  const officer = () => testClient(database.db, { now: () => now }).as("officer-1", ["legal-hold-officer"]);
  const hold = async (scope: object) => {
    const reply = await officer().send("POST", "/retention/legal-holds",
      { matterReference: "M-1", reason: "Dispute", reviewByUtc: "2020-01-01T00:00:00Z", scopes: [scope] });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    return reply.body;
  };
  beforeEach(() => database.db.run(
    `truncate support.support_tickets, support.support_audit_events, booking.checkout_sessions, booking.webhook_inbox, consumer.customers,
       retention.legal_holds, retention.retention_deletion_receipts, retention.retention_operational_cases cascade`));

  const ticket = async (closedAt: Date | null, options: { bookingReference?: string; subject?: string } = {}) => {
    const { db } = database;
    const opened = ago(3000);
    const id = await createTicket(db, opened, {
      customerSubject: options.subject ?? null, contactName: "Gale", contactEmail: "gale@example.com", category: "General",
      bookingReference: options.bookingReference ?? null, message: "Hello",
    });
    await reply(db, opened, id, "Support", "agent", "Hi");
    if (closedAt) await closeTicket(db, closedAt, id, "agent");
    return id;
  };
  const checkout = async (status: string, updatedAt: Date, customerId: string = randomUUID(), componentStatus = "OfferSelected") => {
    const id = randomUUID();
    await database.db.run(
      `insert into booking.checkout_sessions (id, customer_id, trip_id, status, customer_locale, notification_time_zone_id, created_at, updated_at, expires_at)
       values ($1, $2, $2, $3, 'en-AU', 'Australia/Sydney', $4, $4, $4)`, [id, customerId, status, updatedAt]);
    await database.db.run(
      `insert into booking.component_bookings (id, product, offer_id, provider_binding, status, created_at, updated_at, checkout_session_id, current_version_number)
       values ($1, 'Hotel', 'off', 'LiteAPI:off', $2, $3, $3, $4, 0)`, [randomUUID(), componentStatus, updatedAt, id]);
    return customerId;
  };
  const customer = async (closedAt: Date | null, subject: string = randomUUID()) => {
    const id = randomUUID();
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at, closed_at)
       values ($1, $2, $3, 'fr-FR', 'EUR', $4, 'x', $4, $4, $5)`, [id, subject, closedAt ? "Closed" : "Active", ago(3000), closedAt]);
    return id;
  };

  it("follows the approved schedule", () => {
    expect(Object.fromEntries(Object.entries(policies).map(([name, policy]) => [name, policy.period]))).toEqual({
      OrganiserMessages: "30 days", BookingRelatedSupportTicket: "7 years", GeneralSupportTicket: "2 years", SupportAttachment: "90 days", SecurityAuditRecord: "2 years",
      WebhookPayloadBody: "90 days", NotificationRenderedContent: "90 days", AbandonedCheckoutState: "30 days", CanonicalBookingEvidence: "7 years",
      SuccessfulSupplierPayload: "90 days", ExceptionalSupplierPayload: "1 year", TravellerSensitiveFieldMinimisation: "90 days", CustomerAccountClosure: "90 days", PayoutRecipient: "90 days", ArrivalNotes: "7 days", StayRequests: "7 days", GuestNames: "90 days", AddOnCodes: "30 days", FlightRequests: "7 days", MembershipNumbers: "90 days",
    });
  });

  it("deletes old closed tickets whole, booking tickets later, and open ones never", async () => {
    await ticket(ago(731));
    const kept = [await ticket(ago(729)), await ticket(null), await ticket(ago(2500), { bookingReference: "RZPNX8" })];
    await ticket(ago(2558), { bookingReference: "RZPNX8" });
    await sweep();
    const left = await database.db.query<{ id: string }>("select id from support.support_tickets");
    expect(left.map((row) => row.id).sort()).toEqual(kept.sort());
    expect(await receipts()).toEqual(expect.arrayContaining([
      { record_class: "GeneralSupportTicket", action: "Delete", success_count: 1, failure_count: 0 },
      { record_class: "BookingRelatedSupportTicket", action: "Delete", success_count: 1, failure_count: 0 }]));
    const before = await receipts();
    await sweep();
    expect(await receipts()).toEqual(before);
  });

  it.each(["GeneralSupportTicket", "SupportAttachment", "SecurityAuditRecord"])("keeps a ticket under a %s hold until it is released", async (recordClass) => {
    const id = await ticket(ago(800));
    await hold({ recordClass, supportTicketId: randomUUID() });
    const { id: holdId } = await hold({ recordClass, supportTicketId: id });
    await sweep();
    expect(await count("support.support_tickets")).toBe(1);
    const events = await database.db.query<{ legal_hold_id: string }>(
      "select legal_hold_id from retention.legal_hold_audit_events where event_type = 'GuardCheckHeld' and detail like '%' || $1 || '%'", [id]);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.legal_hold_id === holdId)).toBe(true);
    await officer().send("POST", `/retention/legal-holds/${holdId}/release`, { releaseReason: "Settled" });
    await sweep();
    expect(await count("support.support_tickets")).toBe(0);
  });

  it("deletes files 90 days after their ticket closed, from storage too", async () => {
    files.kept.clear();
    const withFile = async (closedAt: Date | null) => {
      const id = await ticket(null, { subject: "sender" });
      const { id: messageId } = (await database.db.one<{ id: string }>("select id from support.support_ticket_messages where ticket_id = $1 and sequence_number = 1", [id]))!;
      const outcome = await addAttachment({ db: database.db, now: () => ago(3000), files }, id, messageId, "sender", "a.pdf", samples["pdf"]!);
      if (closedAt) await closeTicket(database.db, closedAt, id, "agent");
      return { ticketId: id, fileId: "added" in outcome ? outcome.added.id : "" };
    };
    await withFile(ago(91));
    const held = await withFile(ago(91));
    await hold({ recordClass: "GeneralSupportTicket", supportTicketId: held.ticketId });
    const kept = [held.fileId, (await withFile(ago(89))).fileId, (await withFile(null)).fileId].sort();
    files.isBroken = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await sweep();
    expect(await count("support.support_attachments")).toBe(4);
    errors.mockRestore();
    files.isBroken = false;
    await sweep();
    expect((await database.db.query<{ id: string }>("select id from support.support_attachments")).map(({ id }) => id).sort()).toEqual(kept);
    expect([...files.kept.keys()].map((key) => key.split("/").at(-1)).sort()).toEqual(kept);
    expect(await count("support.support_tickets")).toBe(4);
  });

  it("deletes old audit events, reaching past held ones", async () => {
    const held = await ticket(null);
    await hold({ recordClass: "SecurityAuditRecord", supportTicketId: held });
    for (const days of [800, 700]) {
      await database.db.run("insert into support.support_audit_events (id, event_type, detail, created_at) values ($1, 'GuestLinkAuthenticationFailed', 'x', $2)",
        [randomUUID(), ago(days)]);
    }
    await sweep();
    const left = await database.db.query<{ ticket_id: string | null }>("select ticket_id from support.support_audit_events order by created_at");
    expect(left).toEqual([{ ticket_id: held }, { ticket_id: null }]);
  });

  it("deletes abandoned checkouts but not ones where payment began", async () => {
    await checkout("AwaitingAcceptance", ago(31));
    await checkout("ReadyForPayment", ago(31));
    await checkout("AwaitingAcceptance", ago(29));
    await checkout("PaymentPending", ago(400));
    await hold({ recordClass: "AbandonedCheckoutState", customerId: await checkout("AwaitingAcceptance", ago(90)) });
    await sweep();
    expect(await count("booking.checkout_sessions")).toBe(3);
    expect(await count("booking.component_bookings")).toBe(3);
  });

  it("keeps an abandoned checkout while something on one of its bookings is held", async () => {
    const { db } = database;
    await checkout("ReadyForPayment", ago(31));
    await checkout("ReadyForPayment", ago(31));
    const [booking] = await db.query<{ id: string }>("select id from booking.component_bookings limit 1");
    await db.run(
      `insert into booking.stay_requests (id, component_booking_id, request_key, room_number, protected_request, status, created_at, stay_ends_on)
       values ($1, $2, 'k', 1, 'x', 'Requested', $3, '2031-01-01')`, [randomUUID(), booking!.id, ago(31)]);
    const { id } = await hold({ recordClass: "StayRequests", componentBookingId: booking!.id });
    await sweep();
    expect([await count("booking.checkout_sessions"), await count("booking.stay_requests")]).toEqual([1, 1]);
    expect(await db.query("select detail from retention.legal_hold_audit_events where event_type = 'GuardCheckHeld'")).toEqual([{ detail: `Guard check found a held StayRequests record (${booking!.id}).` }]);
    await officer().send("POST", `/retention/legal-holds/${id}/release`, { releaseReason: "Settled" });
    await sweep();
    expect([await count("booking.checkout_sessions"), await count("booking.stay_requests")]).toEqual([0, 0]);
  });

  it("empties old webhook bodies", async () => {
    for (const [event, status, completed] of [["a", "Completed", ago(91)], ["b", "Completed", ago(89)], ["c", "Failed", null]] as const) {
      await database.db.run(
        `insert into booking.webhook_inbox (id, provider, environment, event_id, event_name, raw_body, payload_hash, sandbox, correlation_id, status, attempts, received_at, completed_at)
         values ($1, 'LiteAPI', 'Sandbox', $2, 'x', '{}', 'h', true, 'c', $3, 1, $4, $5)`, [randomUUID(), event, status, ago(200), completed]);
    }
    await sweep();
    expect(await database.db.query("select event_id, raw_body from booking.webhook_inbox order by event_id"))
      .toEqual([{ event_id: "a", raw_body: "" }, { event_id: "b", raw_body: "{}" }, { event_id: "c", raw_body: "{}" }]);
  });

  it("minimises closed accounts that have no bookings or tickets", async () => {
    const minimised = await customer(ago(91));
    await customer(ago(89));
    await customer(null);
    await checkout("Completed", ago(500), await customer(ago(91)), "Confirmed");
    await customer(ago(91), "has-ticket");
    await ticket(null, { subject: "has-ticket" });
    await sweep();
    const reset = await database.db.query<{ id: string }>("select id from consumer.customers where preferred_locale = 'en-AU' and display_currency = 'AUD'");
    expect(reset).toEqual([{ id: minimised }]);
    expect(await receipts()).toContainEqual({ record_class: "CustomerAccountClosure", action: "DeIdentify", success_count: 1, failure_count: 0 });
  });

  it("reports what it could not delete once, and carries on", async () => {
    const { db } = database;
    await ticket(ago(800));
    await checkout("AwaitingAcceptance", ago(31));
    await db.run(`create function support.stop() returns trigger language plpgsql as $$ begin raise exception 'stop'; end $$;
      create trigger stop before delete on support.support_tickets for each row execute function support.stop()`);
    try {
      await sweep();
      await sweep();
    } finally {
      await db.run("drop trigger stop on support.support_tickets; drop function support.stop()");
    }
    expect(await count("support.support_ticket_messages")).toBe(3);
    expect(await count("booking.checkout_sessions")).toBe(0);
    expect(await count("retention.retention_operational_cases")).toBe(1);
    expect(await receipts()).toContainEqual({ record_class: "GeneralSupportTicket", action: "Delete", success_count: 0, failure_count: 1 });
  });

  describe("legal holds", () => {
    const scope = { recordClass: "GeneralSupportTicket", supportTicketId: randomUUID() };
    const body = { matterReference: "M-1", reason: "Dispute", reviewByUtc: "2031-01-01T00:00:00Z", scopes: [scope] };

    it("belong to legal hold officers", async () => {
      const api = testClient(database.db);
      for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", `/${randomUUID()}`], ["POST", `/${randomUUID()}/release`]] as const) {
        expect((await api.send(method, `/retention/legal-holds${path}`)).status).toBe(401);
        expect((await api.as("agent", ["support-agent"]).send(method, `/retention/legal-holds${path}`)).status).toBe(403);
      }
    });

    it("are placed, listed and released once, with a history", async () => {
      const placed = await officer().send("POST", "/retention/legal-holds", body);
      expect(placed.headers.get("location")).toBe(`/api/v1/retention/legal-holds/${placed.body.id}`);
      expect(placed.body).toEqual({
        id: expect.any(String), matterReference: "M-1", reason: "Dispute", authorizedOwnerSubject: "officer-1", createdAtUtc: now.toISOString(),
        reviewByUtc: "2031-01-01T00:00:00.000Z", releasedAtUtc: null, releasedBySubject: null, releaseReason: null, isActive: true,
        scopes: [{ id: expect.any(String), ...scope, customerId: null, componentBookingId: null }],
      });
      const path = `/retention/legal-holds/${placed.body.id}`;
      expect((await officer().send("GET", path)).body).toEqual(placed.body);
      expect((await officer().send("POST", `${path}/release`, { releaseReason: " " })).body.code).toBe("legal_hold_release_reason_required");
      for (const releaseReason of ["Settled", "Again"]) {
        expect((await officer().send("POST", `${path}/release`, { releaseReason })).body).toMatchObject({ isActive: false, releaseReason: "Settled" });
      }
      expect((await officer().send("GET", "/retention/legal-holds?active=true")).body).toEqual([]);
      expect((await officer().send("GET", "/retention/legal-holds?active=false")).body).toHaveLength(1);
      const history = await database.db.query("select event_type, actor_subject from retention.legal_hold_audit_events order by event_type");
      expect(history).toEqual([{ event_type: "HoldOpened", actor_subject: "officer-1" }, { event_type: "HoldReleased", actor_subject: "officer-1" }]);
      expect((await officer().send("POST", `/retention/legal-holds/${randomUUID()}/release`, { releaseReason: "x" })).body.code).toBe("legal_hold_not_found");
    });

    it.each([
      [{ matterReference: "" }, "legal_hold_matter_reference_required"], [{ reason: " " }, "legal_hold_reason_required"], [{ scopes: [] }, "legal_hold_scope_required"],
      [{ scopes: [{ ...scope, recordClass: "Everything" }] }, "legal_hold_scope_record_class_invalid"],
      [{ scopes: [{ recordClass: "GeneralSupportTicket" }] }, "legal_hold_scope_subject_invalid"],
      [{ scopes: [{ ...scope, customerId: randomUUID() }] }, "legal_hold_scope_subject_invalid"],
      [{ scopes: [{ recordClass: "GeneralSupportTicket", customerId: randomUUID() }] }, "legal_hold_scope_subject_kind_mismatch"],
    ])("refuse %j", async (change, code) => {
      const reply = await officer().send("POST", "/retention/legal-holds", { ...body, ...change });
      expect([reply.status, reply.body.code]).toEqual([400, code]);
    });

    it("may name any subject for records nothing deletes yet", async () => {
      await hold({ recordClass: "CanonicalBookingEvidence", customerId: randomUUID() });
    });
  });
});
