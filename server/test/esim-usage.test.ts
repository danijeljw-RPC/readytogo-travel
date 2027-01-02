import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { type Email, renderText } from "../src/email/layout.ts";
import { deliverEsims } from "../src/esim/deliveries.ts";
import { refundByStaff } from "../src/esim/refunds.ts";
import { sendUsageAlerts } from "../src/esim/usage.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const hour = 3_600_000;
const key = "esim-go-key";

describe("the use of eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let emails: Email[] = [];
  beforeEach(async () => {
    vi.restoreAllMocks();
    [now, supplier, emails] = [start, new FakeEsimGo(), []];
    supplier.now = () => now;
    await database.db.run(`truncate esim.orders, esim.quotes, esim.usage_reports, booking.operational_cases, booking.notification_outbox, consumer.customers cascade`);
    await database.db.run(`delete from auth."user" where id = 'ann'`);
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ('ann', 'Ann', 'ann@example.com', true, '')`);
    for (const subject of ["ann", "ben"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
    }
    const ann = await customerIdOf(database.db, "ann");
    await joinProgramme(database.db, ann);
    await givePoints(database.db, ann, 20_000);
  });
  const settings = (change: object = {}) => ({ now: () => now, esims: supplier.settings, webhooks: { ...testServices(database.db).webhooks, esimGoKeys: [key] }, ...change });
  const services = () => ({ ...testServices(database.db), ...settings() });
  const as = (subject: string | null, change: object = {}) => testClient(database.db, settings(change)).as(subject);
  const later = (ms: number) => { now = new Date(now.getTime() + ms); };
  const delivered = async (count = 1) => {
    const { productId, versionId } = await sell(database.db, now, ["FR"], { prices: { AUD: 3000 } });
    const quote = (await as("ann").send("POST", "/esims/quotes", { currency: "AUD", devices: [{ count, plans: [{ planId: productId, versionId }] }] }, { "idempotency-key": randomUUID() })).body;
    const { body } = await as("ann").send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, points: count * 3000, toPay: 0 });
    await deliverEsims(services());
    return (body.units as { id: string }[]).map(({ id }) => id);
  };
  const boughtAs = async (unit: string) => (await database.db.one<{ iccid: string; sku: string }>("select d.iccid, o.sku from esim.delivered_esims d join esim.supplier_orders o on o.id = d.supplier_order_id where d.unit_id = $1", [unit]))!;
  const bodyFor = async (unit: string, left: number, bundle: object = {}, rest: object = {}) => {
    const { iccid, sku: name } = await boughtAs(unit);
    return JSON.stringify({
      iccid, alertType: "Utilisation",
      bundle: { id: "1", name, initialQuantity: 5e9, remainingQuantity: left, startTime: start.toISOString(), endTime: new Date(start.getTime() + 240 * hour).toISOString(), reference: `a-${iccid}`, unlimited: false, ...bundle }, ...rest,
    });
  };
  const post = (body: string, { id = randomUUID() as string, signature = createHmac("sha256", key).update(body).digest("base64"), change = {} } = {}) =>
    as(null, change).send("POST", "/webhooks/esim-go", body, { "x-webhook-id": id, "x-signature-sha256": signature });
  const report = async (unit: string, left: number, bundle: object = {}) => expect((await post(await bodyFor(unit, left, bundle))).status).toBe(200);
  const list = async () => (await as("ann").send("GET", "/esims/mine")).body.esims as any[];
  const wants = (unit: string, lowData: boolean, ending: boolean, who = "ann") => as(who).send("PUT", `/esims/mine/${unit}/alerts`, { lowData, ending });
  const sendNews = async () => {
    emails = [];
    await sendUsageAlerts(services());
    await deliverCustomerMessages({ ...services(), sendCustomerMessage: customerMessageSender(async (email) => { emails.push(email); return { sent: true, reference: "m" }; }, database.db, "https://app.example.test/esims/mine") });
    return emails.map(({ subject }) => subject);
  };

  it("is unknown until the supplier says, and then shown with its time", async () => {
    const [unit, other] = await delivered(2) as [string, string];
    const [before] = await list();
    expect(before).toMatchObject({ state: "Ready", usage: null, checkedAt: null, alerts: { lowData: false, ending: false } });
    later(hour);
    await report(unit, 2.5e9);
    const at = now.toISOString();
    later(72 * hour);
    const after = (await list()).find(({ unit: { id } }) => id === unit);
    const ends = new Date(start.getTime() + 240 * hour).toISOString();
    expect(after).toMatchObject({ state: "Active", isInstalled: true, checkedAt: at, usage: { totalMegabytes: 5000, leftMegabytes: 2500, isUnlimited: false, startsAt: start.toISOString(), endsAt: ends } });
    // What unlimited means is part of the plan. A number here would look like a limit.
    await report(other, 2e9, { unlimited: true, startTime: null, endTime: null });
    const unlimited = (await list()).find(({ unit: { id } }) => id === other);
    expect(unlimited).toMatchObject({ state: "Active", usage: { totalMegabytes: null, leftMegabytes: null, isUnlimited: true, startsAt: null, endsAt: null } });
    // An old answer does not keep a plan going that is over.
    later(240 * hour);
    expect((await list()).find(({ unit: { id } }) => id === unit)).toMatchObject({ state: "Expired", checkedAt: at });
    // Somebody looks: the supplier is asked, also when it told us first.
    const { iccid } = await boughtAs(other);
    supplier.plans[iccid] = { state: "active", isUnlimited: null, initialBytes: 1e9, remainingBytes: 1.5e6, startsAt: start };
    const { body } = await as("ann").send("GET", `/esims/mine/${other}`);
    expect(body).toMatchObject({ checkedAt: now.toISOString(), usage: { totalMegabytes: 1000, leftMegabytes: 1.5, isUnlimited: null } });
    expectSchema(schemas.EsimUsage!, [after.usage, unlimited.usage, body.usage], "usage");
  });

  it("counts a report once, and never goes back to an older one", async () => {
    const [unit] = await delivered() as [string];
    const left = async () => { const [one] = await list(); return [one.usage.leftMegabytes, one.checkedAt]; };
    const [first, id] = [await bodyFor(unit, 1e9), randomUUID()];
    later(hour);
    expect((await post(first, { id })).status).toBe(200);
    const seen = await left();
    expect(seen).toEqual([1000, now.toISOString()]);
    later(hour);
    // The same again, the same with another number, and one that was late.
    expect((await post(first, { id })).status).toBe(200);
    expect((await post(first)).status).toBe(200);
    await report(unit, 4e9);
    expect(await left()).toEqual(seen);
    // What is asked for can be older than what was just told.
    const { iccid } = await boughtAs(unit);
    supplier.plans[iccid] = { state: "active", initialBytes: 5e9, remainingBytes: 2e9 };
    expect((await as("ann").send("GET", `/esims/mine/${unit}`)).body.usage.leftMegabytes).toBe(1000);
    await report(unit, 0);
    expect((await list())[0]).toMatchObject({ state: "Used", usage: { leftMegabytes: 0 } });
    expect(await database.db.one("select count(*) as n from esim.usage_reports")).toEqual({ n: 4 });
    later(91 * 24 * hour);
    await sendUsageAlerts(services());
    expect(await database.db.one("select count(*) as n from esim.usage_reports")).toEqual({ n: 0 });
  });

  it("stays used up when the supplier still gives an older answer", async () => {
    const [unit] = await delivered() as [string];
    const { iccid } = await boughtAs(unit);
    supplier.plans[iccid] = { state: "Active", initialBytes: 5e9, remainingBytes: 1e6, isUnlimited: false, endsAt: new Date(start.getTime() + 240 * hour) };
    const look = async () => (await as("ann").send("GET", `/esims/mine/${unit}`)).body;
    expect(await look()).toMatchObject({ state: "Active", usage: { leftMegabytes: 1 } });
    later(hour);
    await report(unit, 0);
    expect(await look()).toMatchObject({ state: "Used", usage: { leftMegabytes: 0 } });
    expect(await list()).toMatchObject([{ state: "Used" }]);
  });

  it("goes on for those whose plan was known by its number before", async () => {
    const [unit] = await delivered() as [string];
    await report(unit, 4e9);
    const migration = readFileSync("db/migrations/0063_esim_top_ups.sql", "utf8");
    await database.db.run("update esim.esim_states set assignment = '1'");
    await database.db.run(migration.match(/^update esim\.esim_states .*;$/m)![0]);
    await report(unit, 3e9);
    expect((await list())[0].usage.leftMegabytes).toBe(3000);
    const { iccid } = await boughtAs(unit);
    expect(await database.db.query("select assignment from esim.esim_states")).toEqual([{ assignment: `a-${iccid}` }]);
  });

  it("is only taken from the supplier, and only for our eSIM and its plan", async () => {
    const [unit] = await delivered() as [string];
    const body = await bodyFor(unit, 1e9);
    for (const signature of ["", "x", createHmac("sha256", "other").update(body).digest("base64"), createHmac("sha256", key).update(body).digest("hex")]) {
      expect((await post(body, { signature })).status).toBe(401);
    }
    expect((await post(body, { id: "1" })).status).toBe(400);
    expect((await post(body, { change: { webhooks: { ...services().webhooks, esimGoKeys: [] } } })).status).toBe(404);
    for (const other of [
      await bodyFor(unit, 1e9, { name: "another" }), await bodyFor(unit, 1e9, {}, { iccid: "8900000000000099999" }), await bodyFor(unit, 1e9, {}, { alertType: "FirstAttachment" }),
      await bodyFor(unit, 1e9, { remainingQuantity: null }), await bodyFor(unit, -1), JSON.stringify({ alertType: "Utilisation" }), JSON.stringify({ alertType: "Balance", bundle: null }),
    ]) expect((await post(other)).status).toBe(200);
    expect((await list())[0]).toMatchObject({ state: "Ready", usage: null });
  });

  it("is written about once, and only to those who asked", async () => {
    const [unit, quiet] = await delivered(2) as [string, string];
    expect((await wants(unit, true, true, "ben")).status).toBe(404);
    const { body } = await wants(unit, true, false);
    expect(body.alerts).toEqual({ lowData: true, ending: false });
    expectSchema(schemas.MyEsim!.properties!.alerts!, [body.alerts], "alerts");
    await report(unit, 1.01e9);
    await report(quiet, 0.5e9);
    expect(await sendNews()).toEqual([]);
    await report(unit, 1e9);
    await Promise.all([sendUsageAlerts(services()), sendUsageAlerts(services())]);
    expect(await sendNews()).toEqual(["Your eSIM is running low on data"]);
    expect(emails[0]).toMatchObject({ to: "ann@example.com", button: { url: `https://app.example.test/esims/mine/${unit}` } });
    expect(renderText(emails[0]!)).toMatch(/1 GB of 5 GB/);
    expect(renderText(emails[0]!)).toMatch(/11 Feb 2027 00:00 UTC/);
    expect(renderText(emails[0]!)).not.toMatch(/89000000000000|MATCH-|RTGE/);
    // Less is left, and it was switched off and on: no second one.
    await report(unit, 0);
    await wants(unit, false, false);
    await wants(unit, true, true);
    expect(await sendNews()).toEqual([]);
    later(215 * hour);
    expect(await sendNews()).toEqual([]);
    later(hour);
    expect(await sendNews()).toEqual(["Your eSIM plan ends soon"]);
    expect(await sendNews()).toEqual([]);
  });

  it("is not written about when it is over, refunded or unlimited, and sooner for short plans", async () => {
    const [gone, back, unlimited, short] = await delivered(4) as [string, string, string, string];
    for (const unit of [gone, back, unlimited, short]) await wants(unit, true, true);
    await report(gone, 1e8, { endTime: new Date(start.getTime() + hour).toISOString() });
    await report(back, 1e8);
    await report(unlimited, 0, { unlimited: true });
    await report(short, 4e9, { endTime: new Date(start.getTime() + 24 * hour).toISOString() });
    await refundByStaff(services(), back, 3000, { id: randomUUID(), reason: "x", by: "staff" });
    later(17 * hour);
    expect(await sendNews()).toEqual([]);
    later(hour);
    expect(await sendNews()).toEqual(["Your eSIM plan ends soon"]);
    expect(emails[0]!.button!.url).toContain(short);
  });

  it("is left alone when it is no longer wanted by the time that it would be sent", async () => {
    const [unit] = await delivered() as [string];
    await wants(unit, true, false);
    await report(unit, 0);
    await sendUsageAlerts(services());
    await wants(unit, false, false);
    expect(await sendNews()).toEqual([]);
    // It never went out, so it still can. Once it has, it does not come again.
    await wants(unit, true, false);
    expect(await sendNews()).toHaveLength(1);
    await wants(unit, false, false);
    await wants(unit, true, false);
    expect(await sendNews()).toEqual([]);
  });
});
