import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { addRule, fitOf, type Flight, type PartnerRule, type RuleForm, rulesFor } from "../src/loyalty/eligibility.ts";
import type { Programme } from "../src/loyalty/programmes.ts";
import { testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { described, expectSchema, schemas } from "./openapi.ts";

for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});

const programme = (key: string, ...airlines: string[]): Programme => ({ key, kind: "Airline", name: key, aliases: [], airlines, supplierCodes: [], retiredOn: null });
const qantas = programme("qantas-frequent-flyer", "QF");
const rule = (change: Partial<PartnerRule> = {}): PartnerRule => ({
  id: "1", programmeKey: qantas.key, marketingCarrier: "QF", operatingCarrier: "EK", provider: null, bookingCodes: null, fareFamilies: null, isEligible: true,
  source: "https://example.com/earn", checkedOn: "2027-01-01", startsOn: "2027-01-01", endsOn: null, createdBy: "x", createdAt: new Date(), endedBy: null, ...change,
});
const flight = (marketing: string, operating: string | null, change: Partial<Flight> = {}): Flight => ({ marketing, operating, bookingCode: "Y", fareFamily: "Flex", date: "2027-02-11", ...change });
const fit = (rules: PartnerRule[], ...flights: Flight[]) => fitOf(qantas, rules, "LiteAPI", flights);

describe("a programme for the flights of a booking", () => {
  it("fits its own airline's flights, and nothing that nobody has checked", () => {
    expect(fit([], flight("QF", "QF"))).toBe("All");
    // Both are in oneworld with Qantas, which proves nothing.
    expect(fit([], flight("BA", "BA"))).toBe("Unknown");
    expect(fit([], flight("AA", "AA"), flight("JL", "JL"))).toBe("Unknown");
    expect(fit([])).toBe("Unknown");
  });

  it("depends on who flies a codeshare, not only on who sells it", () => {
    expect(fit([], flight("QF", "EK"))).toBe("Unknown");
    expect(fit([rule()], flight("QF", "EK"))).toBe("All");
    expect(fit([rule()], flight("EK", "EK"))).toBe("Unknown");
    expect(fit([rule()], flight("QF", null))).toBe("Unknown");
    expect(fit([rule({ isEligible: false })], flight("QF", "EK"))).toBe("None");
  });

  it("keeps to the dates, supplier and fares of a rule", () => {
    const on = (change: Partial<PartnerRule>, flown: Partial<Flight> = {}) => fit([rule(change)], flight("QF", "EK", flown));
    expect(on({ startsOn: "2027-02-11", endsOn: "2027-02-11" })).toBe("All");
    expect(on({ startsOn: "2027-02-12" })).toBe("Unknown");
    expect(on({ endsOn: "2027-02-10" })).toBe("Unknown");
    expect(on({ provider: "Duffel" })).toBe("Unknown");
    expect(on({ bookingCodes: ["J", "Y"] })).toBe("All");
    expect(on({ bookingCodes: ["J"] })).toBe("Unknown");
    expect(on({ bookingCodes: ["Y"] }, { bookingCode: null })).toBe("Unknown");
    expect(on({ fareFamilies: ["FLEX"] })).toBe("All");
    // What the programme's own airline leaves out.
    expect(fit([rule({ operatingCarrier: "QF", fareFamilies: ["Starter"], isEligible: false })], flight("QF", "QF", { fareFamily: "Starter" }))).toBe("None");
    expect(fit([rule({ operatingCarrier: "QF", fareFamilies: ["Starter"], isEligible: false })], flight("QF", "QF", { fareFamily: null }))).toBe("Unknown");
  });

  it("says so when it fits only some flights of a connection, or when two rules disagree", () => {
    expect(fit([], flight("QF", "QF"), flight("XX", "XX"))).toBe("Some");
    expect(fit([rule({ isEligible: false })], flight("QF", "QF"), flight("QF", "EK"))).toBe("Some");
    expect(fit([rule({ isEligible: false })], flight("QF", "EK"), flight("XX", "XX"))).toBe("Unknown");
    expect(fit([rule(), rule({ id: "2", isEligible: false })], flight("QF", "EK"))).toBe("Unknown");
  });

  describe("with its rules", () => {
    const database = useDatabase();
    const now = () => new Date("2027-01-02T00:00:00Z");
    const form: RuleForm = { marketing: "jq", operating: "JQ", provider: "", codes: "", families: "Flex\nMax", verdict: "eligible", source: "Airline's page", checked: "2027-01-02", starts: "2027-01-01", ends: "" };
    const add = (change: Partial<RuleForm> = {}) => addRule({ db: database.db, now }, "staff-1", qantas.key, { ...form, ...change });
    beforeEach(async () => {
      await database.db.run("truncate loyalty.partner_rules");
      await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade");
    });

    it("needs a source, and refuses what cannot be right", async () => {
      for (const [change, problem] of [[{ marketing: "JQQ" }, "marketing"], [{ operating: "" }, "operating"], [{ source: " " }, "source"], [{ codes: "ABC" }, "codes"], [{ checked: "2027-01-03" }, "checked"],
        [{ starts: "" }, "starts"], [{ ends: "2026-12-31" }, "ends"]] as const) expect(await add(change), problem).toBe(`${problem}_invalid`);
      expect(await addRule({ db: database.db, now }, "x", "hilton-honors", form)).toBe("programme_unknown");
      expect(await add()).toBeNull();
      expect(await rulesFor(database.db, qantas.key)).toMatchObject([{ marketingCarrier: "JQ", fareFamilies: ["Flex", "Max"], bookingCodes: null, endsOn: null, source: "Airline's page" }]);
    });

    it("is shown to the customer for the flights of the checkout", async () => {
      const app = startJourney(database.db);
      const checkout = await app.acceptOffer(false);
      const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/programmes`;
      const fitNow = async () => (await app.ok("GET", path)).find((each: any) => each.programme.key === qantas.key).fit;
      const all = await app.ok("GET", path);
      expect(all.every((each: any) => each.programme.kind === "Airline" && each.fit === "Unknown")).toBe(true);
      expectSchema(described("GET", "/checkouts/{checkoutId}/components/{componentId}/programmes").responses["200"]!.content!["application/json"]!.schema,
        [[...all, { programme: { key: null, kind: "Airline", name: "X" }, fit: "All", isSent: true }]], "fits");
      // The recorded fare is called Starter.
      await add();
      expect(await fitNow()).toBe("Unknown");
      await add({ families: "starter" });
      expect(await fitNow()).toBe("All");
      expect((await app.ok("GET", path))[0].programme.key).toBe(qantas.key);
      expect((await app.everyone.as("somebody-else").send("GET", path)).status).toBe(404);
      expect(schemas.ProgrammeFit).toBeDefined();
    });

    it("is kept by staff, who end a rule and never change one", async () => {
      const app = createAdminApp({ ...testServices(database.db), now, authenticate: async () => ({ subject: "staff-1", email: "s@example.com", roles: ["supplier-manager"], needsTwoStep: false }) }, {} as StaffSignIn);
      const send = async (path: string, body?: Record<string, string>) => {
        const answer = await app.request(`http://localhost/staff/suppliers/programmes/${path}`, body ? { method: "POST", body: new URLSearchParams(body), headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } } : {});
        return { status: answer.status, html: await answer.text() };
      };
      const refused = await send(`${qantas.key}/rules`, { ...form, source: "" });
      expect([refused.status, refused.html.includes("Say where it is written")]).toEqual([400, true]);
      expect((await send(`${qantas.key}/rules`, form)).status).toBe(303);
      expect((await send("hilton-honors/rules", form)).status).toBe(404);
      expect((await send("hilton-honors")).html).not.toContain("Partner airlines");
      const [{ id }] = await rulesFor(database.db, qantas.key) as [PartnerRule];
      expect((await send(qantas.key)).html).toContain("fares Flex, Max");
      expect((await send(`${qantas.key}/rules/${id}/end`, {})).status).toBe(303);
      expect(await rulesFor(database.db, qantas.key)).toMatchObject([{ id, endsOn: "2027-01-01", endedBy: "staff-1" }]);
      expect((await send(qantas.key)).html).toContain("Over");
    });
  });
});
