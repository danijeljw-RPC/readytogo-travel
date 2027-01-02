import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderText } from "../src/email/layout.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error", "log"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const wanted = {
  name: "Nuitée flight support", email: "flights@desk.example", soonEmail: "soon@desk.example", travellingEmail: "trip@desk.example", urgentEmail: "urgent@desk.example", urgentPhone: "+61 2 5550 0100",
  hours: "24 hours, every day", languages: "English", feeAmount: "25", feeCurrency: "eur", escalation: "Flight support lead", evidence: "Contract, section 4", verifiedOn: "2026-12-20",
};
const minutesADay = 24 * 60;

describe("the supplier's own desk", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const { booking: standard } = JSON.parse(recording("flight-booking")).data[0];
  beforeEach(async () => {
    await database.db.run("truncate booking.service_desks, booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
  });

  const staff = async (path: string, form?: Record<string, string>, roles = ["supplier-manager"]) => {
    const site = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff-1", email: "s@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const response = await site.request(path, form ? { method: "POST", body: new URLSearchParams(form), headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } } : {});
    return { status: response.status, text: await response.text() };
  };
  const seen = async () => String((await database.db.one<{ id: number }>("select coalesce(max(id), 0) as id from booking.service_desks"))!.id);
  const save = async (change: Record<string, string> = {}, environment = "sandbox", roles?: string[]) =>
    staff(`/staff/suppliers/${environment}/desk`, { ...wanted, form: randomUUID(), seen: await seen(), to: "shown", ...change }, roles);

  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  const book = async (isHotel = false) => {
    checkout = await app.acceptOffer(isHotel);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    if (isHotel) return;
    app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1", { data: [{ booking: { ...standard, status: "CONFIRMED" } }] });
    await check();
  };
  const path = () => `/checkouts/${checkout.id}/components/${checkout.componentId}/service-desk`;
  const shown = () => app.ok("GET", path());
  const turn = (topic: string, channel = "Email") => app.send("POST", `${path()}/contacts`, { topic, channel });
  const until = (moment: string) => app.advance((Date.parse(moment) - app.services.now().getTime()) / 60_000);

  it("is shown for a booked flight once staff have recorded it", async () => {
    await book();
    expect(await shown()).toEqual({ desk: null, contacts: [] });
    expect((await turn("Dates")).body.code).toBe("service_desk_not_available");
    expect((await save()).status).toBe(303);
    const { desk } = await shown();
    expect(desk).toMatchObject({
      name: "Nuitée flight support", hours: "24 hours, every day", languages: "English", fee: { amount: 25, currency: "EUR" }, bookingId: "flight-booking-1", bookingReference: "TESTREF",
      airlineReferences: [{ airline: "JQ", reference: "AB12CD" }],
    });
    expect(desk.topics.map(({ topic, hasFee }: { topic: string; hasFee: boolean }) => [topic, hasFee])).toEqual([
      ["Dates", true], ["Name", true], ["Cabin", true], ["OneTraveller", true], ["Cancellation", true], ["AirlineChange", false], ["Assistance", false], ["Other", false]]);
    expect(JSON.stringify(desk)).not.toMatch(/escalation|lead|Contract|Pemberton/);
    expect((await save({ to: "hidden" })).status).toBe(303);
    expect((await shown()).desk).toBeNull();
  });

  it("is not there for a stay, or a record of the other environment", async () => {
    await save({}, "production");
    await book();
    expect((await shown()).desk).toBeNull();
    await save();
    await book(true);
    expect((await shown()).desk).toBeNull();
  });

  it("has other ways in as the flight nears, and none after the trip", async () => {
    await save();
    await book();
    const emails = async () => Object.fromEntries((await shown()).desk.topics.map(({ topic, email, phone }: Record<string, string>) => [topic, [email, phone]]));
    expect((await emails())["Dates"]).toEqual(["flights@desk.example", null]);
    until("2027-02-10T10:45:00Z");
    expect(await emails()).toMatchObject({ Dates: ["soon@desk.example", null], Urgent: ["urgent@desk.example", "+61255500100"] });
    until("2027-02-11T10:45:00Z");
    expect((await emails())["Other"]).toEqual(["trip@desk.example", null]);
    until("2027-02-13T10:45:00Z");
    expect((await shown()).desk).toBeNull();
  });

  it("keeps that a customer turned to it, once a day, and then checks the booking hourly", async () => {
    await save();
    await book();
    const answers = await Promise.all([turn("Dates"), turn("Dates")]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    const all = await shown();
    expect(all.contacts).toEqual([{ topic: "Dates", channel: "Email", contactedAt: app.services.now().toISOString() }]);
    const due = async () => ((await database.db.one<{ at: Date }>("select due_at as at from booking.reconciliation_work"))!.at.getTime() - app.services.now().getTime()) / 60_000;
    expect(await due()).toBe(60);
    await check();
    expect(await due()).toBe(60);
    expect((await app.get(checkout)).components[0].status).toBe("Confirmed");
    expect((await turn("Dates", "Phone")).status).toBe(409);
    expect((await turn("Urgent", "Phone")).status).toBe(409);
    expect((await turn("Nonsense")).status).toBe(400);
    app.advance(minutesADay + 1);
    await turn("Dates");
    expect((await shown()).contacts).toHaveLength(2);
    app.advance(3 * minutesADay);
    await check();
    expect(await due()).toBe(minutesADay);
    until("2027-02-11T00:00:00Z");
    expect((await turn("Urgent", "Phone")).status).toBe(200);
    expectSchema(schemas["ServiceDeskResponse"]!, [all, { desk: null, contacts: [] }, await shown(),
      { ...all, desk: { ...all.desk, fee: null, bookingReference: null } }], "service desk");
    expect((await staff(`/staff/bookings/${checkout.id}`, undefined, ["bookings-viewer", "support-agent", "owner"])).text).toMatch(/Turned to Nuitée/);
  });

  it("has the booking checked hourly also after the last departure", async () => {
    await save();
    await book();
    const due = async () => ((await database.db.one<{ at: Date | null }>("select case when status = 'Pending' then due_at end as at from booking.reconciliation_work"))!.at?.getTime() ?? NaN) - app.services.now().getTime();
    const hour = 60 * 60_000;
    until("2027-02-10T20:00:00Z");
    await check();
    until("2027-02-11T12:00:00Z");
    await check();
    expect(await due()).toBeNaN();
    expect((await turn("AirlineChange")).status).toBe(200);
    expect(await due()).toBe(hour);
    await check();
    expect(await due()).toBe(hour);
    app.advance(3 * minutesADay + 1);
    await check();
    expect(await due()).toBeNaN();
  });

  it("is still there while the supplier does not answer", async () => {
    await save();
    await book();
    app.supplier.fail("GET /v3.0/flights/bookings/flight-booking-1");
    expect((await shown()).desk).not.toBeNull();
    expect((await turn("AirlineChange")).status).toBe(200);
  });

  it("belongs to its customer, and keeps references out of addresses and logs", async () => {
    await save();
    await book();
    await turn("Name");
    const other = app.everyone.as(`other-${randomUUID()}`);
    expect((await other.send("GET", path())).status).toBe(404);
    expect((await other.send("POST", `${path()}/contacts`, { topic: "Name", channel: "Email" }, { "idempotency-key": randomUUID() })).status).toBe(404);
    expect(path()).not.toMatch(/TESTREF|AB12CD|flight-booking/);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toMatch(/AB12CD|TESTREF/);
  });

  it("stands in the confirmation", async () => {
    await save();
    await book();
    await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt", roles) values ($1, 'x', $2, true, now(), now(), '')`, [app.subject, `${app.subject}@example.com`]);
    const emails: Email[] = [];
    await deliverCustomerMessages({ ...app.services, sendCustomerMessage: customerMessageSender(async (email) => { emails.push(email); return { sent: true, reference: "x" }; }, database.db, "https://app.example.test", { environment: "Sandbox", now: app.services.now }) });
    const text = renderText(emails[0]!);
    for (const part of ["Changes to your flights: Nuitée flight support, flights@desk.example", "Urgent help at the airport: +61255500100"]) expect(text).toContain(part);
  });

  it("is recorded by those who manage suppliers, with what was agreed", async () => {
    expect((await save({}, "sandbox", ["support-agent"])).status).toBe(403);
    expect((await staff("/staff/suppliers/elsewhere/desk")).status).toBe(404);
    for (const [change, text] of [
      [{ soonEmail: "nobody" }, "Enter four email addresses."], [{ email: "a@b.co?cc=x@y.co" }, "Enter four email addresses."], [{ urgentPhone: "000" }, "with its country code"], [{ hours: " " }, "Enter the name, hours"],
      [{ feeCurrency: "" }, "Enter the fee"], [{ feeAmount: "-1" }, "Enter the fee"], [{ evidence: "" }, "Enter where this was agreed"], [{ verifiedOn: "2030-01-01" }, "cannot be in the future"],
    ] as const) {
      const answer = await save(change);
      expect([answer.status, answer.text]).toEqual([400, expect.stringContaining(text)]);
    }
    expect(await seen()).toBe("0");
    const form = randomUUID();
    for (const _ of [1, 2]) expect((await save({ form, seen: "0", feeAmount: "", feeCurrency: "", urgentPhone: "" })).status).toBe(303);
    expect((await save({ seen: "0" })).status).toBe(409);
    expect(await database.db.query("select is_shown, fee_amount, urgent_phone, escalation, created_by from booking.service_desks")).toEqual([
      { is_shown: true, fee_amount: null, urgent_phone: null, escalation: "Flight support lead", created_by: "staff-1" }]);
    expect((await staff("/staff/suppliers/sandbox/desk")).text).toContain("flights@desk.example");
    await expect(database.db.run("delete from booking.service_desks")).rejects.toThrow("append-only");
  });
});
