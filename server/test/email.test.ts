import { describe, expect, it, vi } from "vitest";
import type { CustomerMessage } from "../src/booking/customer-messages.ts";
import { bookingCancelledEmail, bookingConfirmedEmail, bookingChangeEmail, bookingFailedEmail, bookingPendingEmail, type Booked, customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderHtml, renderText } from "../src/email/layout.ts";
import { passwordCodeEmail, supportEmail, supportSender, twoStepOnEmail } from "../src/email/messages.ts";
import { emailSender } from "../src/email/send.ts";
import { deliverSupportMessages, type SupportTemplate } from "../src/support/notifications.ts";
import { reply } from "../src/support/tickets.ts";
import { mailbox } from "./accounts.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";

const errors = vi.spyOn(console, "error").mockImplementation(() => {});
const site = "https://api.example.com";

it("words the two-step notice for customers as well as staff", () => {
  expect(renderText(twoStepOnEmail("sam@example.co"))).not.toMatch(/staff|team/i);
});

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

  it("shows them in the local demo, which sends nothing", async () => {
    const send = vi.fn(async () => ({ messageId: "id-1" }));
    expect(await emailSender({ send } as unknown as SendEmail, { isDemo: true })(passwordCodeEmail("a@example.com", "1"))).toMatchObject({ sent: true });
  });
});

describe("the messages", () => {
  it("escape what people typed", () => {
    const email: Email = { to: "a@b.co", subject: "S", paragraphs: ["Hi <b>Sam</b>"], button: { label: "Open", url: `${site}/?a="><script>` } };
    expect(renderHtml(email)).toContain("Hi &lt;b&gt;Sam&lt;/b&gt;");
    expect(renderHtml(email)).not.toContain("<script>");
    expect(renderText(email)).toContain("Hi <b>Sam</b>");
  });

  it("carry the company's details and any facts in both forms", () => {
    const email: Email = { to: "a@b.co", subject: "S", paragraphs: ["P"], facts: [{ label: "Flights", value: ["A <1>", "B"] }, { label: "Total paid", value: "AUD 1.00" }] };
    for (const text of [renderHtml(email), renderText(email)]) {
      for (const part of ["RePass Cloud Pty Ltd", "ABN 74 642 243 801", "ACN 642 243 801", "support@readytogo.travel", "Total paid"]) expect(text).toContain(part);
    }
    expect(renderHtml(email)).toContain("A &lt;1&gt;");
    expect(renderText(email)).toContain("Flights: A <1>\n  B\nTotal paid: AUD 1.00");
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

  const booked: Booked = {
    product: "Flight", detail: "ZZ0605 SYD to MEL, 11 Feb 2027 08:10. Basic fare. Non-refundable.", amount: 119.36, currency: "AUD",
    paymentStatus: "Captured", isCollected: true, travellers: ["Marlowe Pemberton"], refundPaid: null, hasArrivalNotes: false, trip: null,
  };

  it("say what changed in a booking, even without its times", () => {
    const moved = bookingChangeEmail("a@b.co", booked, { flags: ["schedule"], diff: [] });
    expect(moved).toMatchObject({ subject: "Your flight has changed", paragraphs: ["The flight times have changed."] });
    expect(renderText(moved)).not.toMatch(/Before|Now/);
    const status = { path: "status", changeType: "replaced" as const, oldValue: "Confirmed", newValue: "Cancelled" };
    expect(bookingChangeEmail("a@b.co", booked, { flags: ["status"], diff: [status] }).subject).toBe("The airline has cancelled your booking");
  });

  it("name the trip as it stands now, without repeating its conditions", () => {
    const flights = [{
      identity: "1", marketingCarrier: "ZZ", flightNumber: "0605", origin: "SYD", destination: "MEL",
      scheduledDeparture: "2027-02-11T09:10:00+11:00", scheduledArrival: "2027-02-11T10:40:00+11:00",
    }];
    const unpaid = bookingFailedEmail("a@b.co", { ...booked, isCollected: false });
    expect(unpaid.paragraphs).toContain("You have not been charged.");
    expect(JSON.stringify(unpaid)).not.toMatch(/refund/i);
    expect(bookingFailedEmail("a@b.co", booked).paragraphs).toContain("You are owed a refund of the full amount.");
    // A payment that was refused, or that nobody can tell about, is never called a refund that is owed.
    const refused = bookingFailedEmail("a@b.co", { ...booked, paymentStatus: "Failed" });
    expect(refused.paragraphs).toContain("You have not been charged.");
    expect(JSON.stringify(refused)).not.toMatch(/refund/i);
    expect(bookingFailedEmail("a@b.co", { ...booked, paymentStatus: "ActionRequired" })).toMatchObject({ paragraphs: expect.arrayContaining(["You have not been charged."]), facts: refused.facts });
    const unclear = bookingFailedEmail("a@b.co", { ...booked, paymentStatus: "OutcomeUnknown" });
    expect(unclear.paragraphs).toContain("We are checking your payment. If it was taken, you will get a refund of the full amount.");
    expect(JSON.stringify(unclear)).not.toContain("owed");
    expect(bookingPendingEmail("a@b.co", { ...booked, isCollected: false }).paragraphs).toContain("Your booking is not confirmed yet.");
    expect(JSON.stringify(bookingConfirmedEmail("a@b.co", { ...booked, isCollected: false }))).not.toContain("Total paid");
    expect(bookingFailedEmail("a@b.co", booked).facts).toContainEqual({ label: "You booked", value: ["ZZ0605 SYD to MEL, 11 Feb 2027 08:10"] });
    expect(bookingFailedEmail("a@b.co", { ...booked, trip: { confirmation: null, hotel: null, flights } }).facts)
      .toContainEqual({ label: "You booked", value: ["ZZ0605, SYD to MEL, 11 Feb 2027 09:10 to 10:40"] });
  });

  it("say once what a stay includes", () => {
    const conditions = (inclusions: string[], detail: string) => bookingConfirmedEmail("a@b.co", {
      ...booked, product: "Hotel", detail: `Harbour View, Queen Room, 11 Feb 2027 to 13 Feb 2027. ${detail}`,
      trip: { confirmation: "HV1", flights: [], hotel: {
        propertyName: "Harbour View", checkIn: "2027-02-11", checkOut: "2027-02-13", room: "Queen Room", inclusions, cancellationPolicy: "Non-refundable",
      } },
    }).facts!.find(({ label }) => label === "Conditions")?.value;
    expect(conditions(["Breakfast Included"], "Breakfast included. Non-refundable.")).toBe("Non-refundable.");
    // What was chosen stays when the hotel says something else, or nothing.
    expect(conditions(["Room Only"], "Breakfast included. Non-refundable.")).toBe("Breakfast included. Non-refundable.");
    expect(conditions([], "Breakfast included. Non-refundable.")).toBe("Breakfast included. Non-refundable.");
  });

  it("never promise more about a refund than we know", () => {
    const text = (change: object) => renderText(bookingCancelledEmail("a@b.co", booked, {
      requestedAt: "2026-12-28T08:00:00Z", acceptedAt: null, refundAmount: 50, cancellationFee: null, currency: "AUD", isEstimate: false, ...change,
    }));
    expect(text({ isEstimate: true })).toContain("Estimated refund requested: AUD 50.00");
    expect(text({ refundAmount: null })).toContain("has not told us the refund amount yet");
  });
});

describe("messages from the queues", () => {
  const database = useDatabase();

  it("tell a guest about our reply", async () => {
    const mail = mailbox();
    const services = { ...testServices(database.db), support: { linkKeys: ["k"] as const, send: supportSender(mail.sendEmail, site) } };
    const { body } = await testClient(database.db).send("POST", "/support/tickets",
      { contactName: "Gale", contactEmail: "gale@b.co", category: "General", message: "Hello" });
    await reply(database.db, new Date(), body.id, "Support", "agent-1", "Hi Gale");
    await deliverSupportMessages(services);
    expect(mail.emails.map((email) => email.subject).sort()).toEqual(["We have replied to your request", "We have your request"]);
    const token = mail.emails.find((email) => email.button)!.button!.url.split("#")[1];
    expect((await testClient(database.db, services).send("GET", "/support/guest/ticket", undefined, { authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it("ask staff when a customer has no address", async () => {
    const app = startJourney(database.db);
    await app.acceptOffer(true);
    const { id: customerId } = (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [app.subject]))!;
    const mail = mailbox();
    expect(await customerMessageSender(mail.sendEmail, database.db, "https://app.example.test/esims/mine")({ customerId, template: "account-closed-v1" } as CustomerMessage))
      .toMatchObject({ sent: false, retryable: false, errorCode: "customer_email_unavailable" });
    expect(mail.emails).toEqual([]);
  });
});
