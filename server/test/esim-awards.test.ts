import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { awardEsims, reverseEarned } from "../src/esim/awards.ts";
import { deliverEsims } from "../src/esim/deliveries.ts";
import { findPaymentByProvider, settlePayment } from "../src/esim/payments.ts";
import { balanceOf } from "../src/rewards/ledger.ts";
import { leave } from "../src/rewards/members.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";
import { FakeStripe } from "./stripe-account.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const day = 24 * 60;

describe("points that eSIMs earn", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let stripe = new FakeStripe();
  let ann: string;
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    now = start;
    [supplier, stripe] = [new FakeEsimGo(), new FakeStripe()];
    supplier.now = () => now;
    await database.db.run("truncate esim.orders, esim.quotes, booking.operational_cases, consumer.customers, fx.rates cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    // 5 points for AUD 1.
    await rule(5);
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, 'ann', 'Active', 'en-AU', 'AUD', $2, 'x', $2, $2)`, [randomUUID(), start]);
    ann = await customerIdOf(database.db, "ann");
  });
  const rule = (percentage: number, { maximum = null, provider = null, at = "2026-12-01" }: { maximum?: number | null; provider?: string | null; at?: string } = {}) => database.db.run(
    "insert into rewards.earning_rules (request_id, product, provider, percentage, maximum_points, starts_at, reason, created_by, created_at) values (gen_random_uuid(), 'Esim', $1, $2, $3, $4, 'x', 'staff-1', $4)", [provider, percentage, maximum, at]);
  const join = async (points = 1000) => { await joinProgramme(database.db, ann); if (points) await givePoints(database.db, ann, points); };
  const settings = () => ({ now: () => now, esims: supplier.settings, esimPayments: stripe.settings });
  const services = (change: object = {}) => ({ ...testServices(database.db), ...settings(), ...change });
  const client = () => testClient(database.db, settings()).as("ann");
  const buy = async (amounts: number[], { points = 0, currency = "AUD", scale = 100 } = {}) => {
    const plans = [];
    for (const amount of amounts) plans.push(await sell(database.db, now, ["FR"], { prices: { [currency]: amount } }));
    const { body: quote } = await client().send("POST", "/esims/quotes", { currency, devices: plans.map(({ productId, versionId }) => ({ count: 1, plans: [{ planId: productId, versionId }] })) }, { "idempotency-key": randomUUID() });
    const placed = await client().send("POST", "/esims/orders", { quoteId: quote.id, total: quote.total, devicesAreReady: true, ...(points ? { points, toPay: quote.total - points / 100 } : {}) });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    if (placed.body.status !== "Paid") {
      await client().send("POST", `/esims/orders/${placed.body.id}/payment`, { returnTo: "app" });
      stripe.pay();
      await settlePayment(services(), (await findPaymentByProvider(database.db, stripe.only.id))!);
    }
    return { total: amounts.reduce((sum, one) => sum + one, 0) / scale, plans, units: (placed.body.units as { id: string }[]).map(({ id }) => id), reference: placed.body.reference as string };
  };
  const after = async (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); await awardEsims(services()); };
  const balance = () => balanceOf(database.db, ann);
  const award = () => database.db.one<{ outcome: string; paid_aud: number; counted: number | null; points: number }>("select outcome, paid_aud, counted, points from rewards.esim_awards order by id desc limit 1");
  const shares = async () => (await database.db.query<{ points: number }>("select w.points from rewards.esim_award_units w join esim.order_units u on u.id = w.unit_id order by w.award_id, u.number")).map(({ points }) => points);

  it("are 5 for each AUD of the money, shared out, and go back with a refund", async () => {
    await join();
    const { units } = await buy([3000, 3000], { points: 1000 });
    await after(9);
    expect(await award()).toBeUndefined();
    await after(1);
    expect([await award(), await shares()]).toEqual([{ outcome: "Earned", paid_aud: 50, counted: 50, points: 250 }, [125, 125]]);
    // Nothing before it is delivered.
    expect(await balance()).toEqual({ available: 0, pending: 0, reserved: 1000 });
    await deliverEsims(services());
    for (const _ of [1, 2]) await after(1);
    expect(await balance()).toEqual({ available: 0, pending: 250, reserved: 0 });
    const { body: { items } } = await client().send("GET", "/me/rewards/activity");
    expect(items.slice(0, 2)).toMatchObject([{ kind: "Pending", points: 125, booking: null, esim: { name: expect.stringMatching(/^Plan/) } }, { kind: "Pending", points: 125 }]);
    await after(30 * day - 20);
    expect(await balance()).toMatchObject({ available: 0, pending: 250 });
    const back = async (unit: string, minor: number) => {
      if (minor > 0) {
        await database.db.run(
          `insert into esim.refunds (id, unit_id, order_id, cause, status, value_minor, money_minor, points, provider_amount, provider_id, reason, created_by, created_at, ended_at)
           select gen_random_uuid(), id, order_id, 'Staff', 'Succeeded', $2, $2, 0, $2, 're_' || gen_random_uuid(), 'x', 'staff-1', $3, $3 from esim.order_units where id = $1`, [unit, minor, now]);
      }
      return database.db.transaction((tx) => reverseEarned(tx, unit, now));
    };
    // Two refunds of a half each, and the second told twice.
    expect([await back(units[0]!, 1250), await back(units[0]!, 1250), await back(units[0]!, 0)]).toEqual([62, 63, 0]);
    expect(await balance()).toMatchObject({ available: 0, pending: 125 });
    for (const _ of [1, 2]) await after(30);
    expect(await balance()).toMatchObject({ available: 125, pending: 0 });
    // Points that were spent meanwhile are owed.
    await givePoints(database.db, ann, -100);
    expect(await back(units[1]!, 2500)).toBe(125);
    expect(await balance()).toMatchObject({ available: -100, pending: 0 });
    await expect(back(units[1]!, 2501)).rejects.toThrow("more goes back");
  });

  it("are 300 for the same order without points", async () => {
    await join(0);
    await buy([3000, 3000]);
    await after(10);
    expect([await award(), await shares()]).toMatchObject([{ points: 300 }, [150, 150]]);
  });

  it("are counted in AUD by the rate of the quote, once for the order", async () => {
    await join(0);
    await database.db.run("insert into fx.rates (source, currency, per_eur, as_of, created_at) values ('ECB', 'AUD', 1.6, '2027-01-31', $1), ('ECB', 'USD', 1.1, '2027-01-31', $1)", [new Date(start.getTime() - 60_000)]);
    await buy([999, 1999, 333], { currency: "USD" });
    await after(10);
    // USD 33.31 at 1.6 / 1.1 is AUD 48.45, which at 5% and 100 points for AUD 1 is 242.25.
    expect(await award()).toEqual({ outcome: "Earned", paid_aud: 48.45, counted: 48.45, points: 242.25 });
    expect(await shares()).toEqual([72.653, 145.379, 24.218]);
    await database.db.run("insert into rewards.earning_settings (request_id, product, basis, rounding, without_breakdown, paid_with_points, starts_at, reason, created_by, created_at) values (gen_random_uuid(), 'Esim', 'Gross', 'Down', 'Gross', 'Count', $1, 'x', 'x', $1)", [now]);
    now = new Date(now.getTime() + 60_000);
    await buy([999, 1999, 333], { currency: "USD" });
    await after(10);
    expect([await award(), (await shares()).slice(3)]).toMatchObject([{ points: 242 }, [73, 145, 24]]);
  });

  it("never come from points, whatever the settings say about hotels", async () => {
    await join(6000);
    await database.db.run("insert into rewards.earning_settings (request_id, basis, rounding, without_breakdown, paid_with_points, starts_at, reason, created_by, created_at) values (gen_random_uuid(), 'Gross', 'Down', 'Gross', 'Count', '2026-12-01', 'x', 'x', '2026-12-01')");
    await buy([3000], { points: 3000 });
    await after(10);
    expect(await award()).toEqual({ outcome: "TooSmall", paid_aud: 0, counted: 0, points: 0 });
  });

  it("go only to what was delivered", async () => {
    await join(0);
    const { plans } = await buy([1000, 2000]);
    supplier.change = (answer) => ({ ...answer, isValid: !answer.lines.some(({ sku }) => sku === plans[1]!.sku) });
    for (const _ of [1, 2, 3, 4]) { await deliverEsims(services()); await after(31); }
    expect(await database.db.query("select status from esim.fulfilments order by status")).toEqual([{ status: "Delivered" }, { status: "Failed" }]);
    expect([await shares(), await balance()]).toEqual([[50, 100], { available: 0, pending: 50, reserved: 0 }]);
  });

  it("depend on who was a member, and on what was in force when it was quoted", async () => {
    await buy([3000]);
    await after(10);
    expect(await award()).toMatchObject({ outcome: "NotMember", counted: null });
    await join(0);
    await rule(10, { provider: "eSIM Go", maximum: 200 });
    await buy([3000]);
    // None of this counts for what was quoted before.
    now = new Date(now.getTime() + 60_000);
    await rule(0, { provider: "eSIM Go", at: now.toISOString() });
    await leave({ db: database.db, now: () => now }, ann);
    await after(10);
    expect(await award()).toMatchObject({ outcome: "Earned", points: 200 });
    await joinProgrammeAgain();
    await buy([3000]);
    await after(10);
    expect(await award()).toMatchObject({ outcome: "NoRule" });
    await database.db.run("insert into rewards.programme_changes (request_id, is_running, reason, created_by, created_at) values (gen_random_uuid(), false, 'x', 'x', $1)", [now]);
    await buy([3000]);
    await after(10);
    expect(await award()).toMatchObject({ outcome: "NotRunning" });
    // What was earned before the pause still becomes the member's.
    await deliverEsims(services());
    await after(1);
    expect(await balance()).toMatchObject({ pending: 200 });
    await after(30 * day);
    expect(await balance()).toMatchObject({ available: 200, pending: 0 });
  });
  const joinProgrammeAgain = () => database.db.run("insert into rewards.membership_events (customer_id, action, terms_version, created_at) values ($1, 'Joined', 1, $2)", [ann, now]);

  it("are given once by jobs at the same time, and wait while the money is disputed or points are switched off", async () => {
    await join(0);
    await buy([3000]);
    await deliverEsims(services());
    now = new Date(now.getTime() + 20 * 60_000);
    await awardEsims(services({ rewardsEnabled: false }));
    expect(await award()).toBeUndefined();
    await Promise.all([1, 2, 3, 4].map(() => awardEsims(services())));
    await Promise.all([1, 2, 3, 4].map(() => awardEsims(services())));
    expect(await balance()).toMatchObject({ pending: 150 });
    await database.db.run("update esim.payments set is_disputed = true");
    await after(31 * day);
    expect(await balance()).toMatchObject({ pending: 150, available: 0 });
    await database.db.run("update esim.payments set is_disputed = false");
    await Promise.all([after(day + 1), awardEsims(services())]);
    await after(day + 1);
    expect(await balance()).toMatchObject({ pending: 0, available: 150 });
    expect(console.error).not.toHaveBeenCalled();
  });

  it("are guarded by the database, and leave a closed account alone", async () => {
    await join(0);
    const { units: [unit] } = await buy([3000]);
    await after(10);
    const entry = (kind: string, pending: number, available = 0) => database.db.run(
      "insert into rewards.entries (customer_id, number, kind, pending, available, reserved, dedupe_key, created_at, earned_unit_id) values ($1, 99, $2, $3, $4, 0, $5, $6, $7)", [ann, kind, pending, available, randomUUID(), now, unit]);
    await expect(entry("Pending", 150)).rejects.toThrow("does not agree");
    await deliverEsims(services());
    await expect(entry("Pending", 151)).rejects.toThrow("does not agree");
    await expect(entry("Reversed", -1)).rejects.toThrow("does not agree");
    await expect(entry("Forfeited", -1)).rejects.toThrow("earned_unit_check");
    for (const sql of ["update rewards.esim_awards set points = 1", "delete from rewards.esim_award_units"]) await expect(database.db.run(sql)).rejects.toThrow("append-only");
    await database.db.run("update consumer.customers set status = 'Closed', closed_at = $1", [now]);
    await after(1);
    expect(await balance()).toMatchObject({ pending: 0 });
    expect(await database.db.transaction((tx) => reverseEarned(tx, unit!, now))).toBe(0);
  });

  it("are shown to staff for each order and eSIM", async () => {
    await join();
    const { reference } = await buy([3000, 3000], { points: 1000 });
    await deliverEsims(services());
    for (const _ of [1, 2]) await after(10);
    const app = createAdminApp({ ...services(), authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: ["rewards-manager"], needsTwoStep: false }) }, {} as StaffSignIn);
    const text = await (await app.request(`https://admin.example.test/staff/rewards/members/${ann}`)).text();
    for (const shown of ["Paid eSIMs", reference, "5% of AUD 25.00", "125, 125", "AUD 50.00"]) expect(text).toContain(shown);
    const rules = await (await app.request("https://admin.example.test/staff/rewards/settings")).text();
    expect(rules).toContain("<div>eSIMs</div>");
  });
});
