import { describe, expect, it, vi } from "vitest";
import type { BookingChangeMessage } from "../src/booking/change-messages.ts";
import { type Email, renderHtml, renderText } from "../src/email/layout.ts";
import { bookingChangeEmail, bookingChangeSender, passwordCodeEmail, supportEmail, supportSender } from "../src/email/messages.ts";
import { emailSender } from "../src/email/send.ts";
import { deliverSupportMessages, type SupportTemplate } from "../src/support/notifications.ts";
import { reply } from "../src/support/tickets.ts";
import { createAccount, mailbox } from "./accounts.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";

const errors = vi.spyOn(console, "error").mockImplementation(() => {});
const site = "https://api.example.com";

describe("the email sender", () => {
  const sender = (send: (message: any) => Promise<{ messageId: string }>) => emailSender({ send } as unknown as SendEmail);
  const failing = (error: unknown) => sender(async () => { throw error; })(passwordCodeEmail("sam@example.co", "12345678"));

  it("sends both forms from our own address", async () => {
    const sent: any[] = [];
    const result = await sender(async (message) => { sent.push(message); return { messageId: "id-1" }; })(passwordCodeEmail("sam@example.co", "12345678"));
    expect(result).toEqual({ sent: true, reference: "id-1" });
    expect(sent).toMatchObject([{
      to: "sam@example.co", from: { email: "no-reply@readytogo.travel", name: "Ready To Go Travel" }, replyTo: "support@readytogo.travel", subject: "Reset your password",
      text: expect.stringContaining("12345678"), html: expect.stringContaining("12345678"),
    }]);
  });

  it("tries again only when that can help, and never logs an address", async () => {
    const coded = (code: string) => Object.assign(new Error("failed for sam@example.co"), { code });
    expect(await failing(coded("E_RATE_LIMIT_EXCEEDED"))).toEqual({ sent: false, retryable: true, errorCode: "email_rate_limit_exceeded" });
    expect(await failing(coded("E_RECIPIENT_SUPPRESSED"))).toEqual({ sent: false, retryable: false, errorCode: "email_recipient_suppressed" });
    expect(await failing(new TypeError("bad"))).toMatchObject({ sent: false, retryable: true });
    expect(JSON.stringify(errors.mock.calls)).not.toContain("sam@");
  });

  it("never sends to addresses that cannot exist", async () => {
    const send = vi.fn();
    for (const to of ["a@example.com", "a@mail.example.org", "a@shop.test", "a@x.invalid"]) {
      expect(await sender(send)({ ...passwordCodeEmail(to, "1") })).toMatchObject({ sent: false, retryable: false });
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the messages", () => {
  it("escape what people typed", () => {
    const email: Email = { to: "a@b.co", subject: "S", paragraphs: ["Hi <b>Sam</b>"], button: { label: "Open", url: `${site}/?a="><script>` } };
    expect(renderHtml(email)).toContain("Hi &lt;b&gt;Sam&lt;/b&gt;");
    expect(renderHtml(email)).not.toContain("<script>");
    expect(renderText(email)).toContain("Hi <b>Sam</b>");
  });

  const support = (template: SupportTemplate, payload: object) => renderText(supportEmail({
    dedupeKey: "k", recipientEmail: "g@b.co", template, payload: { contactName: "Win at evil.example", ticketId: "t", category: "General", ...payload },
  }, site));

  it("give a guest their link, but not the name typed into the public form", () => {
    const text = support("SupportTicketAcknowledgementGuest", { isGuest: true, guestToken: "tok" });
    expect(text).toContain(`${site}/support/#tok`);
    expect(text).not.toContain("evil.example");
    expect(support("SupportTicketMessageAdded", { isGuest: true, isFromSupport: true })).toContain("Open your request with the link we emailed you");
    expect(support("SupportTicketMessageAdded", { isGuest: false, isFromSupport: true })).toContain("Sign in to Ready To Go Travel to read our reply.");
    expect(support("SupportTicketMessageAdded", { isGuest: false, isFromSupport: false })).toContain("We have your message");
  });

  it("say what changed in a booking", () => {
    const message = (flags: string[], diff: object[]) => ({ payload: { product: "Flight", flags, diff } }) as unknown as BookingChangeMessage;
    const moved = bookingChangeEmail("a@b.co", message(["schedule"], []), "Sydney to Melbourne");
    expect(moved).toMatchObject({ subject: "Your flight has changed" });
    expect(moved.paragraphs).toEqual(expect.arrayContaining(["You booked: Sydney to Melbourne", "The flight times have changed."]));
    expect(bookingChangeEmail("a@b.co", message(["status"], [{ path: "status", newValue: "Cancelled" }]), null).subject).toBe("Your booking has been cancelled");
  });
});

describe("messages from the queues", () => {
  const database = useDatabase();

  it("tell a guest about our reply", async () => {
    const mail = mailbox();
    const services = { ...testServices(database.db), support: { linkKey: "k", send: supportSender(mail.sendEmail, site) } };
    const { body } = await testClient(database.db).send("POST", "/support/tickets",
      { contactName: "Gale", contactEmail: "gale@b.co", category: "General", message: "Hello" });
    await reply(database.db, new Date(), body.id, "Support", "agent-1", "Hi Gale");
    await deliverSupportMessages(services);
    expect(mail.emails.map((email) => email.subject).sort()).toEqual(["We have replied to your request", "We have your request"]);
    const token = mail.emails.find((email) => email.button)!.button!.url.split("#")[1];
    expect((await testClient(database.db, services).send("GET", "/support/guest/ticket", undefined, { authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it("write to the address a customer signs in with", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const { id: customerId, component } = (await database.db.one<{ id: string; component: string }>(
      `select s.customer_id as id, c.id as component from booking.checkout_sessions s join booking.component_bookings c on c.checkout_session_id = s.id where s.id = $1`, [checkout.id]))!;
    const mail = mailbox();
    const send = () => bookingChangeSender(mail.sendEmail, database.db)(
      { customerId, componentBookingId: component, payload: { product: "Hotel", flags: ["room"], diff: [] } } as unknown as BookingChangeMessage);
    expect(await send()).toMatchObject({ sent: false, retryable: false, errorCode: "customer_email_unavailable" });
    const subject = await createAccount(database, "sam@b.co", "a long enough password");
    await database.db.run("update consumer.customers set subject = $2 where id = $1", [customerId, subject]);
    expect(await send()).toMatchObject({ sent: true });
    expect(mail.emails).toMatchObject([{ to: "sam@b.co", subject: "Your stay has changed", paragraphs: [expect.stringMatching(/^You booked: ./), "The room has changed.", expect.any(String)] }]);
  });
});
