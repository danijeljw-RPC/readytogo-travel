import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { addRule } from "../src/loyalty/eligibility.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const prebook = "POST /v3.0/flights/prebooks";
const number = "0012345678";

describe("a membership number", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'LoyaltyNumbers', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  /** What the supplier says about passing numbers on. */
  const says = (isSupported: boolean | undefined) => {
    const rates = JSON.parse(recording("flight-rates"));
    for (const { journeys } of rates.data) for (const { cheapestOffer } of journeys) cheapestOffer.loyaltyProgramsSupported = isSupported;
    app.supplier.reply("POST /v3.0/flights/rates", rates);
  };
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    await database.db.run("truncate loyalty.partner_rules");
    await turn(true);
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
    says(true);
  });

  const pay = async (entered: object | null = {}) => {
    await app.ok("POST", `/checkouts/${checkout.id}/payment-session`, {
      contact: { givenName: "Marlowe", familyName: "Pemberton", email: "traveller@example.com", phoneCountryCode: "61", phoneNumber: "491570156" },
      passengers: [{ travellerId: checkout.travellerId, dateOfBirth: "1990-04-12", gender: "X", nationality: "AU", title: "mr" }], returnTo: "app",
      memberships: entered ? [{ travellerId: checkout.travellerId, programmeKey: "qantas-frequent-flyer", number, mayBeSent: true, ...entered }] : null,
    });
  };
  const path = (rest: string) => `/checkouts/${checkout.id}/components/${checkout.componentId}/${rest}`;
  const outcomes = async () => (await app.ok("GET", path("memberships"))).map(({ outcome }: any) => outcome);
  const sent = () => app.supplier.last(prebook)!.body.passengers[0].loyaltyPrograms;
  const isOffered = async () => (await app.ok("GET", path("programmes"))).find(({ programme }: any) => programme.key === "qantas-frequent-flyer").isSent;

  it("goes to the airline when everything allows it, and is kept nowhere in plain text", async () => {
    checkout = await app.acceptOffer(false);
    expect(await isOffered()).toBe(true);
    await pay();
    expect(sent()).toEqual([{ airlineCode: "QF", programNumber: number }]);
    expect(await outcomes()).toEqual(["Submitted"]);
    for (const table of ["supplier_prebooks", "idempotency_records", "checkout_sessions", "supplier_offers"]) expect(JSON.stringify(await database.db.query(`select * from booking.${table}`)), table).not.toContain(number);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(number);
  });

  const stays = async (entered: object = {}) => {
    await pay(entered);
    expect(JSON.stringify(app.supplier.calls)).not.toContain(number);
    expect(app.supplier.last(prebook)!.body.passengers[0]).not.toHaveProperty("loyaltyPrograms");
    expect(await outcomes()).toEqual(["SavedOnly"]);
  };
  it("stays with us while the switch is off", async () => {
    await turn(false);
    checkout = await app.acceptOffer(false);
    expect(await isOffered()).toBe(false);
    await stays();
  });
  it.each([false, undefined])("stays with us when the supplier does not pass it on (%s)", async (isSupported) => {
    says(isSupported);
    checkout = await app.acceptOffer(false);
    expect(await isOffered()).toBe(false);
    await stays();
  });
  it("stays with us when the customer did not see that it would go, even if it is switched on meanwhile", async () => {
    await turn(false);
    checkout = await app.acceptOffer(false);
    expect(await isOffered()).toBe(false);
    await turn(true);
    await stays({ mayBeSent: false });
  });
  it("stays with us for a programme that the supplier has no name for", async () => {
    checkout = await app.acceptOffer(false);
    await stays({ programmeKey: "flying-blue" });
  });
  it("stays with us for a programme entered by name", async () => {
    checkout = await app.acceptOffer(false);
    await stays({ programmeKey: null, name: "Qantas", kind: "Airline" });
  });
  it("stays with us for flights on which the programme earns nothing", async () => {
    checkout = await app.acceptOffer(false);
    await addRule({ db: database.db, now: () => new Date("2027-01-02T00:00:00Z") }, "x", "qantas-frequent-flyer",
      { marketing: "JQ", operating: "JQ", provider: "", codes: "", families: "", verdict: "not-eligible", source: "x", checked: "2027-01-01", starts: "2027-01-01", ends: "" });
    expect(await isOffered()).toBe(false);
    await stays();
  });

  it("stays with us for a hotel, and out of the remarks", async () => {
    checkout = await app.acceptOffer(true);
    await pay({ programmeKey: "hilton-honors" });
    await app.ok("POST", `${new URL((await app.ok("POST", `/checkouts/${checkout.id}/payment-session`, {})).paymentSession.paymentUrl).pathname}/complete`);
    expect(JSON.stringify(app.supplier.calls)).not.toContain(number);
    expect(JSON.stringify(app.supplier.last("POST /v3.0/rates/book")!.body)).not.toMatch(/loyalty/i);
    expect(await outcomes()).toEqual(["SavedOnly"]);
    expect(await app.ok("GET", path("programmes"))).toEqual([]);
  });

  it("that the airline refused is recorded by staff, but only if it was sent", async () => {
    const admin = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
    const refuse = () => admin.request(`http://localhost/staff/bookings/${checkout.id}/memberships/${checkout.componentId}/${checkout.travellerId}`,
      { method: "POST", body: new URLSearchParams(), headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } });
    const shown = async () => (await admin.request(`http://localhost/staff/bookings/${checkout.id}`)).text();
    checkout = await app.acceptOffer(false);
    await pay({ mayBeSent: false });
    expect(await shown()).not.toContain("Record as refused");
    await refuse();
    expect(await outcomes()).toEqual(["SavedOnly"]);
    await database.db.run("update booking.membership_choices set outcome = 'Submitted'");
    expect(await shown()).toContain("Record as refused");
    expect((await refuse()).status).toBe(303);
    expect(await outcomes()).toEqual(["Rejected"]);
    expect(await shown()).toContain("Refused by the supplier");
  });

  it("is not needed for any room that we sell", async () => {
    const answer = JSON.parse(recording("hotel-rates"));
    expect((await app.search(true)).offers.length).toBeGreaterThan(0);
    for (const { roomTypes } of answer.data) for (const { rates } of roomTypes) for (const rate of rates) rate.loyaltyMembershipIdRequired = true;
    app.supplier.reply("POST /v3.0/hotels/rates", answer);
    expect((await app.search(true)).offers).toEqual([]);
  });
});
