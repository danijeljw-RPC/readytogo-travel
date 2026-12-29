import { beforeEach, describe, expect, it } from "vitest";
import { openCase } from "../src/booking/cases.ts";
import { renderText } from "../src/email/layout.ts";
import { alertSender } from "../src/email/messages.ts";
import type { SendResult } from "../src/lib/queue.ts";
import { alertStaff } from "../src/support/alerts.ts";
import { mailbox } from "./accounts.ts";
import { testClient, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";

describe("alerts to the support mailbox", () => {
  const database = useDatabase();
  let mail: ReturnType<typeof mailbox>;
  beforeEach(async () => {
    mail = mailbox();
    await database.db.run("truncate support.support_tickets, booking.operational_cases, booking.checkout_sessions, booking.supplier_prebooks cascade");
  });
  const alert = (send = mail.sendEmail) =>
    alertStaff({ db: database.db, now: () => new Date(), sendAlert: alertSender(send, "https://admin.example.test") });
  const ticket = (category = "General") => testClient(database.db).send("POST", "/support/tickets",
    { contactName: "Gale Guest", contactEmail: "gale@b.co", category, bookingReference: "RZPNX8", message: "Where is my booking?" });
  const problem = (key: string) => openCase(database.db, new Date(),
    { scope: "test", key: [key], componentId: null, category: "Reconciliation", reason: "supplier_retrieval_retry_exhausted" });

  it("name a new request once, without customer details", async () => {
    await ticket("TravelWithin24Hours");
    for (const _ of [1, 2]) await alert();
    expect(mail.emails).toMatchObject([{
      to: "support@readytogo.travel", subject: "1 new support request", button: { url: "https://admin.example.test/staff/support" },
    }]);
    const text = renderText(mail.emails[0]!);
    expect(text).toContain("Travel within 24 hours (urgent)");
    expect(text).not.toMatch(/Gale|gale@b\.co|RZPNX8|Where is/);
  });

  it("put everything new into one email", async () => {
    for (const category of ["General", "General", "TravellerSafety"]) await ticket(category);
    for (const key of ["a", "b"]) await problem(key);
    await alert();
    expect(mail.emails).toMatchObject([{ subject: "3 new support requests and 2 new problem cases", button: { url: "https://admin.example.test/" } }]);
    expect(renderText(mail.emails[0]!)).toContain("Support requests: Traveller safety (urgent)\n  2 × General");
    await problem("c");
    await alert();
    expect(mail.emails[1]).toMatchObject({ subject: "1 new problem case", button: { url: "https://admin.example.test/staff/problem-cases" } });
  });

  it("cover a booking that failed after payment", async () => {
    const app = startJourney(database.db);
    const page = await app.openPayment(await app.acceptOffer(true));
    app.supplier.reply("POST /v3.0/rates/book", { error: { code: 2001, description: "sold out" } }, 400);
    await app.ok("POST", `${page}/complete`);
    await alert();
    expect(renderText(mail.emails[0]!)).toContain("Refund required");
    expect(renderText(mail.emails[0]!)).not.toContain("Pemberton");
  });

  it("wait for the next minute when one cannot be sent, and go out once when runs overlap", async () => {
    await ticket();
    await expect(alert(async (): Promise<SendResult & { sent: true }> => ({ sent: false, retryable: true, errorCode: "x" }) as never)).rejects.toThrow();
    await alertStaff({ db: database.db, now: () => new Date(), sendAlert: null });
    await Promise.all([alert(), alert(), alert()]);
    expect(mail.emails).toHaveLength(1);
  });
});
