import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { seaDaysOf, shipKey } from "../src/esim/cruises.ts";
import { unmetSearches } from "../src/esim/unmet.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { clearShop, country, sell } from "./esim-shop.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { described, expectSchema, schemas } from "./openapi.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const ship = { line: "Northern Star Cruises", name: "MS Aurora" };

describe("eSIMs for a cruise", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  beforeEach(async () => {
    now = start;
    await database.db.run("truncate esim.orders, esim.quotes, consumer.customers cascade");
    await clearShop(database.db);
    await database.db.run("delete from esim.ports where key = 'test-port'");
    supplier = new FakeEsimGo();
    await trustSupplier(database.db, start);
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
  });
  const client = (change: object = {}) => testClient(database.db, { now: () => now, esims: supplier.settings, ...change }).as("ann");
  const week = { from: "2027-03-01", to: "2027-03-07" };
  const search = async (stops: object[], change: object = {}) => client().send("POST", "/esims/search", { currency: "AUD", stops, ...week, travellers: [{}], ...change });
  const plan = (places: string[], change: Parameters<typeof sell>[3] = {}) => sell(database.db, start, places, { activation: "OnFirstUse", validityDays: 30, ...change });
  const staff = async (path: string, form?: Record<string, string>, roles = ["esim-publisher"]) => {
    const app = createAdminApp({ ...testServices(database.db), now: () => now, authenticate: async () => ({ subject: "s", email: "s@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const answer = await app.request(`http://admin.example/staff/esims/cruises${path}`, form ? { method: "POST", body: new URLSearchParams(form), headers: { origin: "http://admin.example", "sec-fetch-site": "same-origin" } } : {});
    return { status: answer.status, text: await answer.text() };
  };
  const record = (sku: string, change: Record<string, string> = {}, roles?: string[]) => staff("/ships", {
    form: randomUUID(), line: ship.line, ship: ship.name, sku, service: "AtSea", provider: "Seaborne Mobile", evidence: "Provider's ship list, January 2027", startsOn: "2027-01-01", endsOn: "2027-12-31", verifiedOn: "2027-01-20", recheckOn: "2027-06-30", ...change,
  }, roles);
  const atSea = async (change: object = {}) => (await search([{ port: "valletta" }], { ship, ...change })).body.atSea;
  const quote = ({ productId, versionId }: Awaited<ReturnType<typeof sell>>, cruise?: object) =>
    client().send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count: 1, plans: [{ planId: productId, versionId }] }], ...(cruise ? { cruise } : {}) }, { "idempotency-key": randomUUID() });

  it("know in which country or territory each port is", async () => {
    const answer = await client().send("GET", "/esims/ports");
    expect(answer.status).toBe(200);
    const places = Object.fromEntries(answer.body.ports.map(({ key, place }: Record<string, string>) => [key, place]));
    expect(places).toMatchObject({ valletta: "MT", barcelona: "ES", philipsburg: "SX", marigot: "MF", "charlotte-amalie": "VI", "road-town": "VG", "san-juan": "PR", oranjestad: "AW", willemstad: "CW", gibraltar: "GI" });
    expect(answer.body.ports.find(({ key }: { key: string }) => key === "civitavecchia")).toMatchObject({ aliases: ["Rome"], country: "Italy" });
    expectSchema(described("GET", "/esims/ports").responses["200"]!.content!["application/json"]!.schema, [answer.body], "ports");
  });

  it("look at the country of each port, so a European plan without Malta leaves it out", async () => {
    const [without, withMalta] = [await plan(["ES", "IT"], { prices: { AUD: 500 } }), await plan(["ES", "IT", "MT"], { prices: { AUD: 900 } })];
    const { body } = await search([{ port: "barcelona" }, { port: "valletta", from: "2027-03-03", to: "2027-03-03" }, { port: "civitavecchia" }]);
    const options = body.travellers[0].options as { coversTrip: boolean; bundles: { planId: string }[]; gaps: object[] }[];
    const alone = (id: string) => options.find(({ bundles }) => bundles.length === 1 && bundles[0]!.planId === id);
    expect(alone(withMalta.productId)).toMatchObject({ coversTrip: true, gaps: [] });
    expect(alone(without.productId)?.coversTrip ?? false).toBe(false);
    expect(body.atSea).toBeNull();
  });

  it("say which islands of the Caribbean nothing covers", async () => {
    await plan(["SX", "PR", "BS"]);
    const { body } = await search([{ port: "nassau", from: "2027-03-02", to: "2027-03-02" }, { port: "philipsburg", from: "2027-03-04", to: "2027-03-04" }, { port: "marigot", from: "2027-03-05", to: "2027-03-05" }, { port: "road-town", from: "2027-03-06", to: "2027-03-06" }]);
    expect(body.travellers[0].options[0].coversTrip).toBe(false);
    expect(body.travellers[0].options[0].gaps.map(({ place, firstDay, lastDay }: Record<string, unknown>) => [place, firstDay, lastDay]).sort()).toEqual([["MF", 5, 5], ["VG", 6, 6]]);
  });

  it("refuse ports that nobody knows", async () => {
    const sold = await plan(["MT"]);
    expect(await search([{ port: "atlantis" }])).toMatchObject({ status: 400, body: { code: "port_unknown" } });
    expect((await search([{ port: "valletta", place: "MT" }])).status).toBe(400);
    for (const call of [{ port: "atlantis" }, { place: "XX" }]) expect(await quote(sold, { calls: [call] })).toMatchObject({ status: 400, body: { code: "port_unknown" } });
  });

  it("offer nothing at sea without a record of that ship, whatever a plan or a network is called", async () => {
    await plan(["MT"], { name: "Maritime Europe at sea", countries: [{ ...country("MT"), networks: [{ name: "Maritime Seaborne", brand: null, mccMnc: [], tadig: "AAA01", technologies: ["4G"], certainty: "Confirmed" }] }] });
    expect(await atSea()).toEqual({ status: "NotConfirmed", plans: [] });
    expect(await atSea({ ship: { line: ship.line } })).toEqual({ status: "DetailsNeeded", plans: [] });
    expect(await atSea({ from: undefined, to: undefined, days: 7 })).toEqual({ status: "DetailsNeeded", plans: [] });
  });

  it("offer what is proven for the ship, the service and all days", async () => {
    await plan(["MT"]);
    const sold = await plan(["AQ"], { prices: { AUD: 4000 } });
    expect((await record(sold.sku, { service: "Combined" })).status).toBe(303);
    const { body, status } = await search([{ port: "valletta" }], { ship });
    expect(status).toBe(200);
    expect(body.atSea).toMatchObject({ status: "Confirmed", plans: [{ service: "Combined", provider: "Seaborne Mobile", plan: { id: sold.productId, versionId: sold.versionId, amount: 40, places: [] } }] });
    // Without the ship's prefix, accents and case it is the same ship.
    expect((await atSea({ ship: { line: "northern  star cruises", name: "AURÓRA" } })).status).toBe("Confirmed");
    for (const change of [{ ship: { ...ship, name: "Borealis" } }, { ship: { ...ship, line: "Another line" } }, { to: "2028-01-02", from: "2027-12-28" }]) expect(await atSea(change), JSON.stringify(change)).toEqual({ status: "NotConfirmed", plans: [] });
    expect(JSON.stringify(body)).not.toMatch(/evidence|ship list|p_\d/i);
    const nothing = await search([{ port: "valletta" }]);
    expect(Object.keys(body.atSea).sort()).toEqual([...schemas.EsimAtSea!.required!].sort());
    expect(Object.keys(body.atSea.plans[0]).sort()).toEqual([...schemas.EsimShipPlan!.required!].sort());
    expect(Object.keys(body.atSea.plans[0].plan).sort()).toEqual([...schemas.EsimPlan!.required!].sort());
    expect(nothing.body.atSea).toBeNull();
    now = new Date("2027-07-01T00:00:00.000Z");
    expect(await atSea({ from: "2027-08-01", to: "2027-08-07" })).toEqual({ status: "NotConfirmed", plans: [] });
  });

  it("sell a plan for a ship only for a cruise on it, and not for countries", async () => {
    const sold = await plan(["MT"]);
    const shore = await plan(["MT"]);
    await record(sold.sku);
    const shown = await client().send("GET", "/esims/plans?currency=AUD&place=MT");
    expect(shown.body.plans.map(({ id }: { id: string }) => id)).toEqual([shore.productId]);
    expect((await client().send("GET", `/esims/plans/${sold.productId}?currency=AUD`)).status).toBe(404);
    const cruise = { service: "AtSea", line: ship.line, ship: ship.name, ...week, calls: [{ port: "valletta", from: "2027-03-03", to: "2027-03-03" }] };
    for (const other of [undefined, { ...cruise, ship: "Borealis" }, { ...cruise, from: undefined, to: undefined, calls: [{ port: "valletta" }] }, { calls: cruise.calls.map(({ port }) => ({ port })) }]) {
      expect(await quote(sold, other), JSON.stringify(other)).toMatchObject({ status: 409, body: { code: "plan_unavailable" } });
    }
    const made = await quote(sold, cruise);
    expect(made).toMatchObject({ status: 201, body: { cruise: { service: "AtSea", line: ship.line, ship: ship.name, seaDays: 6, isInPortOnly: false, calls: [{ port: "Valletta", place: "MT", from: "2027-03-03", to: "2027-03-03" }] } } });
    // The proof is gone before the order.
    const [{ id }] = await database.db.query<{ id: number }>("select id from esim.ship_services") as [{ id: number }];
    expect((await staff(`/ships/${id}/withdraw`, { reason: "", kind: "unproven" })).status).toBe(400);
    expect((await staff(`/ships/${id}/withdraw`, { reason: "Contract ended", kind: "unproven" })).status).toBe(303);
    expect((await staff(`/ships/${id}/withdraw`, { reason: "Again", kind: "mistake" })).text).toContain("withdrawn before");
    expect(await client().send("POST", "/esims/orders", { quoteId: made.body.id, total: made.body.total, devicesAreReady: true })).toMatchObject({ status: 409, body: { code: "plan_unavailable" } });
    expect((await client().send("GET", "/esims/plans?currency=AUD&place=MT")).body.total).toBe(1);
    await expect(database.db.run("update esim.ship_services set ends_on = '2030-01-01'")).rejects.toThrow();
    await expect(database.db.run("delete from esim.ship_services")).rejects.toThrow();
  });

  it("sell a plan for countries again when its record was a mistake", async () => {
    const sold = await plan(["MT"]);
    await record(sold.sku);
    const count = async () => [(await client().send("GET", "/esims/plans?currency=AUD&place=MT")).body.total, (await client().send("GET", "/esims/places?currency=AUD")).body.countries.find(({ code }: { code: string }) => code === "MT").isAvailable];
    expect(await count()).toEqual([0, false]);
    const { id } = (await database.db.one<{ id: number }>("select id from esim.ship_services"))!;
    await staff(`/ships/${id}/withdraw`, { reason: "Wrong SKU", kind: "mistake" });
    expect(await count()).toEqual([1, true]);
    expect((await quote(sold)).status).toBe(201);
  });

  it("keep the cruise on the quote and the order, and that it is for ports only", async () => {
    const sold = await plan(["MT", "ES"]);
    const calls = [{ port: "barcelona", from: "2027-03-01", to: "2027-03-01" }, { place: "MT", from: "2027-03-03", to: "2027-03-04" }];
    const made = await quote(sold, { service: "Combined", line: ship.line, ship: ship.name, ...week, calls });
    const cruise = { service: "Combined", line: ship.line, ship: ship.name, ...week, seaDays: 4, isInPortOnly: true, calls: [{ port: "Barcelona", place: "ES", from: "2027-03-01", to: "2027-03-01" }, { port: null, place: "MT", from: "2027-03-03", to: "2027-03-04" }] };
    expect(made.body.cruise).toEqual(cruise);
    const placed = await client().send("POST", "/esims/orders", { quoteId: made.body.id, total: 5, devicesAreReady: true });
    expect(placed).toMatchObject({ status: 201, body: { cruise } });
    const short = await quote(sold, { calls: [{ port: "valletta" }] });
    expect(short.body.cruise).toMatchObject({ service: "InPort", line: null, ship: null, from: null, seaDays: null, isInPortOnly: true });
    expect((await quote(sold)).body.cruise).toBeNull();
    expectSchema(schemas.EsimCruise!, [made.body.cruise, short.body.cruise], "cruise");
    expect((await quote(sold, { ...week, calls: [{ port: "valletta", from: "2027-03-09", to: "2027-03-09" }] })).status).toBe(400);
  });

  it("can be off while other eSIMs are sold", async () => {
    const sold = await plan(["MT"]);
    const made = await quote(sold, { calls: [{ port: "valletta" }] });
    expect(made.status).toBe(201);
    const off = client({ esimCruisesEnabled: false });
    const no = { status: 404, body: { code: "cruises_off" } };
    const asked = { currency: "AUD", stops: [{ place: "MT" }], ...week, travellers: [{}] };
    const wanted = { currency: "AUD", devices: [{ count: 1, plans: [{ planId: sold.productId, versionId: sold.versionId }] }] };
    const ask = (body: object) => off.send("POST", "/esims/quotes", body, { "idempotency-key": randomUUID() });
    expect(await off.send("GET", "/esims/ports")).toMatchObject(no);
    for (const change of [{ stops: [{ port: "valletta" }] }, { ship }]) expect(await off.send("POST", "/esims/search", { ...asked, ...change })).toMatchObject(no);
    expect(await ask({ ...wanted, cruise: { calls: [{ port: "valletta" }] } })).toMatchObject(no);
    expect(await off.send("POST", "/esims/orders", { quoteId: made.body.id, total: made.body.total, devicesAreReady: true })).toMatchObject({ status: 409, body: { code: "plan_unavailable" } });
    expect((await off.send("POST", "/esims/search", asked)).body.plans).toHaveLength(1);
    expect((await ask(wanted)).status).toBe(201);
  });

  it("are looked after by staff who may", async () => {
    const sold = await plan(["MT"]);
    for (const [roles, allowed] of [[["esim-viewer"], false], [["esim-editor"], false], [["esim-publisher"], true]] as const) expect((await record(sold.sku, {}, [...roles])).status, roles[0]).toBe(allowed ? 303 : 403);
    for (const [change, text] of [[{ sku: "nope" }, "no product with this SKU"], [{ evidence: "" }, "where it says"], [{ endsOn: "2026-01-01" }, "days that fit"], [{ verifiedOn: "2027-05-01" }, "days that fit"], [{ ship: "!!" }, "the line and the ship"]] as [Record<string, string>, string][]) {
      const answer = await record(sold.sku, change);
      expect(answer.status).toBe(400);
      expect(answer.text).toContain(text);
    }
    const form = { form: randomUUID(), line: "L", ship: "S", sku: sold.sku, service: "AtSea", provider: "P", evidence: "E", startsOn: "2027-01-01", endsOn: "2027-12-31", verifiedOn: "2027-01-20", recheckOn: "2027-01-31" };
    await staff("/ships", form);
    await staff("/ships", form);
    expect((await database.db.one<{ count: number }>("select count(*) as count from esim.ship_services"))!.count).toBe(2);
    const shown = await staff("", undefined, ["esim-viewer"]);
    expect(shown.text).toContain("Seaborne Mobile");
    expect(shown.text).toContain(">Verify again</");
    expect(shown.text).not.toContain(`action="/staff/esims`);
    const port = { key: "test-port", name: "Test Port", place: "mt", aliases: "Old Town\nOld Town", seen: "0" };
    expect((await staff("/ports/new", port, ["esim-viewer"])).status).toBe(403);
    expect((await staff("/ports/new", { ...port, place: "QQ" }, ["esim-editor"])).status).toBe(400);
    expect((await staff("/ports/new", port, ["esim-editor"])).status).toBe(303);
    expect((await staff("/ports/new", port, ["esim-editor"])).status).toBe(409);
    expect((await staff("/ports/test-port", { ...port, name: "Other" }, ["esim-editor"])).status).toBe(409);
    expect((await client().send("GET", "/esims/ports")).body.ports.find(({ key }: { key: string }) => key === "test-port")).toMatchObject({ name: "Test Port", aliases: ["Old Town"], place: "MT", country: "Malta" });
  });

  it.each([
    [{ activation: "OnFirstUse", validityDays: 7 }, true], [{ activation: "OnFirstUse", validityDays: 6 }, false], [{ validityDays: null }, false],
    // Installed at home, the day before.
    [{ activation: "OnInstall", validityDays: 8 }, true], [{ activation: "OnInstall", validityDays: 7 }, false],
    // Bought 28 days before, with a day to spare.
    [{ activation: "OnAssignment", validityDays: 36 }, true], [{ activation: "OnAssignment", validityDays: 35 }, false], [{ activation: null, validityDays: 36 }, true], [{ activation: null, validityDays: 35 }, false],
  ] as const)("sell a plan at sea only when it lasts for the whole cruise: %o", async (change, isSold) => {
    const sold = await plan(["MT"], change);
    await record(sold.sku);
    expect((await atSea()).status).toBe(isSold ? "Confirmed" : "NotConfirmed");
    const cruise = { service: "AtSea", line: ship.line, ship: ship.name, ...week, calls: [{ port: "valletta" }] };
    const made = await quote(sold, cruise);
    expect(made.status).toBe(isSold ? 201 : 409);
    if (!isSold) expect(made.body.code).toBe("plan_unavailable");
  });

  it("record the product on sale when two accounts have its SKU", async () => {
    const sold = await plan(["MT"]);
    const other = (await database.db.one<{ id: number }>("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ('eSIM Go', 'second', 'Test', $1) returning id", [start]))!.id;
    const twin = async (id: string) => database.db.run("insert into esim.products (id, account_id, sku, created_at) values ($1, $2, $3, $4)", [id, other, sold.sku, start]);
    await twin("00000000-0000-4000-8000-000000000001");
    expect((await record(sold.sku)).status).toBe(303);
    expect(await database.db.query(`select product_id as id from esim.ship_services`)).toEqual([{ id: sold.productId }]);
    // Neither is on sale, so nobody can say which one is meant.
    const third = (await database.db.one<{ id: number }>("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ('eSIM Go', 'third', 'Test', $1) returning id", [start]))!.id;
    for (const [id, account] of [["00000000-0000-4000-8000-000000000002", other], ["00000000-0000-4000-8000-000000000003", third]]) await database.db.run("insert into esim.products (id, account_id, sku, created_at) values ($1, $2, 'twin', $3)", [id, account, start]);
    const unclear = await record("twin");
    expect(unclear.status).toBe(400);
    expect(unclear.text).toContain("more than one supplier account");
  });

  it("can be verified today, wherever staff are", async () => {
    const sold = await plan(["MT"]);
    now = new Date("2027-02-01T22:00:00.000Z");
    expect((await record(sold.sku, { verifiedOn: "2027-02-03" })).status).toBe(400);
    expect((await record(sold.sku, { verifiedOn: "2027-02-02" })).status).toBe(303);
    expect((await atSea()).status).toBe("Confirmed");
  });

  it("do not count a plan for a ship as one that staff have for those countries", async () => {
    const sold = await plan(["MT", "ES"]);
    await record(sold.sku);
    await database.db.run("truncate esim.unmet_searches");
    await search([{ place: "MT" }, { place: "ES" }]);
    const rows = await unmetSearches(database.db, now, { months: 1, kind: null, place: null }, 0, null);
    expect(rows).toMatchObject([{ kind: "NoPlan", places: ["ES", "MT"], plans: 0 }]);
  });

  it("are no longer than a year", async () => {
    const sold = await plan(["MT"]);
    const calls = [{ port: "valletta" }];
    expect((await quote(sold, { from: "2027-03-01", to: "2028-02-28", calls })).status).toBe(201);
    expect((await quote(sold, { from: "2027-03-01", to: "2028-02-29", calls })).status).toBe(400);
    expect((await quote(sold, { from: "2027-03-01", to: "2999-12-31", calls })).status).toBe(400);
  });

  it("count days at sea and compare names without signs", () => {
    expect(seaDaysOf("2027-03-01", "2027-03-07", [{ from: "2027-03-01", to: "2027-03-02" }, { from: "2027-03-02", to: "2027-03-02" }])).toBe(5);
    expect(seaDaysOf("2027-03-01", "2027-03-07", [{ from: null, to: null }])).toBeNull();
    expect(shipKey("Cunard ", "MS Queen-Mary 2")).toBe(shipKey("CUNARD", "queen mary 2"));
    expect(shipKey("Line", "海洋光谱号")).not.toBeNull();
    expect(shipKey("Line", "--")).toBeNull();
  });
});
