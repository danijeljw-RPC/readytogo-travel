import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealPreferencesAgain } from "../src/consumer/preferences.ts";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const none = { seat: null, meal: null, room: [] };

describe("travel preferences", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  let [ann, ben] = ["", ""];
  const person = async (givenName: string): Promise<string> => (await app.ok("POST", "/travellers", { givenName, familyName: "Pemberton", isMinor: false, guardianAuthorityConfirmed: false })).id;
  const save = (travellerId: string, body: object) => app.send("PUT", `/travellers/${travellerId}/preferences`, { ...none, ...body });
  const list = () => app.ok("GET", "/preferences");
  const stored = () => database.db.query<{ protected_preferences: string }>("select * from consumer.travel_preferences");
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, consumer.travel_preferences cascade");
    for (const log of logs) log.mockClear();
    app = startJourney(database.db);
    await app.ok("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    [ann, ben] = [await person("Ann"), await person("Ben")];
  });

  it("are saved one by one for each traveller, and only encrypted", async () => {
    expect(await list()).toEqual([]);
    expect((await save(ann, { seat: "Window" })).status).toBe(200);
    await save(ben, { meal: "Halal", room: ["QuietRoom", "HighFloor"] });
    const all = await list();
    expect(all).toHaveLength(2);
    expect(all).toEqual(expect.arrayContaining([{ travellerId: ann, ...none, seat: "Window" }, { travellerId: ben, seat: null, meal: "Halal", room: ["QuietRoom", "HighFloor"] }]));
    expectSchema(described("GET", "/preferences").responses["200"]!.content!["application/json"]!.schema, [all], "preferences");
    expect(JSON.stringify(await stored())).not.toMatch(/Halal|Window|Floor/);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toMatch(/Halal/);
  });

  it("can be changed, and leave nothing behind once all are taken back", async () => {
    await save(ann, { seat: "Window", meal: "Vegan" });
    expect((await save(ann, { seat: "Aisle" })).body).toEqual([{ travellerId: ann, ...none, seat: "Aisle" }]);
    for (let i = 0; i < 2; i++) expect((await save(ann, none)).body).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it("go with the traveller and with the account", async () => {
    await save(ann, { seat: "Window" });
    await save(ben, { seat: "Aisle" });
    await app.send("DELETE", `/travellers/${ben}`);
    expect(await stored()).toHaveLength(1);
    expect((await app.send("POST", "/me/close")).status).toBe(204);
    expect(await stored()).toEqual([]);
  });

  it("refuse what contradicts itself, what is not saved on purpose, and travellers of others", async () => {
    for (const room of [["HighFloor", "LowFloor"], ["OneBed", "SeparateBeds"], ["QuietRoom", "QuietRoom"]]) expect((await save(ann, { room })).body.code, String(room)).toBe("preferences_invalid");
    // These say too much about a person to be kept for later, or cannot be had.
    for (const body of [{ room: ["AccessibleRoom"] }, { room: ["Other"] }, { seat: "Middle" }, { meal: "Anything" }, { note: "Bad knee" }]) expect((await save(ann, body)).status, JSON.stringify(body)).toBe(400);
    expect((await save(randomUUID(), { seat: "Aisle" })).status).toBe(404);
    await save(ann, { seat: "Window" });
    const other = app.everyone.as("somebody-else");
    await other.send("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    expect((await other.send("PUT", `/travellers/${ann}/preferences`, { ...none, seat: "Aisle" })).status).toBe(404);
    expect((await other.send("GET", "/preferences")).body).toEqual([]);
    expect(await list()).toEqual([{ travellerId: ann, ...none, seat: "Window" }]);
  });

  it("are encrypted again when the key changes, and count as not saved when it is lost", async () => {
    await save(ann, { meal: "Kosher" });
    const [{ protected_preferences: before }] = await stored() as [{ protected_preferences: string }];
    const [old] = app.services.payments.dataKeys;
    const services = (dataKeys: string[]) => ({ ...app.services, payments: { ...app.services.payments, dataKeys } }) as unknown as typeof app.services;
    const fresh = "a-new-key-that-is-long-enough-for-this-test";
    await sealPreferencesAgain(services([fresh, old]));
    expect((await stored())[0]!.protected_preferences).not.toBe(before);
    expect(await list()).toEqual([]);
    await sealPreferencesAgain(services([old]));
    await sealPreferencesAgain(services([old, fresh]));
    expect(await list()).toEqual([{ travellerId: ann, ...none, meal: "Kosher" }]);
  });

  it("send and buy nothing by themselves, and opposite requests for one room are refused", async () => {
    await database.db.run(
      `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
       values ($1, 'Sandbox', 'LiteAPI', 'AU', 'StayRequests', true, 'x', '2027-01-01', 'x', 'x', now())`, [randomUUID()]);
    const checkout: JourneyCheckout = await app.acceptOffer(true);
    await save(checkout.travellerId, { seat: "Window", meal: "Vegan", room: ["HighFloor"] });
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/requests`;
    expect((await app.ok("GET", path)).requests).toEqual([]);
    const ask = (kind: string) => { app.advance(1); return app.send("POST", path, { roomNumber: 1, kind }); };
    const high = (await ask("HighFloor")).body.requests[0];
    expect((await ask("LowFloor")).body.code).toBe("stay_request_conflict");
    expect((await ask("OneBed")).status).toBe(200);
    expect((await ask("SeparateBeds")).body.code).toBe("stay_request_conflict");
    // What was saved can go without a word about the request, and the other way round.
    await save(checkout.travellerId, none);
    expect((await app.ok("GET", path)).requests).toHaveLength(2);
    await app.ok("DELETE", `${path}/${high.id}`);
    expect((await ask("LowFloor")).status).toBe(200);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    expect(app.supplier.last("POST /v3.0/rates/book").body.guests[0].remarks).toBe("One large bed; Low floor");
  });
});
