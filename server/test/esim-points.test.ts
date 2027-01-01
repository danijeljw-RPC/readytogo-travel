import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { smallestCharge } from "../src/esim/payable.ts";
import { expireOrders } from "../src/esim/orders.ts";
import { type PricedQuote, pointsLimits, pointsProblem, share, worthOfPoints } from "../src/esim/points.ts";
import { exposure } from "../src/rewards/ledger.ts";
import { FakeEsimGo, trustSupplier } from "./esim-supplier.ts";
import { clearShop, sell } from "./esim-shop.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { schemas, expectSchema } from "./openapi.ts";
import { customerIdOf, emptyTables, givePoints, joinProgramme, setUpProgramme } from "./points-at-checkout.ts";

const start = new Date("2027-02-01T00:00:00.000Z");
const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

describe("points for eSIMs", () => {
  const database = useDatabase();
  let now = start;
  let supplier = new FakeEsimGo();
  let ann: string;
  beforeEach(async () => {
    now = start;
    await database.db.run("truncate esim.orders, esim.quotes, consumer.customers, fx.rates cascade");
    await database.db.run(emptyTables);
    await clearShop(database.db);
    supplier = new FakeEsimGo();
    await trustSupplier(database.db, start);
    await setUpProgramme(database.db);
    for (const subject of ["ann", "bo"]) {
      await database.db.run(
        `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
         values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [randomUUID(), subject, start]);
      await joinProgramme(database.db, await customerIdOf(database.db, subject));
    }
    ann = await customerIdOf(database.db, "ann");
  });
  const client = (subject = "ann", change: object = {}) => testClient(database.db, { now: () => now, esims: supplier.settings, ...change }).as(subject);
  const quote = async (amounts: number[], currency = "AUD", change: object = {}) => {
    const plans = [];
    for (const amount of amounts) plans.push(await sell(database.db, start, ["FR"], { prices: { [currency]: amount } }));
    const made = await client("ann", change).send("POST", "/esims/quotes", { currency, devices: [{ count: 1, plans: plans.map(({ productId, versionId }) => ({ planId: productId, versionId })) }] }, { "idempotency-key": randomUUID() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body as { id: string; total: number };
  };
  const options = async (id: string, points?: number, change: object = {}) => (await client("ann", change).send("GET", `/esims/quotes/${id}/points${points ? `?points=${points}` : ""}`)).body;
  const order = ({ id, total }: { id: string; total: number }, points: number, toPay?: number, change: object = {}, subject = "ann") =>
    client(subject, change).send("POST", "/esims/orders", { quoteId: id, total, points, toPay, devicesAreReady: true });
  const balance = async () => (await database.db.one<object>(`select sum(available) as available, sum(reserved) as reserved from rewards.entries where customer_id = $1`, [ann]))!;
  const units = (body: { units: { money: number; pointsValue: number; points: number }[] }) => body.units.map(({ money, pointsValue, points }) => [money, pointsValue, points]);

  it("show what they can do before anything is ordered", async () => {
    await givePoints(database.db, ann, 2500.5);
    const made = await quote([3000, 3000]);
    const shown = await options(made.id);
    expect(shown).toEqual({ currency: "AUD", total: 60, balance: 2500, pointsPerAud: 100, reasonCode: null, smallest: 100, largestWithPayment: 5950, all: 6000, choice: null });
    const chosen = await options(made.id, 1000);
    expect(chosen.choice).toEqual({ points: 1000, reasonCode: null, value: 10, toPay: 50 });
    const few = await options(made.id, 99);
    expect(few.choice).toEqual({ points: 99, reasonCode: "points_too_few", value: 0, toPay: 60 });
    expect((await options(made.id, 2501)).choice.reasonCode).toBe("points_too_many");
    expect(await client("bo").send("GET", `/esims/quotes/${made.id}/points`)).toMatchObject({ status: 404, body: { code: "quote_not_found" } });
    for (const wrong of ["0", "1.5", "x"]) expect((await client().send("GET", `/esims/quotes/${made.id}/points?points=${wrong}`)).status).toBe(400);
    const tiny = await options((await quote([120])).id);
    expect(tiny).toMatchObject({ smallest: 100, largestWithPayment: null, all: 120 });
    const off = await options(made.id, 5, { pointsAtCheckoutEnabled: false });
    expect(off).toMatchObject({ balance: 2500, reasonCode: "points_off", smallest: null, all: null, choice: null });
    const unset = await quote([500], "AUD", { pointsAtCheckoutEnabled: false });
    expect(await options(unset.id)).toMatchObject({ reasonCode: "points_off", pointsPerAud: null });
    await database.db.run("insert into rewards.membership_events (customer_id, action, created_at) values ($1, 'Left', $2)", [ann, start]);
    expect(await options(made.id)).toMatchObject({ reasonCode: "points_not_a_member" });
    expect(await order(made, 1000, 50)).toMatchObject({ status: 409, body: { code: "points_not_a_member" } });
    expectSchema(schemas.EsimPoints!, [shown, chosen, few, tiny, off, await options(unset.id)], "points");
  });

  it("are held with the order, in the same shares for each unit every time", async () => {
    await givePoints(database.db, ann, 5000);
    const placed = await order(await quote([3000, 3000]), 1000, 50);
    expect(placed).toMatchObject({ status: 201, body: { status: "AwaitingPayment", total: 60, toPay: 50, points: 1000 } });
    expect(units(placed.body)).toEqual([[25, 5, 500], [25, 5, 500]]);
    expect(await balance()).toEqual({ available: 4000, reserved: 1000 });
    const uneven = await order(await quote([1000, 1000, 1000, 1]), 1000, 20.01);
    expect(units(uneven.body)).toEqual([[6.67, 3.33, 333], [6.67, 3.33, 333], [6.67, 3.33, 333], [0, 0.01, 1]]);
    expect(await balance()).toEqual({ available: 3000, reserved: 2000 });
    expect(await exposure(database.db, now)).toMatchObject({ reserved: 2000, reservedAud: 20 });
    const { body } = await client().send("GET", "/me/rewards/activity");
    expect(body.items[0]).toMatchObject({ kind: "Reserved", points: -1, booking: null, esim: { orderId: uneven.body.id, name: expect.stringMatching(/^Plan/) } });
    expectSchema(schemas.PointsEntry!.properties!.esim!, body.items.map((item: { esim: unknown }) => item.esim), "esim");
    expectSchema(schemas.EsimOrder!.properties!.points!, [placed.body.points], "points");
  });

  it("need the customer's word on what is left, and are never changed to what fits", async () => {
    await givePoints(database.db, ann, 7000);
    const made = await quote([3000, 3000]);
    for (const [points, toPay, code] of [[1000, 49.99, "total_mismatch"], [99, 59.01, "points_too_few"], [5951, 0.49, "points_leave_too_little"], [6001, 0, "points_exceed_price"], [7001, 0, "points_too_many"]] as const) {
      expect(await order(made, points, toPay), code).toMatchObject({ status: 409, body: { code } });
    }
    expect((await order(made, 1000)).status).toBe(400);
    expect(await order(made, 1000, 50, { rewardsEnabled: false })).toMatchObject({ status: 409, body: { code: "points_off" } });
    expect(await balance()).toEqual({ available: 7000, reserved: 0 });
    expect((await order(made, 5950, 0.5)).body).toMatchObject({ toPay: 0.5, status: "AwaitingPayment" });
    expect(await order(made, 5950, 0.5)).toMatchObject({ status: 200 });
    expect(await order(made, 1000, 50)).toMatchObject({ status: 409, body: { code: "order_already_placed" } });
    expect(await balance()).toEqual({ available: 1050, reserved: 5950 });
  });

  it("can pay for everything, and then no payment is asked for", async () => {
    await givePoints(database.db, ann, 6000);
    const placed = await order(await quote([3000, 2999]), 5999, 0);
    expect(placed.body).toMatchObject({ status: "Paid", toPay: 0, points: 5999 });
    expect(await database.db.query("select status, reason, created_by from esim.order_events")).toEqual([{ status: "Paid", reason: "paid_with_points", created_by: "customer" }]);
    now = later(60);
    await expireOrders({ ...testServices(database.db), now: () => now });
    expect(await client().send("POST", `/esims/orders/${placed.body.id}/cancellation`)).toMatchObject({ status: 409, body: { code: "order_not_cancellable" } });
    expect(await balance()).toEqual({ available: 1, reserved: 5999 });
  });

  it("come back once, when the order is given up or not paid in time", async () => {
    await givePoints(database.db, ann, 3000);
    const [first, second, third] = [await order(await quote([3000]), 1000, 20), await order(await quote([3000]), 1000, 20), await order(await quote([3000]), 0)];
    const cancel = (id: string, subject = "ann") => client(subject).send("POST", `/esims/orders/${id}/cancellation`);
    expect(await cancel(first.body.id, "bo")).toMatchObject({ status: 404, body: { code: "order_not_found" } });
    const answers = await Promise.all([1, 2, 3].map(() => cancel(first.body.id)));
    expect(answers.map(({ status, body }) => [status, body.status])).toEqual(Array(3).fill([200, "Cancelled"]));
    expect(await balance()).toEqual({ available: 2000, reserved: 1000 });
    const expire = () => expireOrders({ ...testServices(database.db), now: () => now });
    now = later(29);
    await expire();
    expect((await client().send("GET", `/esims/orders/${second.body.id}`)).body.status).toBe("AwaitingPayment");
    now = later(30);
    await Promise.all([expire(), expire()]);
    for (const { body } of [second, third]) expect((await client().send("GET", `/esims/orders/${body.id}`)).body.status).toBe("Expired");
    expect(await balance()).toEqual({ available: 3000, reserved: 0 });
    expect(await database.db.query("select reason, count(*) as count from esim.order_events group by reason order by reason")).toEqual([
      { reason: "customer_cancelled", count: 1 }, { reason: "not_paid_in_time", count: 2 }, { reason: "placed", count: 3 }]);
    expect(await cancel(second.body.id)).toMatchObject({ status: 409, body: { code: "order_not_cancellable" } });
  });

  it("are never spent twice, whoever asks at once", async () => {
    await givePoints(database.db, ann, 1500);
    const quotes = [await quote([3000]), await quote([3000]), await quote([3000])];
    const answers = await Promise.all(quotes.map((made) => order(made, 1000, 20)));
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    expect(answers.find(({ status }) => status === 409)!.body.code).toBe("points_too_many");
    expect(await balance()).toEqual({ available: 500, reserved: 1000 });
    const own = answers.find(({ status }) => status === 201)!.body;
    expect(await client("bo").send("GET", `/esims/orders/${own.id}`)).toMatchObject({ status: 404 });
    expect(await order(quotes[1]!, 100, 29, {}, "bo")).toMatchObject({ status: 404, body: { code: "quote_not_found" } });
    // While they are held the account stays open.
    expect(await client().send("POST", "/me/close", {})).toMatchObject({ status: 409, body: { code: "points_in_use" } });
  });

  it("are worth what the quote fixed, whatever happens to rates and settings", async () => {
    await givePoints(database.db, ann, 5000);
    const rate = (currency: string, perEur: number, asOf: string) => database.db.run("insert into fx.rates (currency, per_eur, source, as_of, created_at) values ($1, $2, 'ECB', $3, $4)", [currency, perEur, asOf, now]);
    await rate("AUD", 1.8, "2027-01-30");
    await rate("JPY", 180, "2027-01-30");
    const made = await quote([1000, 501], "JPY");
    now = later(5);
    await rate("JPY", 90, "2027-01-31");
    await database.db.run("insert into rewards.point_values (request_id, points_per_aud, reason, created_by, created_at) values (gen_random_uuid(), 1, 'x', 'x', $1)", [now]);
    expect(await options(made.id, 999)).toMatchObject({ pointsPerAud: 100, all: 1501, largestWithPayment: 1451, choice: { value: 999, toPay: 502 } });
    const placed = await order(made, 999, 502);
    expect(units(placed.body)).toEqual([[334, 666, 666], [168, 333, 333]]);
    expect(await database.db.query("select points_aud from esim.order_units order by number")).toEqual([{ points_aud: 6.66 }, { points_aud: 3.33 }]);
  });

  it("add up in every currency, for any amount", async () => {
    await givePoints(database.db, ann, 1_000_000_000);
    const services = { ...testServices(database.db), now: () => now };
    let seed = 7;
    const random = (most: number) => { seed = (seed * 48271) % 2147483647; return 1 + (seed % most); };
    const rates: Record<string, string> = { AUD: "1", USD: "1.53846153846153846154", GBP: "1.97", JPY: "0.0104", IDR: "0.000094", KRW: "0.00108" };
    for (let index = 0; index < 400; index += 1) {
      const currency = Object.keys(rates)[index % 6]!;
      const quoted: PricedQuote = { currency, audRate: rates[currency]!, pointsPerAud: random(10_000), totalMinor: smallestCharge(currency, rates[currency]!) + random(500_000) };
      const found = await pointsLimits(services, ann, quoted);
      if (!found.ok) throw new Error(found.code);
      const { limits } = found;
      const at = JSON.stringify([quoted, limits]);
      expect([worthOfPoints(quoted, limits.all), worthOfPoints(quoted, limits.all - 1) < quoted.totalMinor], at).toEqual([quoted.totalMinor, true]);
      const least = smallestCharge(currency, quoted.audRate);
      if (limits.largestWithPayment !== null) {
        expect(quoted.totalMinor - worthOfPoints(quoted, limits.largestWithPayment), at).toBeGreaterThanOrEqual(least);
        expect(quoted.totalMinor - worthOfPoints(quoted, limits.largestWithPayment + 1), at).toBeLessThan(least);
        expect(pointsProblem(limits, limits.largestWithPayment), at).toBeNull();
        if (limits.largestWithPayment + 1 < limits.all) expect(pointsProblem(limits, limits.largestWithPayment + 1), at).toBe("points_leave_too_little");
      }
      const weights = Array.from({ length: random(8) }, () => random(9999));
      const sum = weights.reduce((total, weight) => total + weight, 0);
      const amount = random(sum);
      const shares = share(amount, weights);
      expect(shares.reduce((total, part) => total + part, 0)).toBe(amount);
      shares.forEach((part, unit) => { expect(part).toBeLessThanOrEqual(weights[unit]!); expect(Math.abs(part - (amount * weights[unit]!) / sum)).toBeLessThan(1); });
    }
  });

  it("cannot disagree with the order in the database", async () => {
    await givePoints(database.db, ann, 5000);
    const placed = await order(await quote([3000]), 1000, 20);
    const unit = placed.body.units[0].id;
    const entry = (kind: string, available: number, reserved: number, customer = ann) => database.db.run(
      `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, esim_unit_id, dedupe_key, created_at)
       values ($1, (select coalesce(max(number), 0) + 1 from rewards.entries where customer_id = $1), $2, 0, $3, $4, $5, $6, $7)`, [customer, kind, available, reserved, unit, randomUUID(), now]);
    for (const [kind, available, reserved] of [["Reserved", -1000, 1000], ["Released", 999, -999], ["Returned", 500, 0]] as const) await expect(entry(kind, available, reserved)).rejects.toThrow();
    await expect(entry("Released", 1000, -1000, await customerIdOf(database.db, "bo"))).rejects.toThrow();
    await expect(database.db.run("update esim.orders set status = 'Cancelled'")).rejects.toThrow();
    // Delivered units let go of their points for good, and a refund gives back no more than those.
    await entry("Redeemed", 0, -1000);
    await expect(entry("Released", 1000, -1000)).rejects.toThrow();
    await entry("Returned", 400, 0);
    await expect(entry("Returned", 601, 0)).rejects.toThrow();
    await entry("Returned", 600, 0);
  });
});
