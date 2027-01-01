import { beforeEach, describe, expect, it } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { findProgramme, listProgrammes, type Programme, saveProgramme, searchProgrammes } from "../src/loyalty/programmes.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";

const now = () => new Date("2027-01-02T00:00:00Z");

describe("the loyalty programmes", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await database.db.run("delete from loyalty.programme_changes");
    for (const table of ["programme_supplier_codes", "programme_airlines"]) await database.db.run(`delete from loyalty.${table} where programme_key like 'test%'`);
    await database.db.run("delete from loyalty.programmes where key like 'test%'");
    await database.db.run("update loyalty.programmes set retired_on = null");
  });
  const test: Programme = { key: "test-miles", kind: "Airline", name: "Test Miles", aliases: ["Old Miles"], airlines: ["ZZ"], supplierCodes: [{ provider: "LiteAPI", product: "Flight", code: "ZZ" }], retiredOn: null };
  const save = (change: Partial<Programme> = {}, seen = 0, isNew = true) => saveProgramme({ db: database.db, now }, "staff-1", { ...test, ...change }, seen, isNew);
  const last = async () => Number((await database.db.one<{ id: string }>("select coalesce(max(id), 0) as id from loyalty.programme_changes"))!.id);
  const keys = async (typed: string, kind: Programme["kind"] | null = null) => (await searchProgrammes(database.db, typed, kind)).map(({ key }) => key);

  it("come with those that Australians use, of every kind, and keep airline codes apart from the programme", async () => {
    const all = await listProgrammes(database.db);
    expect(new Set(all.map(({ kind }) => kind))).toEqual(new Set(["Airline", "Hotel", "CarRental", "Lounge", "Cruise", "Rail"]));
    expect(all.find(({ key }) => key === "qantas-frequent-flyer")).toMatchObject({ name: "Qantas Frequent Flyer", airlines: ["QF"], supplierCodes: [{ provider: "LiteAPI", product: "Flight", code: "QF" }] });
    expect(all.find(({ key }) => key === "velocity-frequent-flyer")).toMatchObject({ airlines: ["VA"] });
    // Two airlines share it, so nobody guesses what the supplier calls it.
    expect(all.find(({ key }) => key === "flying-blue")).toMatchObject({ airlines: ["AF", "KL"], supplierCodes: [] });
  });

  it("are found by name, other name or airline code, and an unknown one by nothing", async () => {
    expect((await keys("qantas"))[0]).toBe("qantas-frequent-flyer");
    expect(await keys("VA")).toEqual(["velocity-frequent-flyer"]);
    expect(await keys("executive  CLUB")).toEqual(["british-airways-club"]);
    expect(await keys("miles and more")).toEqual(["miles-and-more"]);
    expect(await keys("qantas", "Lounge")).toEqual(["qantas-club"]);
    expect(await keys("Nowhere Air Club")).toEqual([]);
    expect((await keys("")).length).toBeGreaterThan(20);
  });

  it("can be retired, and are then no longer offered but still known by name", async () => {
    expect(await save()).toBeNull();
    expect(await keys("old miles")).toEqual(["test-miles"]);
    expect(await save({ retiredOn: "2027-01-02" }, await last(), false)).toBeNull();
    expect(await keys("old miles")).toEqual([]);
    expect(await findProgramme(database.db, "test-miles")).toEqual({ ...test, retiredOn: "2027-01-02" });
    await expect(database.db.run("delete from loyalty.programmes where key = 'test-miles'")).rejects.toThrow();
  });

  it("refuse what cannot be right, and a change over somebody else's", async () => {
    expect(await save()).toBeNull();
    expect(await save()).toBe("key_used");
    expect(await save({ name: "New" }, 0, false)).toBe("programme_changed");
    const seen = await last();
    expect(await save({ kind: "Hotel", airlines: [], supplierCodes: [] }, seen, false)).toBe("kind_fixed");
    for (const [change, problem] of [
      [{ key: "Test" }, "key_invalid"], [{ key: "test-2", name: " " }, "name_invalid"], [{ key: "test-2", name: "old  MILES", aliases: [] }, "name_used"], [{ key: "test-2", name: "Two", aliases: ["two"] }, "name_used"],
      [{ key: "test-2", name: "Two", aliases: [], airlines: ["ZZZ"] }, "airlines_invalid"], [{ key: "test-2", kind: "Rail", name: "Two", aliases: [], supplierCodes: [] }, "airlines_invalid"],
      [{ key: "test-2", kind: "Rail", name: "Two", aliases: [], airlines: [] }, "supplier_code_invalid"], [{ key: "test-2", name: "Two", aliases: [], supplierCodes: [{ provider: "LiteAPI", product: "Flight", code: "a b" }] }, "supplier_code_invalid"],
    ] as const) expect(await save(change as Partial<Programme>), problem).toBe(problem);
  });

  it("are listed for signed-in customers", async () => {
    const client = testClient(database.db, { now });
    expect((await client.send("GET", "/loyalty-programmes")).status).toBe(401);
    const answer = await client.as("ann").send("GET", "/loyalty-programmes?query=hilton&kind=Hotel");
    expect(answer.body).toEqual([{ key: "hilton-honors", kind: "Hotel", name: "Hilton Honors" }]);
    expectSchema(described("GET", "/loyalty-programmes").responses["200"]!.content!["application/json"]!.schema, [answer.body], "programmes");
    for (const query of ["kind=Boat", `query=${"x".repeat(101)}`]) expect((await client.as("ann").send("GET", `/loyalty-programmes?${query}`)).status).toBe(400);
  });

  it("are looked after by supplier managers alone", async () => {
    const site = (roles: string[]) => {
      const app = createAdminApp({ ...testServices(database.db), now, authenticate: async () => ({ subject: "staff-1", email: "s@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
      return async (path: string, form?: Record<string, string>) => {
        const answer = await app.request(`http://localhost/staff/suppliers${path}`, form ? { method: "POST", body: new URLSearchParams(form), headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } } : {});
        return { status: answer.status, html: await answer.text() };
      };
    };
    expect((await site(["support-agent"])("/programmes")).status).toBe(403);
    const send = site(["supplier-manager"]);
    expect((await send("")).html).toContain("/staff/suppliers/programmes");
    expect((await send("/programmes")).html).toContain("Velocity Frequent Flyer");
    const form = { key: "test-miles", kind: "Airline", name: "Test Miles", aliases: "Old Miles\r\nOlder", airlines: "zz, z9", "code-LiteAPI": "ZZ", "code-Duffel": "", state: "offered", seen: "0" };
    expect((await send("/programmes/new", { ...form, airlines: "toolong" })).html).toContain("two-character airline codes");
    expect((await send("/programmes/new", form)).status).toBe(303);
    expect(await findProgramme(database.db, "test-miles")).toMatchObject({ aliases: ["Old Miles", "Older"], airlines: ["Z9", "ZZ"], supplierCodes: [{ provider: "LiteAPI", code: "ZZ" }] });
    expect((await send("/programmes/test-miles", { ...form, state: "retired" })).status).toBe(409);
    expect((await send("/programmes/test-miles", { ...form, state: "retired", seen: String(await last()) })).status).toBe(303);
    const changes = (await send("/programmes/test-miles")).html.split("<h2>Changes</h2>")[1]!;
    expect(changes.match(/Retired|Offered/g)).toEqual(["Retired", "Offered"]);
    expect((await send("/programmes")).html).toMatch(/Retired<\/\w+> 2 Jan 2027/);
    expect((await send("/programmes/nothing")).status).toBe(404);
  });
});
