import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findPrebookByPayment, readDetails } from "../src/booking/prebooks.ts";
import { checkDocument } from "../src/booking/documents.ts";
import type { PassengerRules } from "../src/search/facts.ts";
import { testPayments, useDatabase } from "./harness.ts";
import { paymentRequest, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const [verify, prebook] = ["POST /v3.0/flights/verify", "POST /v3.0/flights/prebooks"];
// Made-up numbers.
const passport = { type: "passport", number: "pz 123-4567", issuingCountry: "nz", expiresOn: "2030-04-28" };

describe("what one passenger's document has to be", () => {
  const rules = (change: Partial<PassengerRules> = {}): PassengerRules => ({ document: "Required", documentTypes: ["passport", "id"], nationalities: null, ...change });
  const check = (found: PassengerRules | null, document: object | null = passport, nationality = "AU") => {
    const result = checkDocument(found, { nationality, document: document as never }, "2027-02-20");
    return result.ok ? result.document : result.code;
  };

  it("is sent in one way of writing", () => {
    expect(check(rules())).toEqual({ type: "passport", number: "PZ1234567", issuingCountry: "NZ", expiresOn: "2030-04-28" });
  });

  it("is needed, may be left out, or is not even passed on", () => {
    expect(check(rules(), null)).toBe("travel_document_required");
    expect(check(rules({ document: "Optional" }), null)).toBeNull();
    expect(check(rules({ document: "Optional" }))).toMatchObject({ number: "PZ1234567" });
    for (const found of [rules({ document: "NotNeeded" }), null]) expect(check(found, { ...passport, number: "?" })).toBeNull();
  });

  it.each([
    [{ type: "id" }, "travel_document_type_not_accepted"], [{ type: "visa" }, "travel_document_type_not_accepted"],
    [{ number: "12" }, "travel_document_invalid"], [{ number: "1234567é" }, "travel_document_invalid"], [{ number: "A".repeat(21) }, "travel_document_invalid"],
    [{ issuingCountry: "XX" }, "travel_document_invalid"], [{ issuingCountry: "" }, "travel_document_invalid"],
    [{ expiresOn: "2027-02-19" }, "travel_document_expired"],
  ])("is refused with %j", (change, code) => {
    for (const document of ["Required", "Optional"] as const) expect(check(rules({ document, documentTypes: ["passport"] }), { ...passport, ...change })).toBe(code);
  });

  it("is still good on the day of the last flight", () => expect(check(rules(), { ...passport, expiresOn: "2027-02-20" })).toMatchObject({ expiresOn: "2027-02-20" }));

  it("does not help a nationality that the airline does not take", () => {
    for (const document of ["Required", "NotNeeded"] as const) {
      expect(check(rules({ document, nationalities: ["IT", "ES"] }))).toBe("passenger_nationality_not_accepted");
      expect(check(rules({ document, nationalities: ["IT", "ES"] }), passport, "it")).not.toBe("passenger_nationality_not_accepted");
    }
  });
});

describe("travel documents at checkout", () => {
  const database = useDatabase();
  beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade"));

  const asking = (requirements: object | undefined) => {
    const [found] = JSON.parse(recording("flight-rates")).data[0].journeys;
    return { data: [{ journey: { ...found.cheapestOffer, segments: found.segments, bookingRequirements: requirements } }] };
  };
  const required = { document: "required", documentTypes: ["passport"], nationality: "optional" };
  const start = async (requirements: object | undefined) => {
    const app = startJourney(database.db);
    app.supplier.reply(verify, asking(requirements));
    const checkout = await app.acceptOffer(false);
    const pay = (document: object | null | undefined, key = randomUUID()) => {
      const request = paymentRequest(checkout);
      return app.send("POST", `/checkouts/${checkout.id}/payment-session`, { ...request, passengers: [{ ...request.passengers[0]!, ...(document === undefined ? {} : { document }) }] }, key);
    };
    return { app, checkout, pay };
  };

  it.each<[object | undefined, object | null]>([
    [required, { document: "Required", documentTypes: ["passport"], nationalities: null }],
    [{ document: "required", documentTypes: ["id_card"], nationality: "required", nationalities: ["it"] }, { document: "Required", documentTypes: ["id"], nationalities: ["IT"] }],
    [{ document: "optional", nationality: "optional" }, { document: "NotNeeded", documentTypes: ["passport", "id"], nationalities: null }],
    [{ document: "unknown", nationality: "unknown" }, { document: "Optional", documentTypes: ["passport", "id"], nationalities: null }],
    [undefined, { document: "Optional", documentTypes: ["passport", "id"], nationalities: null }],
  ])("are asked for as the airline says (%j)", async (requirements, rules) => {
    const { app, checkout } = await start(requirements);
    const { passengerRules } = (await app.get(checkout)).currentRevision.components[0];
    expect(passengerRules).toEqual(rules);
    expectSchema(schemas["PassengerRules"]!, [{ ...passengerRules, nationalities: null }, { ...passengerRules, nationalities: ["IT"] }], "PassengerRules");
  });

  it("are not asked for at a hotel", async () => {
    const app = startJourney(database.db);
    expect((await app.get(await app.acceptOffer(true))).currentRevision.components[0].passengerRules).toBeNull();
  });

  it("cannot be asked for when it is one that we cannot send", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(false);
    app.supplier.reply(verify, asking({ document: "required", documentTypes: ["seaman_book"], nationality: "optional" }));
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await app.send("POST", "/checkouts", app.createBody(input))).body.code).toBe("checkout_offer_unavailable");
    warnings.mockRestore();
  });

  it("stop a payment that the airline would refuse, before anything is held", async () => {
    const { app, pay } = await start(required);
    for (const [document, code] of [
      [undefined, "travel_document_required"], [null, "travel_document_required"], [{ ...passport, expiresOn: "2027-02-10" }, "travel_document_expired"],
      [{ ...passport, issuingCountry: "QQ" }, "travel_document_invalid"], [{ ...passport, type: "id" }, "travel_document_type_not_accepted"],
    ] as const) {
      const refused = await pay(document);
      expect([refused.status, refused.body.code]).toEqual([400, code]);
      // Another window may have learnt what is asked for now.
      expect(refused.body.checkout.currentRevision.components[0].passengerRules).toMatchObject({ document: "Required", documentTypes: ["passport"] });
    }
    expect(app.supplier.count(prebook)).toBe(0);
    expect((await pay(passport)).status).toBe(200);
  });

  it("go to the supplier once, and are kept nowhere", async () => {
    const { app, checkout, pay } = await start(required);
    const lines: unknown[] = [];
    const spies = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => { lines.push(...args); }));
    // Nuitée explains a refusal with the details that it was sent.
    app.supplier.reply(prebook, { error: { code: 43002, message: "prebook validation error", description: "Passenger 1: travel document PZ1234567 expires 2030-04-28" } }, 400);
    expect((await pay(passport)).body.code).toBe("supplier_rejected_details");
    app.supplier.reply(prebook, recording("flight-prebook"));
    const { body, status } = await pay(passport);
    spies.forEach((spy) => spy.mockRestore());
    expect(status).toBe(200);
    expect(app.supplier.last(prebook).body.passengers).toMatchObject([
      { firstName: "Marlowe", documentType: "passport", documentNumber: "PZ1234567", documentIssueCountry: "NZ", documentExpiry: "2030-04-28" }]);
    expect(lines.join("\n")).toContain("43002");

    const kept = readDetails(testPayments.dataKeys, (await findPrebookByPayment(database.db, body.paymentSession.paymentReference))!);
    expect(kept!.party).toMatchObject({ passengers: [{ givenName: "Marlowe", nationality: "AU" }] });
    const tables = await database.db.query<{ name: string }>("select format('%I.%I', table_schema, table_name) as name from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')");
    const rows = await Promise.all(tables.map(async ({ name }) => JSON.stringify(await database.db.query(`select t::text as row from ${name} t`))));
    const profile = await app.ok("GET", "/travellers");
    for (const text of [...rows, JSON.stringify(kept), JSON.stringify(body), JSON.stringify(profile), JSON.stringify(await app.get(checkout)), lines.join("\n")]) {
      expect(text).not.toMatch(/PZ1234567|pz 123|2030-04-28/);
    }
    // So the next booking asks again.
    expect((await pay(undefined)).status).not.toBe(500);
    const next = startJourney(database.db, { subject: app.subject });
    next.supplier.reply(verify, asking(required));
    const second = await next.acceptOffer(false);
    expect((await next.send("POST", `/checkouts/${second.id}/payment-session`, paymentRequest(second))).body.code).toBe("travel_document_required");
  });

  it("are not passed on when the airline does not need them", async () => {
    const { app, pay } = await start({ document: "optional", nationality: "optional" });
    expect((await pay(passport)).status).toBe(200);
    expect(Object.keys(app.supplier.last(prebook).body.passengers[0]).filter((name) => name.startsWith("document"))).toEqual([]);
  });

  it("may be left out when nobody knows", async () => {
    const { app, pay } = await start({ document: "unknown", nationality: "unknown" });
    expect((await pay(null)).status).toBe(200);
    expect(app.supplier.last(prebook).body.passengers[0]).not.toHaveProperty("documentNumber");
  });

  it("are asked for again when the airline wants them only by the time of payment", async () => {
    const { app, checkout, pay } = await start({ document: "unknown", nationality: "unknown" });
    app.supplier.reply(verify, asking(required));
    const refused = await pay(null);
    expect([refused.status, refused.body.code, app.supplier.count(prebook)]).toEqual([409, "price_acceptance_required", 0]);
    const latest = await app.get(checkout);
    expect(latest.currentRevision.components[0].passengerRules.document).toBe("Required");
    await app.accept(latest);
    expect((await pay(null)).body.code).toBe("travel_document_required");
    expect((await pay(passport)).status).toBe(200);
  });

  it("follow what the airline says right before payment, without another acceptance", async () => {
    const maybe = { document: "unknown", nationality: "unknown" };
    const none = { document: "optional", nationality: "optional" };
    for (const [first, then, isSent] of [[maybe, none, false], [none, maybe, true]] as const) {
      const { app, checkout, pay } = await start(first);
      app.supplier.reply(verify, asking(then));
      expect((await pay(passport)).status).toBe(200);
      expect("documentNumber" in app.supplier.last(prebook).body.passengers[0]).toBe(isSent);
      const { number, components } = (await app.get(checkout)).currentRevision;
      expect([number, components[0].passengerRules.document]).toEqual([1, isSent ? "Optional" : "NotNeeded"]);
    }
  });

  it("are checked by the newest rules, before anything is held", async () => {
    const { app, checkout, pay } = await start({ document: "optional", nationality: "optional" });
    app.supplier.reply(verify, asking({ document: "unknown", nationality: "unknown" }));
    const refused = await pay({ ...passport, expiresOn: "2027-01-01" });
    expect([refused.status, refused.body.code, app.supplier.count(prebook)]).toEqual([400, "travel_document_expired", 0]);
    expect(await app.get(checkout)).toMatchObject({ status: "ReadyForPayment", currentRevision: { number: 1, components: [{ passengerRules: { document: "Optional" } }] } });
    expect((await pay(passport)).status).toBe(200);
  });

  it("belong to the adult or the child that they were entered for", async () => {
    const app = startJourney(database.db);
    app.supplier.reply(verify, asking(required));
    await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    const trip = await app.ok("POST", "/trips", { title: "Melbourne", startDate: "2027-02-11", endDate: "2027-02-13" });
    const add = async (givenName: string, isMinor: boolean): Promise<string> => (await app.ok("POST", "/travellers", { givenName, familyName: "Example", isMinor, guardianAuthorityConfirmed: isMinor })).id;
    const [adult, child] = [await add("Ann", false), await add("Kim", true)];
    const { offers } = await app.ok("POST", "/search/flights", {
      legs: [{ origin: "SYD", destination: "AVV", departureDate: "2027-02-11" }], adults: 1, children: 1, infants: 0, cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU" });
    const checkout = await app.ok("POST", "/checkouts", { tripId: trip.id, offerIds: [offers[0].offerId], travellerAssignments: [{ travellerId: adult }, { travellerId: child }] });
    await app.accept(checkout);
    const { contact } = paymentRequest({ id: checkout.id, travellerId: adult, componentId: "" });
    const going = (travellerId: string, dateOfBirth: string, document: object | null) => ({ travellerId, dateOfBirth, gender: "F", nationality: "AU", document });
    const pay = (...passengers: object[]) => app.send("POST", `/checkouts/${checkout.id}/payment-session`, { contact, passengers, returnTo: null });
    const childs = { ...passport, number: "PC7654321", issuingCountry: "AU" };
    expect((await pay(going(child, "2020-04-12", null), going(adult, "1990-04-12", passport))).body.code).toBe("travel_document_required");
    // One document cannot be two people's.
    expect((await pay(going(child, "2020-04-12", passport), going(adult, "1990-04-12", passport))).body.code).toBe("travel_document_invalid");
    expect((await pay(going(child, "2020-04-12", childs), going(adult, "1990-04-12", passport))).status).toBe(200);
    expect(app.supplier.last(prebook).body.passengers.map((sent: any) => [sent.firstName, sent.passengerType, sent.documentNumber, sent.documentIssueCountry])).toEqual([["Kim", 1, "PC7654321", "AU"], ["Ann", 0, "PZ1234567", "NZ"]]);
  });
});
