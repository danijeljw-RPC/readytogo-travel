import { describe, expect, it } from "vitest";
import { resolveBookingContext } from "../src/consumer/booking-context.ts";
import { checkNewCustomer, checkTraveller, checkTrip } from "../src/consumer/rules.ts";
import { type TestClient, testClient, useDatabase } from "./harness.ts";

const profile = { preferredLocale: "en-AU", adultConfirmed: true };
const activate = async (client: TestClient) => {
  const response = await client.send("PUT", "/me", profile);
  expect(response.status).toBe(200);
  return response.body;
};

describe("consumer rules", () => {
  it("requires an adult purchaser", () => {
    expect(checkNewCustomer("en-AU", false)).toEqual({ ok: false, code: "adult_confirmation_required" });
  });
  it("supports only the languages the app is written in, in any case", () => {
    expect(checkNewCustomer("fr-FR", true)).toEqual({ ok: false, code: "unsupported_locale" });
    expect(checkNewCustomer("ZH-hans", true)).toEqual({ ok: true, value: "zh-Hans" });
    expect(checkNewCustomer("EN-au", true)).toEqual({ ok: true, value: "en-AU" });
  });
  it("names every country in the chosen language", async () => {
    const client = testClient({} as never);
    const nameOf = async (locale: string, code: string) =>
      (await client.send("GET", `/countries?locale=${locale}`)).body.find((country: { code: string }) => country.code === code).name;
    expect(await nameOf("en-AU", "DE")).toBe("Germany");
    expect(await nameOf("de", "DE")).toBe("Deutschland");
    expect(await nameOf("zh-Hans", "AU")).toBe("澳大利亚");
    expect((await client.send("GET", "/countries?locale=fr")).status).toBe(400);
  });
  it("rejects trips that end before they start, or have bad names", () => {
    expect(checkTrip({ title: "Japan", startDate: "2026-10-10", endDate: "2026-10-09" })).toMatchObject({ code: "invalid_trip_dates" });
    expect(checkTrip({ title: "  " })).toMatchObject({ code: "invalid_trip_title" });
    expect(checkTrip({ title: "x".repeat(121) })).toMatchObject({ code: "invalid_trip_title" });
    expect(checkTrip({ title: "x", primaryDestination: "x".repeat(161) })).toMatchObject({ code: "invalid_trip_destination" });
  });
  it("requires guardian authority for a minor", () => {
    expect(checkTraveller({ givenName: "Sam", familyName: "Taylor", isMinor: true, guardianAuthorityConfirmed: false }))
      .toMatchObject({ code: "guardian_authority_required" });
  });
  it("trims traveller details and checks their length", () => {
    const base = { isMinor: false, guardianAuthorityConfirmed: false };
    expect(checkTraveller({ ...base, givenName: "  Sam  ", familyName: " Taylor ", relationshipLabel: " Family " }))
      .toEqual({ ok: true, value: { givenName: "Sam", familyName: "Taylor", relationshipLabel: "Family", isMinor: false } });
    expect(checkTraveller({ ...base, givenName: " ", familyName: "Taylor" })).toMatchObject({ code: "invalid_traveller_name" });
    expect(checkTraveller({ ...base, givenName: "S", familyName: "T", relationshipLabel: "x".repeat(61) }))
      .toMatchObject({ code: "invalid_relationship_label" });
  });
});

describe("consumer API", () => {
  const database = useDatabase();
  const as = (subject: string) => testClient(database.db).as(subject);

  it.each([["GET", "/me"], ["PUT", "/me"], ["PUT", "/me/contact"], ["POST", "/me/close"], ["GET", "/trips"], ["POST", "/trips"], ["GET", "/travellers"],
    ["DELETE", "/travellers/0198a1b2-0000-7000-8000-000000000000"]])("rejects anonymous %s %s", async (method, path) => {
    expect((await testClient(database.db).send(method, path)).status).toBe(401);
  });

  it("shows public catalogues without sign-in", async () => {
    const client = testClient(database.db);
    expect((await client.send("GET", "/locales")).body).toEqual([
      { code: "en-AU", displayName: "English (Australia)", defaultCurrency: "AUD" },
      { code: "zh-Hans", displayName: "简体中文", defaultCurrency: "AUD" },
      { code: "ar", displayName: "العربية", defaultCurrency: "AUD" },
      { code: "vi", displayName: "Tiếng Việt", defaultCurrency: "AUD" },
      { code: "es", displayName: "Español", defaultCurrency: "AUD" },
      { code: "pt-BR", displayName: "Português (Brasil)", defaultCurrency: "AUD" },
      { code: "it", displayName: "Italiano", defaultCurrency: "AUD" },
      { code: "de", displayName: "Deutsch", defaultCurrency: "AUD" },
    ]);
    expect((await client.send("GET", "/privacy/sensitive-traveller-storage")).body)
      .toEqual({ enabled: false, categories: ["dateOfBirth", "identityDocuments"] });
  });

  it("keeps one profile per person, even when created twice at once", async () => {
    const client = as("profile-owner");
    expect((await client.send("GET", "/me")).body.code).toBe("profile_not_found");
    const [first, second] = await Promise.all([activate(client), activate(client)]);
    expect(first.id).toBe(second.id);
    expect(first).toMatchObject({ status: "Active", displayCurrency: "AUD", email: "profile-owner@example.com" });
    expect((await client.send("GET", "/me")).body).toEqual(first);
  });

  it("explains a refused profile with a stable code", async () => {
    const response = await as("french").send("PUT", "/me", { preferredLocale: "fr-FR", adultConfirmed: true });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe("unsupported_locale");
    expect(response.body.correlationId).toBeTruthy();
  });

  it("changes an existing customer's language", async () => {
    const client = as("polyglot");
    await client.send("PUT", "/me", profile);
    expect((await client.send("PUT", "/me", { preferredLocale: "ar", adultConfirmed: true })).status).toBe(200);
    expect((await client.send("GET", "/me")).body.preferredLocale).toBe("ar");
  });

  it("hides a trip from other customers", async () => {
    await activate(as("owner"));
    const created = await as("owner").send("POST", "/trips",
      { title: " Japan ", primaryDestination: "Tokyo", startDate: "2026-10-10", endDate: "2026-10-18" });
    expect(created.status).toBe(201);
    expect(created.headers.get("location")).toBe(`/api/v1/trips/${created.body.id}`);
    expect(created.body).toMatchObject({ title: "Japan", startDate: "2026-10-10", endDate: "2026-10-18", status: "Planning" });
    expect((await as("owner").send("GET", `/trips/${created.body.id}`)).body).toEqual(created.body);

    await activate(as("stranger"));
    for (const [method, path] of [["GET", ""], ["POST", "/archive"]]) {
      const response = await as("stranger").send(method!, `/trips/${created.body.id}${path}`);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe("trip_not_found");
    }
  });

  it("lists trips by start date and archives them", async () => {
    const client = as("planner");
    await activate(client);
    await client.send("POST", "/trips", { title: "Later", startDate: "2027-05-01" });
    await client.send("POST", "/trips", { title: "Undated" });
    const sooner = await client.send("POST", "/trips", { title: "Sooner", startDate: "2027-02-01" });
    expect((await client.send("GET", "/trips")).body.map((trip: any) => trip.title)).toEqual(["Sooner", "Later", "Undated"]);
    expect((await client.send("POST", `/trips/${sooner.body.id}/archive`)).body.status).toBe("Archived");
  });

  it("keeps contact details until they are cleared or the account is closed", async () => {
    const client = as("saver");
    const none = { givenName: null, familyName: null, phoneCountryCode: null, phoneNumber: null };
    expect((await client.send("PUT", "/me/contact", none)).status).toBe(409);
    expect((await activate(client)).contact).toEqual(none);
    const saved = { givenName: "Marlowe", familyName: "Pemberton", phoneCountryCode: "61", phoneNumber: "400000000" };
    expect((await client.send("PUT", "/me/contact", { ...saved, givenName: " Marlowe " })).body).toEqual(saved);
    await client.send("PUT", "/me", { ...profile, preferredLocale: "de" });
    expect((await client.send("GET", "/me")).body.contact).toEqual(saved);
    for (const wrong of [{ phoneNumber: "0400 000 000" }, { phoneCountryCode: "+61" }, { givenName: "x".repeat(101) }]) {
      expect((await client.send("PUT", "/me/contact", { ...saved, ...wrong })).body.code).toBe("contact_invalid");
    }
    expect((await client.send("PUT", "/me/contact", { ...none, familyName: "Pemberton", givenName: "" })).body).toEqual({ ...none, familyName: "Pemberton" });
    await client.send("PUT", "/me/contact", saved);
    await client.send("POST", "/me/close");
    expect((await client.send("GET", "/me")).body.contact).toEqual(none);
    expect((await client.send("PUT", "/me/contact", saved)).status).toBe(409);
  });

  it("closes an account once, for good", async () => {
    const client = as("leaver");
    expect((await client.send("POST", "/me/close")).status).toBe(404);
    await activate(client);
    expect((await client.send("POST", "/me/close")).status).toBe(204);
    const closed = () => database.db.one<{ closed_at: Date }>("select closed_at from consumer.customers where subject = 'leaver'");
    const first = await closed();
    expect((await client.send("POST", "/me/close")).status).toBe(204);
    expect(await closed()).toEqual(first);
    expect((await client.send("GET", "/trips")).body.code).toBe("profile_required");
    const reopened = await client.send("PUT", "/me", profile);
    expect(reopened.status).toBe(403);
    expect(reopened.body.code).toBe("profile_inactive");
  });

  it("stores travellers and refuses sensitive fields", async () => {
    const client = as("family");
    await activate(client);
    const sam = { givenName: "Sam", familyName: "Taylor", isMinor: true, guardianAuthorityConfirmed: true };
    const created = await client.send("POST", "/travellers", sam);
    expect(created.status).toBe(201);
    expect(created.body.guardianAuthorityConfirmedAt).toBeTruthy();
    expect((await client.send("POST", "/travellers", { ...sam, passportNumber: "N123" })).status).toBe(400);
    expect((await client.send("POST", "/travellers", { ...sam, guardianAuthorityConfirmed: false })).body.code).toBe("guardian_authority_required");
    expect((await client.send("POST", "/travellers", "not json")).status).toBe(400);
    await activate(as("other-family"));
    expect((await as("other-family").send("DELETE", `/travellers/${created.body.id}`)).status).toBe(204);
    expect((await client.send("GET", "/travellers")).body).toHaveLength(1);
    expect((await client.send("DELETE", `/travellers/${created.body.id}`)).status).toBe(204);
    expect((await client.send("GET", "/travellers")).body).toEqual([]);
  });

  it("resolves a booking only from the caller's own active records", async () => {
    const client = as("booker");
    const { id: customerId } = await activate(client);
    const trip = (await client.send("POST", "/trips", { title: "Hobart" })).body.id;
    const add = async (givenName: string) =>
      (await client.send("POST", "/travellers", { givenName, familyName: "A", isMinor: false, guardianAuthorityConfirmed: false })).body.id;
    const [one, two] = [await add("One"), await add("Two")];
    const resolve = (tripId: string, travellers: string[], subject = "booker") => resolveBookingContext(database.db, subject, tripId, travellers);

    const found = await resolve(trip, [two, one, two]);
    expect(found).toMatchObject({ ok: true, value: { customerId, tripId: trip, preferredLocale: "en-AU" } });
    expect(found.ok && found.value.travellers.map((traveller) => traveller.givenName)).toEqual(["Two", "One"]);
    expect(await resolve(trip, [customerId])).toEqual({ ok: false, code: "traveller_not_found" });
    expect(await resolve(trip, [one], "nobody")).toEqual({ ok: false, code: "profile_required" });
    await client.send("POST", `/trips/${trip}/archive`);
    expect(await resolve(trip, [one])).toEqual({ ok: false, code: "trip_not_found" });
    await client.send("POST", "/me/close");
    expect(await resolve(trip, [one])).toEqual({ ok: false, code: "profile_required" });
  });
});
