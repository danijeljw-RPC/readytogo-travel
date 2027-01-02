import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { safeAirlineUrl } from "../src/booking/airline-links.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error", "log"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const area = "/staff/suppliers/airline-links";

describe("airlines' own pages", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const { booking: standard } = JSON.parse(recording("flight-booking")).data[0];
  const [out] = standard.journey.segments;
  beforeEach(async () => {
    await database.db.run("truncate booking.airline_links, booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
  });

  const staff = async (path: string, form?: Record<string, string>, roles = ["supplier-manager"]) => {
    const site = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff-1", email: "s@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const response = await site.request(path, form ? { method: "POST", body: new URLSearchParams(form), headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } } : {});
    return { status: response.status, text: await response.text() };
  };
  const save = async (airline: string, change: Record<string, string> = {}, isNew = true, roles?: string[]) => {
    const host = `${airline.toLowerCase()}.example`;
    return staff(`${area}/${isNew ? "new" : airline}`, {
      form: randomUUID(), seen: "0", to: "shown", airline, name: `Airline ${airline}`, website: host, checkInUrl: `https://www.${host}/check-in`, manageUrl: `https://${host}/my/booking`,
      evidence: "Linked from the front page", verifiedOn: "2026-12-20", ...change,
    }, roles);
  };
  const answer = async (change: object) => {
    app.supplier.reply("GET /v3.0/flights/bookings/flight-booking-1", { data: [{ booking: { ...standard, status: "CONFIRMED", ...change } }] });
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  const flown = (operatingCode: string | undefined, change: object = {}) => ({ segments: [{ ...out, carrier: { ...out.carrier, operatingCode }, ...change }] });
  const book = async (change: object = {}) => {
    checkout = await app.acceptOffer(false);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    await answer(change);
  };
  const ticket = () => app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/ticket`);
  const urls = async () => { const { checkIns, airlineReferences } = await ticket(); return [checkIns.map(({ url }: any) => url), airlineReferences.map(({ manageUrl }: any) => manageUrl)]; };

  it("lead to who flies for checking in, and to who gave the reference for the booking", async () => {
    for (const airline of ["JQ", "QF"]) expect((await save(airline)).status).toBe(303);
    await book({ journey: flown("QF") });
    expect(await ticket()).toMatchObject({
      checkIns: [{ flight: "JQ613", origin: "SYD", destination: "AVV", departure: "2027-02-11T21:45:00+11:00", airline: "QF", airlineName: "Airline QF", url: "https://www.qf.example/check-in" }],
      airlineReferences: [{ airline: "JQ", reference: "AB12CD", airlineName: "Airline JQ", manageUrl: "https://jq.example/my/booking" }],
    });
  });

  it("are missing where nobody knows who flies, or what the airline's page is", async () => {
    await save("JQ", { manageUrl: "" });
    await book({ journey: flown(undefined) });
    expect((await ticket()).checkIns).toMatchObject([{ flight: "JQ613", airline: null, airlineName: null, url: null }]);
    await answer({ journey: flown("XX") });
    expect((await ticket()).checkIns).toMatchObject([{ airline: "XX", airlineName: null, url: null }]);
    await answer({ journey: flown("JQ") });
    expect(await urls()).toEqual([["https://www.jq.example/check-in"], [null]]);
  });

  it("follow what the airline changes, without an email when only who flies it is new", async () => {
    for (const airline of ["JQ", "QF"]) await save(airline);
    await book();
    app.advance(20);
    const sent: string[] = [];
    const deliver = () => deliverCustomerMessages({ ...app.services, sendCustomerMessage: async ({ template }) => { sent.push(template); return { sent: true, reference: "x" }; } });
    await deliver();
    await answer({ journey: flown("QF") });
    app.advance(60);
    await deliver();
    expect([await urls(), sent, (await ticket()).changes]).toEqual([[["https://www.qf.example/check-in"], ["https://jq.example/my/booking"]], ["booking-confirmed-v1"], []]);
    // Once it has left there is nothing to check in for, and a booking that the airline ended opens nothing.
    await answer({ journey: flown("QF", { departureTime: "2026-12-28T12:00:00", arrivalTime: "2026-12-28T13:30:00" }) });
    expect(await urls()).toEqual([[], [null]]);
    await answer({ status: "CANCELLED" });
    expect(await urls()).toEqual([[], []]);
  });

  it("are only ever the airline's own, with nothing added", () => {
    expect(safeAirlineUrl("https://WWW.Air.example/Check-In", "air.example")).toBe("https://www.air.example/Check-In");
    expect(safeAirlineUrl("https://air.example", "air.example")).toBe("https://air.example/");
    for (const url of [
      "http://air.example/a", "javascript:alert(1)", "//air.example/a", "https://air.example@evil.example/a", "https://user:x@air.example/a", "https://air.example:8443/a", "https://evil.example/air.example",
      "https://notair.example/a", "https://air.example.evil.example/a", "https://air.example/go?to=https://evil.example", "https://air.example/a?pnr=AB12CD", "https://air.example/a?", "https://air.example/a#b",
      "https://air.example/r/https://evil.example", "https://air.example/r/https%3A%2F%2Fevil.example", "https://air.example//evil.example", "https://air.example\\@evil.example", "https://аir.example/a", "https://air.example/a b", "",
    ]) expect(safeAirlineUrl(url, "air.example"), url).toBeNull();
    for (const website of ["localhost", "127.0.0.1", "xn--ir-6kc.example", "air.example/", "-a.example"]) expect(safeAirlineUrl(`https://${website}/a`, website), website).toBeNull();
  });

  it("are recorded by staff who look after suppliers, and keep their past", async () => {
    expect((await staff(area, undefined, ["support-agent"])).status).toBe(403);
    expect((await save("JQ", {}, true, ["support-agent"])).status).toBe(403);
    expect((await staff("/staff/suppliers")).text).toContain(area);
    for (const [change, message] of [
      [{ airline: "J" }, "two-character code"], [{ website: "https://jq.example" }, "airline&#39;s domain, such as"], [{ checkInUrl: "https://evil.example/a" }, "start with https://"], [{ checkInUrl: "", manageUrl: "" }, "at least one address"],
      [{ evidence: "" }, "where you found them"], [{ verifiedOn: "2026-12-29" }, "today at the latest"], [{ name: "" }, "Enter a name"],
    ] as const) {
      const { status, text } = await save("JQ", change);
      expect([status, text.includes(message)], message).toEqual([400, true]);
    }
    // A refused form comes back as it was sent.
    const selected = /<option value="shown" selected>/;
    expect((await save("JQ", { name: "" })).text).toMatch(selected);
    expect((await save("JQ", { name: "", to: "hidden" })).text).not.toMatch(selected);
    const form = randomUUID();
    for (const _ of [1, 2]) expect((await save("JQ", { form })).status).toBe(303);
    const { text } = await save("JQ");
    expect(text).toContain("This airline is already here.");
    const seen = String((await database.db.one<{ id: number }>("select max(id) as id from booking.airline_links"))!.id);
    expect((await save("JQ", { seen: "0" }, false)).status).toBe(409);
    expect((await save("JQ", { seen, to: "hidden", name: "" }, false)).text).not.toMatch(selected);
    expect((await staff(`${area}/JQ`)).text).toMatch(selected);
    expect((await save("JQ", { seen, to: "hidden" }, false)).status).toBe(303);
    expect((await staff(area)).text).toContain("Not shown");
    expect((await staff(`${area}/JQ`)).text.match(/Linked from the front page/g)!.length).toBe(3);
    expect((await staff(`${area}/ZZ`)).status).toBe(404);
    await book();
    expect(await urls()).toEqual([[null], [null]]);
    await expect(database.db.run("update booking.airline_links set is_shown = true")).rejects.toThrow();
    for (const url of ["http://jq.example/a", "https://jq.example/a?b=c", "https://u@jq.example/a"]) {
      await expect(database.db.run(`insert into booking.airline_links (request_id, airline_code, airline_name, website, check_in_url, is_shown, evidence, verified_on, created_by, created_at)
        values ($1, 'JQ', 'x', 'jq.example', $2, true, 'x', '2026-12-20', 'x', now())`, [randomUUID(), url]), url).rejects.toThrow("check_in_url");
    }
    // Neither the reference nor the address is logged.
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toMatch(/AB12CD|jq\.example/);
  });
});
