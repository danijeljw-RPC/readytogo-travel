import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { tellOfTerms } from "../src/rewards/terms-news.ts";
import { activityOf, addEntry, adjust, type Adjustment, balanceOf, type Entry, exposure, membersBehind } from "../src/rewards/ledger.ts";
import {
  type Basis, bases, countedOf, type EarningChoices, earningSettingsAt, type EarningSettingsInput, listEarningSettings, proposed, publishEarningSettings,
} from "../src/rewards/earning-settings.ts";
import { join, joinedAtOf, leave, wasMemberAt } from "../src/rewards/members.ts";
import { addPoints, exactPoints, wholePoints } from "../src/rewards/exact.ts";
import { audFor, pointsFor } from "../src/rewards/points.ts";
import {
  currentTerms, isRunningAt, type Product, publishRule, publishTerms, publishValue, ruleAt, setRunning, valueAt,
} from "../src/rewards/settings.ts";
import { listRules } from "../src/rewards/staff.ts";
import type { Breakdown } from "../src/search/price.ts";
import { sweepRetention } from "../src/retention/sweep.ts";
import { DUFFEL } from "../src/suppliers/duffel.ts";
import { LITEAPI } from "../src/suppliers/liteapi.ts";
import { lockWaits } from "./database.ts";
import { MemoryFiles } from "./files.ts";
import { testClient, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { described, expectSchema, sorted } from "./openapi.ts";

describe("points for a booking", () => {
  it.each([
    [1_000, 2, 100, null, 2_000],
    [2, 0.5, 100, null, 1],
    [60, 5, 100, null, 300],
    // 0.495 of a point goes down, and exactly half goes up.
    [0.99, 0.5, 100, null, 0],
    [1, 0.5, 100, null, 1],
    [1_000, 0, 100, null, 0],
    [1_000, 2, 100, 500, 500],
    [1_000, 2, 100, 2_001, 2_000],
    [99_999_999.99, 100, 10_000, null, 999_999_999_900],
    // A floating-point product gives one point less.
    [99_999_971.48, 99.97, 7_777, null, 777_466_468_267],
  ])("pays %s at %s percent and %s points a dollar, up to %s, with %s", (paid, percentage, pointsPerAud, maximum, points) => {
    expect(pointsFor(paid, percentage, pointsPerAud, maximum, "Nearest")).toBe(points);
  });

  it.each([
    [254.76, 1, 10, null, [25, 25, 25.476]], [232.76, 1, 10, null, [23, 23, 23.276]], [220, 1, 10, null, [22, 22, 22]], [45.24, 1, 10, null, [4, 5, 4.524]],
    // 0.0005 of a point goes up to a thousandth, and less goes down.
    [0.05, 0.01, 100, null, [0, 0, 0.001]], [0.04, 0.01, 100, null, [0, 0, 0]], [1.25, 0.01, 100, null, [0, 0, 0.013]],
    // Rounded once: a thousandth first would make it 0.5, and then 1.
    [49.98, 0.01, 100, null, [0, 0, 0.5]], [99.999, 0, 100, null, [0, 0, 0]],
    [254.76, 1, 10, 25, [25, 25, 25]], [99_999_971.48, 99.97, 7_777, null, [777_466_468_266, 777_466_468_267, 777_466_468_266.5]],
  ] as [number, number, number, number | null, number[]][])("earns %s at %s percent and %s points a dollar, up to %s, down, nearest and to a thousandth: %j", (counted, percentage, pointsPerAud, maximum, points) => {
    expect((["Down", "Nearest", "Fractions"] as const).map((rounding) => pointsFor(counted, percentage, pointsPerAud, maximum, rounding))).toEqual(points);
  });

  it("counts the price as the settings say", () => {
    const parts = { base: 220, taxes: 22, fees: 12.76 };
    const counted = (basis: Basis, breakdown: Breakdown | null, coupon = 0, withoutBreakdown: "Gross" | "Nothing" = "Gross") => countedOf({ ...proposed, basis, withoutBreakdown }, 254.76, breakdown, coupon);
    expect(bases.map((basis) => counted(basis, parts))).toEqual([254.76, 232.76, 220]);
    expect(bases.map((basis) => counted(basis, parts, 20.01))).toEqual([234.75, 212.75, 199.99]);
    expect(bases.map((basis) => counted(basis, parts, 230))).toEqual([24.76, 2.76, 0]);
    expect(bases.map((basis) => counted(basis, null, 20))).toEqual([234.76, 234.76, 234.76]);
    // The whole price needs no breakdown.
    expect(bases.map((basis) => counted(basis, null, 0, "Nothing"))).toEqual([254.76, null, null]);
    expect(bases.map((basis) => counted(basis, parts, 0, "Nothing"))).toEqual([254.76, 232.76, 220]);
  });

  it.each([
    [90_000_000_000_000, 100, 10_000, null], [-1, 2, 100, null], [1_000, 2, 100, 1.5], [1_000, 2, 100, -5], [1_000, 2, 100, NaN],
  ])("gives no answer that is not a safe whole number: %s, %s, %s, %s", (paid, percentage, pointsPerAud, maximum) => {
    expect(() => pointsFor(paid, percentage, pointsPerAud, maximum, "Nearest")).toThrow("not an exact number of points");
  });
});

describe("fractions of a point", () => {
  it("add up without the error of binary fractions", () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(addPoints(0.1, 0.2)).toBe(0.3);
    expect(addPoints(25.476, 4.524)).toBe(30);
    expect(addPoints(...Array<number>(1_000).fill(0.001))).toBe(1);
    expect(addPoints(1_000_000_000_000, -0.001)).toBe(999_999_999_999.999);
    expect(addPoints()).toBe(0);
  });

  it("are down to whole points for customers, also below zero", () => {
    expect([30, 25.476, 0.999, 0, -0.001, -0.5, -1, -1.2].map(wholePoints)).toEqual([30, 25, 0, 0, -1, -1, -1, -2]);
    expect([25.476, 0.4, -0.5].map((points) => audFor(points, 10))).toEqual([2.5, 0, -0.1]);
  });

  it.each([1.0005, 0.1 + 0.2, NaN, Infinity, 1_000_000_000_001])("are none with more than three decimals, or too many: %s", (points) => {
    for (const read of [exactPoints, wholePoints, (some: number) => addPoints(some, 0)]) expect(() => read(points)).toThrow("not an exact number of points");
  });
});

describe("points programme settings", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  /** Midnight, this many days after the start. */
  const day = (days: number) => new Date(start.getTime() + days * 86_400_000);
  beforeEach(() => database.db.run("truncate rewards.programme_changes, rewards.point_values, rewards.terms, rewards.earning_rules, rewards.earning_settings cascade"));

  describe("the rule for a booking", () => {
    const save = async (provider: string | null, percentage: number | null, startsAt = start, { product = "Hotel" as Product, maximum = null as number | null } = {}) =>
      (await database.db.one<{ id: number }>(
        `insert into rewards.earning_rules (request_id, product, provider, percentage, maximum_points, starts_at, reason, created_by, created_at)
         values ($1, $2, $3, $4, $5, $6, 'Launch', 'staff-1', $7) returning id`,
        [randomUUID(), product, provider, percentage, maximum, startsAt, start]))!.id;
    const rule = (at = day(5), provider = LITEAPI) => ruleAt(database.db, "Hotel", provider, at);

    it("is none without one", async () => {
      await save(null, 3, start, { product: "Flight" });
      await save(DUFFEL, 4);
      expect(await rule()).toBeNull();
    });

    it("is the provider's before the product's, however old", async () => {
      const own = await save(LITEAPI, 2.25, day(0), { maximum: 1_000_000_000_000 });
      const general = await save(null, 1, day(1));
      expect(await rule()).toEqual({ id: own, percentage: 2.25, maximumPoints: 1_000_000_000_000 });
      expect(await rule(day(5), DUFFEL)).toEqual({ id: general, percentage: 1, maximumPoints: null });
    });

    it("stops at a provider's 0%", async () => {
      await save(null, 1);
      const none = await save(LITEAPI, 0);
      expect(await rule()).toEqual({ id: none, percentage: 0, maximumPoints: null });
    });

    it("falls back to the product's once the provider's is withdrawn, not to an older one", async () => {
      const general = await save(null, 1);
      const own = await save(LITEAPI, 2);
      await save(LITEAPI, null, day(3));
      expect((await rule(day(2)))!.id).toBe(own);
      expect((await rule(day(3)))!.id).toBe(general);
      await save(null, null, day(4));
      expect(await rule(day(4))).toBeNull();
    });

    it("starts at its own moment, whatever the order they were added in", async () => {
      const later = await save(null, 3, day(3));
      const earlier = await save(null, 2, day(1));
      expect(await rule(day(0))).toBeNull();
      expect((await rule(new Date(day(3).getTime() - 1)))!.id).toBe(earlier);
      expect((await rule(day(3)))!.id).toBe(later);
    });

    it("is the newest of two that start together", async () => {
      await save(null, 2);
      const newest = await save(null, 3);
      expect((await rule())!.id).toBe(newest);
    });

    it("is listed as the newest of two that start together, also before they start", async () => {
      for (const percentage of [2, 3]) for (let index = 0; index < 12; index++) await save(`P${index}`, percentage, day(3));
      expect((await listRules(database.db, day(1))).map(({ percentage }) => percentage)).toEqual(Array(12).fill(3));
    });
  });

  describe("the earning settings of a booking", () => {
    const save = async (product: Product | null, provider: string | null, choices: Partial<EarningChoices> | null, startsAt = start) => (await database.db.one<{ id: number }>(
      `insert into rewards.earning_settings (request_id, product, provider, basis, rounding, without_breakdown, paid_with_points, starts_at, reason, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'Launch', 'staff-1', $9) returning id`,
      [randomUUID(), product, provider, ...(choices ? ["basis", "rounding", "withoutBreakdown", "paidWithPoints"].map((name) => ({ ...proposed, ...choices })[name as keyof EarningChoices]) : [null, null, null, null]), startsAt, start]))!.id;
    const found = (at = day(5), product: Product = "Hotel", provider = LITEAPI) => earningSettingsAt(database.db, product, provider, at);

    it("are the proposed ones until others are published", async () => {
      const own = { id: null, basis: "WithoutTaxesAndFees", rounding: "Fractions", withoutBreakdown: "Gross", paidWithPoints: "LeaveOut" };
      expect(await found()).toEqual(own);
      await save("Flight", null, { basis: "Gross" });
      await save("Hotel", DUFFEL, { basis: "Gross" });
      const later = await save(null, null, { basis: "WithoutTaxes" }, day(3));
      expect(await found(new Date(day(3).getTime() - 1))).toEqual(own);
      expect(await found(day(3))).toEqual({ ...own, id: later, basis: "WithoutTaxes" });
    });

    it("are the most exact ones as a whole, however old", async () => {
      const exact = await save("Hotel", LITEAPI, { basis: "Gross", rounding: "Down" });
      const product = await save("Hotel", null, { rounding: "Nearest", withoutBreakdown: "Nothing" }, day(1));
      const all = await save(null, null, { basis: "WithoutTaxes", paidWithPoints: "Count" }, day(2));
      expect(await found()).toEqual({ ...proposed, id: exact, basis: "Gross", rounding: "Down" });
      expect(await found(day(5), "Hotel", DUFFEL)).toEqual({ ...proposed, id: product, rounding: "Nearest", withoutBreakdown: "Nothing" });
      expect(await found(day(5), "Flight")).toEqual({ ...proposed, id: all, basis: "WithoutTaxes", paidWithPoints: "Count" });
    });

    it("fall back to the next ones once withdrawn, not to older ones", async () => {
      const all = await save(null, null, { basis: "Gross" });
      const product = await save("Hotel", null, { rounding: "Down" });
      await save("Hotel", LITEAPI, { rounding: "Nearest" });
      await save("Hotel", LITEAPI, null, day(1));
      await save("Hotel", null, null, day(2));
      await save(null, null, null, day(3));
      expect((await Promise.all([1, 2, 3].map((at) => found(day(at))))).map(({ id }) => id)).toEqual([product, all, null]);
      expect(await listEarningSettings(database.db, day(1))).toEqual([
        { product: null, provider: null, startsAt: start, choices: { ...proposed, basis: "Gross" } }, { product: null, provider: null, startsAt: day(3), choices: null },
        { product: "Hotel", provider: null, startsAt: start, choices: { ...proposed, rounding: "Down" } }, { product: "Hotel", provider: null, startsAt: day(2), choices: null },
      ]);
    });

    it("are the newest of two that start together", async () => {
      await save(null, null, { basis: "Gross" });
      const newest = await save(null, null, { basis: "WithoutTaxes" });
      expect((await found()).id).toBe(newest);
    });

    it("are listed as the newest of two that start together, also before they start", async () => {
      const older = { ...proposed, basis: "Gross" } as const;
      for (const choices of [older, proposed]) for (let index = 0; index < 12; index++) await save("Hotel", `P${index}`, choices, day(3));
      const listed = await listEarningSettings(database.db, day(1));
      expect(listed.map(({ choices }) => choices)).toEqual(Array(12).fill(proposed));
    });
  });

  describe("the database", () => {
    const written = { reason: "Launch", created_by: "staff-1", created_at: start };
    const complete = {
      programme_changes: { ...written, is_running: true },
      point_values: { ...written, points_per_aud: 100 },
      terms: { ...written, version: 1, body: "Terms" },
      earning_rules: { ...written, product: "Hotel", provider: LITEAPI, percentage: 2, maximum_points: 500, starts_at: start },
      earning_settings: { ...written, product: "Hotel", provider: LITEAPI, basis: "Gross", rounding: "Down", without_breakdown: "Nothing", paid_with_points: "Count", starts_at: start },
    };
    type Table = keyof typeof complete;
    const tables = Object.keys(complete) as Table[];
    const add = (table: Table, change: Record<string, unknown> = {}) => {
      const row = { request_id: randomUUID(), ...complete[table], ...change };
      return database.db.run(`insert into rewards.${table} (${Object.keys(row).join(", ")}) values (${Object.keys(row).map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(row));
    };
    const refusal = { code: "23514" };

    it.each(tables)("never changes or deletes a row of %s", async (table) => {
      await add(table);
      await expect(database.db.run(`update rewards.${table} set reason = 'Other'`)).rejects.toThrow("append-only");
      await expect(database.db.run(`delete from rewards.${table}`)).rejects.toThrow("append-only");
    });

    it.each([
      ["point_values", { points_per_aud: 0 }], ["point_values", { points_per_aud: 10_001 }],
      ["earning_rules", { product: "Cruise" }], ["earning_rules", { provider: "" }], ["earning_rules", { provider: " " }],
      ["earning_rules", { percentage: -0.01 }], ["earning_rules", { percentage: 100.01 }], ["earning_rules", { percentage: "NaN" }],
      ["earning_rules", { percentage: 2.005 }], ["earning_rules", { percentage: null }],
      ["earning_rules", { maximum_points: 0 }], ["earning_rules", { maximum_points: "9007199254740992" }],
      ["earning_rules", { starts_at: new Date(start.getTime() - 1) }], ["earning_rules", { starts_at: "infinity" }],
      ["earning_settings", { product: "Cruise" }], ["earning_settings", { provider: " " }], ["earning_settings", { product: null }],
      ["earning_settings", { basis: "Net" }], ["earning_settings", { rounding: "Up" }], ["earning_settings", { without_breakdown: "Estimate" }], ["earning_settings", { paid_with_points: "Half" }],
      ["earning_settings", { basis: null }], ["earning_settings", { basis: null, rounding: null, without_breakdown: null }],
      ["earning_settings", { starts_at: new Date(start.getTime() - 1) }], ["earning_settings", { starts_at: "infinity" }],
    ] satisfies [Table, Record<string, unknown>][])("refuses %s with %j", async (table, change) => {
      await expect(add(table, change)).rejects.toMatchObject(refusal);
    });

    it("takes the greatest and least values", async () => {
      for (const points_per_aud of [1, 10_000]) await add("point_values", { points_per_aud });
      for (const percentage of [0, 0.01, 99.99, 100]) await add("earning_rules", { percentage, maximum_points: Number.MAX_SAFE_INTEGER });
    });

    it("wants more than white space, as the code does", async () => {
      const spaces = Array.from({ length: 0xffff }, (_, index) => String.fromCharCode(index + 1)).filter((character) => character.trim() === "");
      expect(spaces.length).toBeGreaterThan(20);
      for (const space of [...spaces, spaces.join("")]) {
        for (const table of tables) await expect(add(table, { reason: space }), `${table} ${space.charCodeAt(0)}`).rejects.toMatchObject(refusal);
        await expect(add("terms", { body: space }), `body ${space.charCodeAt(0)}`).rejects.toMatchObject(refusal);
      }
      // These two look empty, but count as text in JavaScript.
      for (const text of ["\u0085", "\u200b"]) expect(await add("point_values", { reason: text })).toBe(1);
    });
  });

  it("goes by when a value, a state and terms were added, and the newest wins a tie", async () => {
    const { db } = database;
    const add = (table: string, column: string, value: unknown, at: Date) => db.run(
      `insert into rewards.${table} (request_id, ${column}, reason, created_by, created_at) values ($1, $2, 'Launch', 'staff-1', $3)`, [randomUUID(), value, at]);
    const addTerms = (version: number, at: Date) => db.run(
      `insert into rewards.terms (request_id, version, body, reason, created_by, created_at) values ($1, $2, $3, 'Launch', 'staff-1', $4)`,
      [randomUUID(), version, `Terms ${version}`, at]);
    expect([await valueAt(db, start), await isRunningAt(db, start), await currentTerms(db)]).toEqual([null, false, null]);

    await add("point_values", "points_per_aud", 100, day(1));
    for (const value of [150, 200]) await add("point_values", "points_per_aud", value, day(2));
    expect(await Promise.all([day(0), day(1), day(2)].map((at) => valueAt(db, at)))).toEqual([null, 100, 200]);

    await add("programme_changes", "is_running", true, day(1));
    for (const isRunning of [true, false]) await add("programme_changes", "is_running", isRunning, day(2));
    expect(await Promise.all([day(0), day(1), day(2)].map((at) => isRunningAt(db, at)))).toEqual([false, true, false]);

    for (const version of [1, 2]) await addTerms(version, day(1));
    expect(await currentTerms(db)).toEqual({ version: 2, body: "Terms 2" });
  });

  describe("publishing", () => {
    let now = start;
    beforeEach(() => { now = start; });
    const services = () => ({ db: database.db, now: () => now });
    const rule = { product: "Hotel" as Product, provider: null as string | null, percentage: 2 as number | null, maximumPoints: null as number | null, startsAt: null as Date | null, reason: "Launch" };
    const addRule = (change: Partial<typeof rule> = {}, requestId = randomUUID()) => publishRule(services(), "staff-1", { ...rule, ...change }, requestId);
    const addValue = (pointsPerAud = 100, reason = "Launch", requestId: string = randomUUID()) => publishValue(services(), "staff-1", { pointsPerAud, reason }, requestId);
    const addTerms = (body = "One point is one cent.", reason = "Launch", requestId = randomUUID()) => publishTerms(services(), "staff-1", { body, reason }, requestId);
    const run = (isRunning: boolean, reason = "Launch", requestId = randomUUID()) => setRunning(services(), "staff-1", { isRunning, reason }, requestId);
    const rows = (table: string) => database.db.query<Record<string, unknown>>(`select * from rewards.${table} order by id`);
    const counts = async () => (await Promise.all(["earning_rules", "point_values", "terms", "programme_changes"].map(rows))).map((found) => found.length);
    const refused = (code: string) => ({ ok: false, code });
    const moment = (days: number, ms: number) => new Date(day(days).getTime() + ms);

    it("saves what was published, with who, when and why", async () => {
      const kept = { reason: "Launch", created_by: "staff-1", created_at: start };
      const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
      const saved = [
        await addRule({ provider: LITEAPI, percentage: 2.25, maximumPoints: 1_000_000_000_000, startsAt: day(2), reason: " Launch " }, ids[0]),
        await addValue(100, " Launch ", ids[1]), await addTerms(" One point is one cent. ", " Launch ", ids[2]), await run(true, " Launch ", ids[3]),
      ];
      expect((await rows("earning_rules"))[0]).toEqual({
        ...kept, id: expect.any(Number), request_id: ids[0], product: "Hotel", provider: LITEAPI, percentage: 2.25, maximum_points: 1_000_000_000_000, starts_at: day(2),
      });
      expect((await rows("point_values"))[0]).toEqual({ ...kept, id: expect.any(Number), request_id: ids[1], points_per_aud: 100 });
      expect((await rows("terms"))[0]).toEqual({ ...kept, id: expect.any(Number), request_id: ids[2], version: 1, body: "One point is one cent." });
      expect((await rows("programme_changes"))[0]).toEqual({ ...kept, id: expect.any(Number), request_id: ids[3], is_running: true });
      const tables = await Promise.all(["earning_rules", "point_values", "terms", "programme_changes"].map(rows));
      expect(saved).toEqual(tables.map(([row]) => ({ ok: true, id: row!.id })));
    });

    const settings: EarningSettingsInput = { product: "Hotel", provider: LITEAPI, choices: { basis: "Gross", rounding: "Down", withoutBreakdown: "Nothing", paidWithPoints: "Count" }, startsAt: null, reason: "Launch" };
    const addSettings = (change: Partial<EarningSettingsInput> = {}, requestId: string = randomUUID()) => publishEarningSettings(services(), "staff-1", { ...settings, ...change }, requestId);

    it("saves earning settings once for a request, and withdraws them", async () => {
      const id = randomUUID();
      const [first, second] = await Promise.all([addSettings({ reason: " Launch " }, id), addSettings({}, id)]);
      expect(first).toEqual({ ok: true, id: expect.any(Number) });
      expect(second).toEqual(first);
      expect(await rows("earning_settings")).toEqual([{
        id: expect.any(Number), request_id: id, product: "Hotel", provider: LITEAPI, basis: "Gross", rounding: "Down", without_breakdown: "Nothing", paid_with_points: "Count",
        starts_at: start, reason: "Launch", created_by: "staff-1", created_at: start,
      }]);
      for (const change of [{ product: "Flight" as const }, { provider: null }, { choices: null }, { choices: { ...settings.choices!, rounding: "Nearest" as const } }, { startsAt: day(1) }]) {
        expect(await addSettings(change, id), JSON.stringify(change)).toEqual(refused("rewards_request_reused"));
      }
      now = day(1);
      expect(await addSettings({ choices: null })).toMatchObject({ ok: true });
      expect(await earningSettingsAt(database.db, "Hotel", LITEAPI, now)).toEqual({ id: null, ...proposed });
    });

    it.each([
      ["rewards_reason_required", { reason: " " }], ["rewards_product_unknown", { product: "Cruise" as Product }], ["rewards_provider_unknown", { provider: "Sabre" }],
      ["rewards_provider_unknown", { product: "Flight", provider: DUFFEL }], ["rewards_provider_needs_product", { product: null }],
      ["rewards_basis_unknown", { choices: { ...proposed, basis: "Net" as Basis } }], ["rewards_rounding_unknown", { choices: { ...proposed, rounding: "Up" as "Down" } }],
      ["rewards_without_breakdown_unknown", { choices: { ...proposed, withoutBreakdown: "" as "Gross" } }], ["rewards_paid_with_points_unknown", { choices: { ...proposed, paidWithPoints: "" as "Count" } }],
      ["rewards_start_invalid", { startsAt: new Date(NaN) }], ["rewards_start_in_past", { startsAt: new Date(start.getTime() - 1) }],
    ] satisfies [string, Partial<EarningSettingsInput>][])("refuses earning settings: %s for %j", async (code, change) => {
      expect(await addSettings(change)).toEqual(refused(code));
      expect(await rows("earning_settings")).toEqual([]);
    });

    it("starts a rule at once when it has no start", async () => {
      await addRule();
      expect(await ruleAt(database.db, "Hotel", LITEAPI, start)).toMatchObject({ percentage: 2 });
    });

    it("withdraws a rule with an empty percentage", async () => {
      await addRule();
      now = day(1);
      expect(await addRule({ percentage: null })).toMatchObject({ ok: true });
      expect(await ruleAt(database.db, "Hotel", LITEAPI, now)).toBeNull();
    });

    it("saves one row for a request, one after the other or at once", async () => {
      const id = randomUUID();
      const all = [() => addRule({}, id), () => addValue(100, "Launch", id), () => addTerms("Terms", "Launch", id), () => run(true, "Launch", id)];
      for (const publish of all) {
        const [first, second] = await Promise.all([publish(), publish()]);
        expect(first).toMatchObject({ ok: true });
        expect([second, await publish()]).toEqual([first, first]);
      }
      expect(await counts()).toEqual([1, 1, 1, 1]);
    });

    it("answers a request again even when its start has since passed", async () => {
      const id = randomUUID();
      const first = await addRule({ startsAt: day(1) }, id);
      now = day(2);
      expect(await addRule({ startsAt: day(1) }, id)).toEqual(first);
      expect(first).toMatchObject({ ok: true });
    });

    it("does not take a used request for something else", async () => {
      const reused = refused("rewards_request_reused");
      const id = randomUUID();
      const first = await addRule({ startsAt: day(1) }, id);
      const changes = [
        { product: "Flight" }, { provider: LITEAPI }, { percentage: 3 }, { percentage: null }, { maximumPoints: 500 }, { startsAt: day(2) }, { startsAt: null }, { reason: "Other" },
      ] satisfies Partial<typeof rule>[];
      for (const change of changes) expect(await addRule({ startsAt: day(1), ...change }, id), JSON.stringify(change)).toEqual(reused);
      expect(await publishRule(services(), "staff-2", { ...rule, startsAt: day(1) }, id)).toEqual(reused);
      expect(await addRule({ startsAt: day(1), reason: " Launch " }, id)).toEqual(first);

      await addValue(100, "Launch", id);
      expect([await addValue(101, "Launch", id), await addValue(100, "Other", id)]).toEqual([reused, reused]);
      const terms = await addTerms("Terms", "Launch", id);
      await addTerms("Newer terms");
      expect([await addTerms("Terms!", "Launch", id), await addTerms(" Terms ", "Launch", id)]).toEqual([reused, terms]);
      await run(false, "Launch", id);
      expect(await run(true, "Launch", id)).toEqual(reused);
      expect(await counts()).toEqual([1, 1, 2, 1]);
    });

    describe("with a clock that is behind", () => {
      // The second one is published a day earlier, by its own clock.
      const publishBoth = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
        now = day(1);
        expect(await first()).toMatchObject({ ok: true });
        now = day(0);
        expect(await second()).toMatchObject({ ok: true });
      };
      const next = moment(1, 1);

      it("replaces a rule and leaves the past alone", async () => {
        await publishBoth(() => addRule({ percentage: 2 }), () => addRule({ percentage: 3 }));
        expect(await rows("earning_rules")).toMatchObject([{ created_at: day(1), starts_at: day(1) }, { created_at: next, starts_at: next }]);
        const found = await Promise.all([day(0), day(1), next].map((at) => ruleAt(database.db, "Hotel", LITEAPI, at)));
        expect(found.map((each) => each?.percentage)).toEqual([undefined, 2, 3]);
      });

      it("replaces a value and leaves the past alone", async () => {
        await publishBoth(() => addValue(100), () => addValue(200));
        expect(await Promise.all([day(0), day(1), next].map((at) => valueAt(database.db, at)))).toEqual([null, 100, 200]);
      });

      it("replaces the terms", async () => {
        await publishBoth(() => addTerms("Old"), () => addTerms("New"));
        expect(await currentTerms(database.db)).toEqual({ version: 2, body: "New" });
        expect(await rows("terms")).toMatchObject([{ created_at: day(1) }, { created_at: next }]);
      });

      it("pauses and leaves the past alone", async () => {
        await addValue();
        await addTerms();
        await addRule();
        await publishBoth(() => run(true), () => run(false));
        expect(await Promise.all([day(0), day(1), next].map((at) => isRunningAt(database.db, at)))).toEqual([false, true, false]);
      });

      it("refuses a start before the newest rule was added", async () => {
        now = day(1);
        await addRule();
        now = day(0);
        expect(await addRule({ startsAt: day(1) })).toEqual(refused("rewards_start_in_past"));
        expect(await addRule({ startsAt: next })).toMatchObject({ ok: true });
      });

      it("does not start the programme on a rule already withdrawn", async () => {
        await addValue();
        await addTerms();
        await addRule();
        now = day(1);
        await addRule({ percentage: null });
        now = day(0);
        expect(await run(true)).toEqual(refused("rewards_not_ready"));
      });
    });

    it("takes the time once it is its turn", async () => {
      let publishing: Promise<unknown> | undefined;
      await database.db.transaction(async (tx) => {
        await tx.run("lock table rewards.point_values in share row exclusive mode");
        publishing = addValue();
        await vi.waitFor(async () => expect(await tx.one("select 1 from pg_locks where relation = 'rewards.point_values'::regclass and not granted")).toBeDefined());
        now = day(1);
      });
      expect(await publishing).toMatchObject({ ok: true });
      expect((await rows("point_values"))[0]).toMatchObject({ created_at: day(1) });
    });

    it("gives terms published at once different versions", async () => {
      const saved = await Promise.all(["A", "B", "C", "D", "E", "F"].map((body) => addTerms(body)));
      expect(saved.every((result) => result.ok)).toBe(true);
      expect((await rows("terms")).map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it.each([
      ["rewards_reason_required", { reason: " " }], ["rewards_reason_too_long", { reason: "x".repeat(501) }],
      ["rewards_reason_invalid", { reason: "Lau\0nch" }], ["rewards_reason_invalid", { reason: "Launch \ud83d" }],
      ["rewards_product_unknown", { product: "Cruise" as Product }], ["rewards_product_unknown", { product: "Ho\0tel" as Product }],
      ["rewards_provider_unknown", { provider: "Lite\0API" }], ["rewards_provider_unknown", { provider: "Sabre" }], ["rewards_provider_unknown", { provider: "" }],
      // Collects no payment, so nothing booked with it earns.
      ["rewards_provider_unknown", { product: "Flight", provider: DUFFEL }], ["rewards_provider_unknown", { product: "Flight", provider: DUFFEL, percentage: null }],
      ["rewards_percentage_invalid", { percentage: 1.005 }], ["rewards_percentage_invalid", { percentage: -1 }],
      ["rewards_percentage_invalid", { percentage: 100.01 }], ["rewards_percentage_invalid", { percentage: NaN }],
      ["rewards_maximum_invalid", { maximumPoints: 0 }], ["rewards_maximum_invalid", { maximumPoints: 1.5 }],
      ["rewards_maximum_invalid", { maximumPoints: 2 ** 53 }], ["rewards_maximum_invalid", { percentage: null, maximumPoints: 500 }],
      ["rewards_start_invalid", { startsAt: new Date(NaN) }], ["rewards_start_in_past", { startsAt: new Date(start.getTime() - 1) }],
    ] satisfies [string, Partial<typeof rule>][])("refuses a rule: %s for %j", async (code, change) => {
      await expect(addRule(change)).resolves.toEqual(refused(code));
      expect(await counts()).toEqual([0, 0, 0, 0]);
    });

    it("takes the greatest and least of everything", async () => {
      const reason = "x".repeat(500);
      for (const change of [{ startsAt: start, percentage: 100, maximumPoints: 1, reason }, { product: "Flight" as Product, provider: LITEAPI, maximumPoints: Number.MAX_SAFE_INTEGER }]) {
        expect(await addRule(change)).toMatchObject({ ok: true });
      }
      for (const value of [1, 10_000]) expect(await addValue(value)).toMatchObject({ ok: true });
      expect(await addTerms("x".repeat(10_000))).toMatchObject({ ok: true });
    });

    it("refuses a value, terms or a change that is not complete", async () => {
      for (const value of [0, 10_001, 1.5, NaN]) expect(await addValue(value)).toEqual(refused("rewards_value_invalid"));
      expect(await addValue(100, " ")).toEqual(refused("rewards_reason_required"));
      expect(await addTerms(" ")).toEqual(refused("rewards_terms_required"));
      expect(await addTerms("x".repeat(10_001))).toEqual(refused("rewards_terms_too_long"));
      await expect(addTerms("Te\0rms")).resolves.toEqual(refused("rewards_terms_invalid"));
      expect(await addTerms("Terms", " ")).toEqual(refused("rewards_reason_required"));
      expect(await run(false, " ")).toEqual(refused("rewards_reason_required"));
      expect(await addValue(100, "Launch", "not-a-uuid")).toEqual(refused("rewards_request_invalid"));
      expect(await counts()).toEqual([0, 0, 0, 0]);
    });

    it("starts only with a value, terms and a rule above 0%", async () => {
      const notReady = refused("rewards_not_ready");
      expect(await run(true)).toEqual(notReady);
      await addValue();
      expect(await run(true)).toEqual(notReady);
      await addTerms();
      await addRule({ percentage: 0 });
      expect(await run(true)).toEqual(notReady);
      await addRule({ product: "Flight", startsAt: day(3) });
      expect(await run(true)).toMatchObject({ ok: true });
      expect(await isRunningAt(database.db, start)).toBe(true);
    });

    describe("with a value and terms", () => {
      beforeEach(async () => {
        await addValue();
        await addTerms();
      });

      it("does not start on a rule that was withdrawn", async () => {
        await addRule();
        await addRule({ percentage: null });
        await addRule({ product: "Flight", startsAt: day(3) });
        await addRule({ product: "Flight", percentage: null, startsAt: day(3) });
        expect(await run(true)).toEqual(refused("rewards_not_ready"));
      });

      it("does not start on a rule for what its provider does not sell, or collects no payment for", async () => {
        for (const product of ["Hotel", "Flight"]) {
          await database.db.run(`insert into rewards.earning_rules (request_id, product, provider, percentage, starts_at, reason, created_by, created_at)
            values ($1, $2, $3, 5, $4, 'Old', 'staff-1', $4)`, [randomUUID(), product, DUFFEL, start]);
        }
        expect(await run(true)).toEqual(refused("rewards_not_ready"));
        await addRule({ product: "Flight", provider: LITEAPI });
        expect(await run(true)).toMatchObject({ ok: true });
      });

      it("does not start on a rule whose later withdrawal has come", async () => {
        await addRule();
        await addRule({ percentage: null, startsAt: day(1) });
        now = day(2);
        expect(await run(true)).toEqual(refused("rewards_not_ready"));
      });

      it.each([
        ["another product's rule is withdrawn", { product: "Flight", percentage: null }],
        ["another provider's rule is withdrawn", { provider: LITEAPI, percentage: null }],
        ["its own withdrawal is still to come", { percentage: null, startsAt: day(3) }],
      ] satisfies [string, Partial<typeof rule>][])("starts on a rule when %s", async (_, change) => {
        await addRule();
        await addRule(change);
        expect(await run(true)).toMatchObject({ ok: true });
      });
    });

    it("can always be paused", async () => {
      expect(await run(false, "Pause")).toMatchObject({ ok: true });
      expect(await isRunningAt(database.db, start)).toBe(false);
    });
  });
});

describe("points programme members", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  const after = (ms: number) => new Date(start.getTime() + ms);
  let now = start;
  const services = (change: { rewardsEnabled?: boolean } = {}) => ({ db: database.db, now: () => now, rewardsEnabled: true, ...change });
  const pause = (isRunning = false) => setRunning(services(), "staff-1", { isRunning, reason: "Test" }, randomUUID());
  beforeEach(async () => {
    now = start;
    await database.db.run("truncate rewards.programme_changes, rewards.point_values, rewards.terms, rewards.earning_rules, rewards.members cascade");
    await publishRule(services(), "staff-1", { product: "Hotel", provider: null, percentage: 2, maximumPoints: null, startsAt: null, reason: "Launch" }, randomUUID());
    await publishValue(services(), "staff-1", { pointsPerAud: 100, reason: "Launch" }, randomUUID());
    await publishTerms(services(), "staff-1", { body: "Terms", reason: "Launch" }, randomUUID());
    expect(await pause(true)).toMatchObject({ ok: true });
  });

  const addCustomer = async (status = "Active", subject: string = randomUUID()) => {
    const id = randomUUID();
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, $3, 'en-AU', 'AUD', $4, 'x', $4, $4)`, [id, subject, status, start]);
    return id;
  };
  const events = (customer: string) => database.db.query<{ action: string; version: number | null; at: Date }>(
    `select action, terms_version as version, created_at as at from rewards.membership_events where customer_id = $1 order by id`, [customer]);
  const refused = (code: string) => ({ ok: false, code });
  /** Runs `work` while these rows are locked, and lets go once this many others wait. */
  const whileLocked = async (table: string, column: string, ids: string | string[], waiting: number, work: () => Promise<unknown>[], then: () => void = () => {}) => {
    let all: Promise<unknown>[] = [];
    await database.db.transaction(async (tx) => {
      await tx.run(`select 1 from ${table} where ${column} = any($1) for no key update`, [[ids].flat()]);
      all = work();
      await vi.waitFor(async () => expect(await lockWaits(tx)).toHaveLength(waiting));
      then();
    });
    return Promise.all(all);
  };

  describe("joining and leaving", () => {
    it("starts with nobody, whatever account they have", async () => {
      const customer = await addCustomer();
      expect(await joinedAtOf(database.db, customer)).toBeNull();
      expect(await wasMemberAt(database.db, customer, start)).toBe(false);
    });

    it("keeps when somebody was a member", async () => {
      const customer = await addCustomer();
      const other = await addCustomer();
      now = after(1000);
      expect(await join(services(), customer, 1)).toEqual({ ok: true });
      now = after(2000);
      await leave(services(), customer);
      expect(await joinedAtOf(database.db, customer)).toBeNull();
      now = after(3000);
      expect(await join(services(), customer, 1)).toEqual({ ok: true });
      expect(await joinedAtOf(database.db, customer)).toEqual(after(3000));
      expect(await events(customer)).toEqual([
        { action: "Joined", version: 1, at: after(1000) }, { action: "Left", version: null, at: after(2000) }, { action: "Joined", version: 1, at: after(3000) },
      ]);
      const was = await Promise.all([999, 1000, 1999, 2000, 2999, 3000].map((ms) => wasMemberAt(database.db, customer, after(ms))));
      expect(was).toEqual([false, true, true, false, false, true]);
      expect(await wasMemberAt(database.db, other, after(3000))).toBe(false);
    });

    it("changes nothing for a member who joins again, or somebody else who leaves", async () => {
      const [customer, other] = [await addCustomer(), await addCustomer()];
      await leave(services(), other);
      await join(services(), customer, 1);
      now = after(1000);
      await publishTerms(services(), "staff-1", { body: "New", reason: "Test" }, randomUUID());
      await pause();
      now = after(2000);
      for (const version of [1, 2, 99]) expect(await join(services(), customer, version)).toEqual({ ok: true });
      expect(await events(customer)).toHaveLength(1);
      await leave(services(), customer);
      await leave(services(), customer);
      expect(await events(customer)).toHaveLength(2);
      expect(await events(other)).toEqual([]);
    });

    it("refuses to join while the programme is off, paused, or its terms are others", async () => {
      const customer = await addCustomer();
      expect(await join(services({ rewardsEnabled: false }), customer, 1)).toEqual(refused("rewards_off"));
      now = after(1000);
      await publishTerms(services(), "staff-1", { body: "New", reason: "Test" }, randomUUID());
      for (const version of [1, 3]) expect(await join(services(), customer, version)).toEqual(refused("rewards_terms_changed"));
      await pause();
      now = after(2000);
      expect(await join(services(), customer, 2)).toEqual(refused("rewards_not_running"));
      for (const status of ["Closed", "Suspended"]) expect(await join(services(), await addCustomer(status), 2)).toEqual(refused("profile_required"));
      expect(await database.db.query("select 1 from rewards.members")).toEqual([]);
    });

    it("can be left while it is paused", async () => {
      const customer = await addCustomer();
      await join(services(), customer, 1);
      now = after(1000);
      await pause();
      await leave(services(), customer);
      expect(await joinedAtOf(database.db, customer)).toBeNull();
    });

    it("joins once when asked several times at once", async () => {
      const customer = await addCustomer();
      const three = () => [1, 2, 3].map(() => join(services(), customer, 1));
      expect(await whileLocked("consumer.customers", "id", customer, 3, three)).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
      expect(await events(customer)).toHaveLength(1);
      const leaving = () => [1, 2, 3].map(() => leave(services(), customer));
      await whileLocked("rewards.members", "customer_id", customer, 3, leaving);
      expect(await events(customer)).toHaveLength(2);
    });

    it("never moves an event before the last one, though a clock is behind", async () => {
      const customer = await addCustomer();
      now = after(5000);
      await join(services(), customer, 1);
      now = start;
      await leave(services(), customer);
      await join(services(), customer, 1);
      expect((await events(customer)).map(({ at }) => at)).toEqual([after(5000), after(5001), after(5002)]);
    });

    it("takes the time once it is its turn", async () => {
      const customer = await addCustomer();
      await join(services(), customer, 1);
      await whileLocked("rewards.members", "customer_id", customer, 1, () => [leave(services(), customer)], () => { now = after(9000); });
      expect((await events(customer))[1]!.at).toEqual(after(9000));
    });
  });

  const addMember = async (subject?: string) => {
    const customer = await addCustomer("Active", subject);
    expect(await join(services(), customer, 1)).toEqual({ ok: true });
    return customer;
  };
  const add = (customerId: string, change: Partial<Entry>) =>
    database.db.transaction((tx) => addEntry(tx, { customerId, kind: "Pending", dedupeKey: randomUUID(), createdAt: now, ...change }));
  const entries = (customer: string) => database.db.query<Record<string, unknown>>("select * from rewards.entries where customer_id = $1 order by id", [customer]);
  const balance = (customer: string) => balanceOf(database.db, customer);
  const none = { available: 0, pending: 0, reserved: 0 };

  describe("new terms", () => {
    const publish = (body: string) => publishTerms(services(), "staff-1", { body, reason: "Test" }, randomUUID());
    const member = async () => {
      const id = await addCustomer();
      expect(await join(services(), id, 1)).toEqual({ ok: true });
      return id;
    };
    const waiting = () => database.db.query<{ id: string; payload: string; dueAt: Date }>(
      `select customer_id as id, payload_json as payload, not_before as "dueAt" from booking.notification_outbox where template = 'points-terms-v1' order by created_at, id`);
    const deliver = async () => {
      const sent: string[] = [];
      await deliverCustomerMessages({ db: database.db, now: () => now, sendCustomerMessage: async ({ customerId, template }) => { sent.push(`${customerId} ${template}`); return { sent: true, reference: "m" }; } });
      return sent;
    };
    beforeEach(() => database.db.run("truncate booking.notification_outbox cascade"));

    it("are emailed once to each member who accepted others", async () => {
      const [stays, left, closed, late] = [await member(), await member(), await member(), await addCustomer()];
      await tellOfTerms(services());
      expect(await waiting()).toEqual([]);
      now = after(1000);
      await leave(services(), left);
      await database.db.run("update consumer.customers set status = 'Closed' where id = $1", [closed]);
      await publish("Second");
      await join(services(), late, 2);
      await tellOfTerms(services({ rewardsEnabled: false }));
      expect(await waiting()).toEqual([]);
      for (const _ of [1, 2]) await tellOfTerms(services());
      expect(await waiting()).toEqual([{ id: stays, payload: '{"version":2}', dueAt: now }]);
      expect(await deliver()).toEqual([`${stays} points-terms-v1`]);
      now = after(2000);
      await publish("Third");
      await tellOfTerms(services());
      expect((await deliver()).sort()).toEqual([stays, late].map((id) => `${id} points-terms-v1`).sort());
    });

    it("are not emailed once newer ones are out, or the member accepted them or has left", async () => {
      const [stays, left, accepts] = [await member(), await member(), await member()];
      now = after(1000);
      await publish("Second");
      await tellOfTerms(services());
      expect(await waiting()).toHaveLength(3);
      now = after(2000);
      for (const id of [left, accepts]) await leave(services(), id);
      await join(services(), accepts, 2);
      await publish("Third");
      await tellOfTerms(services());
      now = after(3000);
      await leave(services(), accepts);
      await join(services(), accepts, 3);
      expect(await deliver()).toEqual([`${stays} points-terms-v1`]);
      expect(await waiting()).toMatchObject([{ id: stays, payload: '{"version":3}' }]);
    });

    it("wait for the morning", async () => {
      await member();
      now = new Date("2027-01-10T13:00:00Z");
      await publish("Second");
      await tellOfTerms(services());
      expect((await waiting())[0]!.dueAt).toEqual(new Date("2027-01-10T20:00:00Z"));
    });

    it("reach everybody when runs overlap and there are many", async () => {
      await database.db.run(
        `with made as (insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
           select gen_random_uuid(), gen_random_uuid()::text, 'Active', 'en-AU', 'AUD', $1, 'x', $1, $1 from generate_series(1, 450) returning id),
         members as (insert into rewards.members (customer_id, created_at) select id, $1 from made returning customer_id)
         insert into rewards.membership_events (customer_id, action, terms_version, created_at) select customer_id, 'Joined', 1, $1 from members`, [start]);
      now = after(1000);
      await publish("Second");
      await Promise.all([1, 2, 3].map(() => tellOfTerms(services())));
      for (const _ of [1, 2, 3]) await tellOfTerms(services());
      expect(new Set((await waiting()).map(({ id }) => id)).size).toBe(450);
      expect(await waiting()).toHaveLength(450);
    });
  });

  describe("the ledger", () => {
    it("adds a customer's entries up, and nobody else's", async () => {
      const [customer, other] = [await addMember(), await addMember()];
      expect(await balance(customer)).toEqual(none);
      await add(customer, { pending: 2000 });
      await add(customer, { pending: 1_000_000_000_000 });
      await add(customer, { kind: "Available", pending: -2000, available: 2000 });
      await add(other, { pending: 7 });
      expect(await balance(customer)).toEqual({ available: 2000, pending: 1_000_000_000_000, reserved: 0 });
      expect(await balance(await addCustomer())).toEqual(none);
      // A reversal may take more than there is.
      await add(customer, { kind: "Reversed", available: -5000 });
      expect(await balance(customer)).toEqual({ available: -3000, pending: 1_000_000_000_000, reserved: 0 });
    });

    it("records one thing once, also at once", async () => {
      const customer = await addMember();
      const twice = () => [1, 2].map(() => add(customer, { pending: 5, dedupeKey: "award:1" }));
      const ids = await whileLocked("rewards.members", "customer_id", customer, 2, twice);
      expect(ids.filter((id) => id !== null)).toHaveLength(1);
      expect(await add(customer, { pending: 9, dedupeKey: "award:1" })).toBeNull();
      expect(await balance(customer)).toEqual({ ...none, pending: 5 });
    });

    it("numbers each customer's entries from 1, without gaps, also at once", async () => {
      const [customer, other] = [await addMember(), await addMember()];
      const numbers = async (id: string) => (await activityOf(database.db, id, null, 20)).items.map((item) => item.id);
      const first = await add(customer, { pending: 1, dedupeKey: "number:1" });
      await add(other, { pending: 1 });
      expect(await add(customer, { pending: 1, dedupeKey: "number:1" })).toBeNull();
      const two = await whileLocked("rewards.members", "customer_id", customer, 2, () => [1, 2].map(() => add(customer, { pending: 1 })));
      const last = await adjust(services(), "staff-1", { customerId: customer, points: 1, reason: "Test", componentBookingId: null }, randomUUID());
      expect(await numbers(customer)).toEqual([4, 3, 2, 1]);
      expect(await numbers(other)).toEqual([1]);
      // Our own code still gets the ID that is unique among all entries.
      expect(new Set((await entries(customer)).map(({ id }) => id))).toEqual(new Set([first, ...two, (last as { id: number }).id]));
    });

    it("gives no balance that is not exact", async () => {
      const customer = await addMember();
      for (const part of ["pending", "available"] as const) {
        await add(customer, { [part]: 1_000_000_000_000 });
        expect((await balance(customer))[part]).toBe(1_000_000_000_000);
        await add(customer, { [part]: 0.001 });
        await expect(balance(customer), part).rejects.toThrow("not an exact number of points");
        await add(customer, { [part]: -1_000_000_000_000 });
        await add(customer, { [part]: -0.001 });
      }
      expect(await balance(customer)).toEqual(none);
    });

    it("keeps three decimals, and adds many small entries up to exactly their sum", async () => {
      const customer = await addMember();
      for (let index = 0; index < 30; index++) await add(customer, { pending: index % 2 ? 0.101 : 0.2 });
      expect(await balance(customer)).toEqual({ ...none, pending: 4.515 });
      await add(customer, { kind: "Available", pending: -4.515, available: 4.515 });
      expect(await balance(customer)).toEqual({ ...none, available: 4.515 });
      for (const part of ["pending", "available"]) {
        await expect(database.db.run(
          "insert into rewards.entries (customer_id, number, kind, pending, available, reserved, dedupe_key, created_at) values ($1, 99, 'Reversed', $2, $3, 0, 'x', now())",
          [customer, part === "pending" ? 1.0005 : 0, part === "pending" ? 0 : 1.0005])).rejects.toMatchObject({ constraint: `entries_${part}_check` });
      }
    });

    it("refuses an entry that changes nothing, has a fourth decimal, or has no member", async () => {
      const customer = await addMember();
      await expect(add(customer, {})).rejects.toThrow(RangeError);
      await expect(add(customer, { pending: 1.0005 })).rejects.toThrow(RangeError);
      await expect(add(customer, { pending: 2 ** 53 })).rejects.toThrow(RangeError);
      await expect(add(await addCustomer(), { pending: 5 })).rejects.toThrow("never joined");
      expect(await entries(customer)).toEqual([]);
    });
  });

  describe("adjusting", () => {
    const change = (customerId: string, input: Partial<Adjustment> = {}, requestId: string = randomUUID(), staff = "staff-1") =>
      adjust(services(), staff, { customerId, points: 100, reason: "Goodwill", componentBookingId: null, ...input }, requestId);

    it("saves what changed, with who, when and why", async () => {
      const customer = await addMember();
      now = after(1000);
      const id = randomUUID();
      const result = await change(customer.toUpperCase(), { reason: " Goodwill " }, id.toUpperCase());
      expect(await entries(customer)).toEqual([{
        id: (result as { id: number }).id, customer_id: customer, kind: "Adjusted", pending: 0, available: 100, reserved: 0, award_id: null, payout_id: null, redemption_id: null, esim_unit_id: null, earned_unit_id: null, component_booking_id: null,
        number: 1, reason: "Goodwill", actor_subject: "staff-1", dedupe_key: `adjustment:${id}`, created_at: after(1000),
      }]);
      expect(result.ok).toBe(true);
    });

    it("changes points once for a request, one after the other or at once", async () => {
      const customer = await addMember();
      await change(customer);
      const id = randomUUID();
      // The debit takes everything, so a repeat judged afresh would be refused.
      const [first, second] = await whileLocked("rewards.members", "customer_id", customer, 2, () => [1, 2].map(() => change(customer, { points: -100 }, id)));
      expect(first).toMatchObject({ ok: true });
      expect([second, await change(customer, { points: -100, reason: " Goodwill " }, id)]).toEqual([first, first]);
      expect(await balance(customer)).toEqual(none);
      expect(await entries(customer)).toHaveLength(2);
    });

    it("does not take a used request for something else", async () => {
      const [customer, other] = [await addMember(), await addMember()];
      const id = randomUUID();
      await change(customer, {}, id);
      const reused = refused("rewards_request_reused");
      for (const input of [{ points: 101 }, { points: 0 }, { reason: "Other" }, { componentBookingId: randomUUID() }]) expect(await change(customer, input, id), JSON.stringify(input)).toEqual(reused);
      expect(await change(customer, {}, id, "staff-2")).toEqual(reused);
      for (const somebody of [other, await addCustomer()]) expect(await change(somebody, {}, id)).toEqual(reused);
      expect(await balance(customer)).toEqual({ ...none, available: 100 });
    });

    it("gives one request to one of two customers at once", async () => {
      const [customer, other] = [await addMember(), await addMember()];
      const id = randomUUID();
      const results = await whileLocked("rewards.members", "customer_id", [customer, other], 2, () => [customer, other].map((each) => change(each, {}, id))) as Awaited<ReturnType<typeof adjust>>[];
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toEqual([refused("rewards_request_reused")]);
      expect((await entries(customer)).length + (await entries(other)).length).toBe(1);
    });

    it("never takes away more than there is, also at once", async () => {
      const customer = await addMember();
      await change(customer);
      await add(customer, { pending: 500 });
      expect(await change(customer, { points: -101 })).toEqual(refused("rewards_balance_too_low"));
      const debits = () => [60, 70, 80].map((points) => change(customer, { points: -points }));
      const results = await whileLocked("rewards.members", "customer_id", customer, 3, debits) as Awaited<ReturnType<typeof adjust>>[];
      expect(results.filter(({ ok }) => ok)).toHaveLength(1);
      expect(results.filter(({ ok }) => !ok)).toEqual([refused("rewards_balance_too_low"), refused("rewards_balance_too_low")]);
      const { available } = await balance(customer);
      expect([40, 30, 20]).toContain(available);
      expect(await change(customer, { points: -available })).toMatchObject({ ok: true });
      expect(await balance(customer)).toEqual({ ...none, pending: 500 });
    });

    it("gives points to somebody below zero", async () => {
      const customer = await addMember();
      await add(customer, { kind: "Reversed", available: -500 });
      expect(await change(customer)).toMatchObject({ ok: true });
      expect((await balance(customer)).available).toBe(-400);
    });

    it("works for somebody who left, not for somebody who never joined", async () => {
      const customer = await addMember();
      await leave(services(), customer);
      expect(await change(customer)).toMatchObject({ ok: true });
      for (const id of [await addCustomer(), randomUUID(), "not-a-uuid"]) expect(await change(id)).toEqual(refused("rewards_member_not_found"));
    });

    it("is not for staff themselves", async () => {
      const subject = randomUUID();
      const [own, other] = [await addMember(subject), await addMember()];
      for (const points of [100, -100]) expect(await change(own, { points }, randomUUID(), subject)).toEqual(refused("rewards_own_points"));
      expect(await entries(own)).toEqual([]);
      expect(await change(other, {}, randomUUID(), subject)).toMatchObject({ ok: true });
      expect(await change(own)).toMatchObject({ ok: true });
    });

    it.each([
      ["rewards_points_invalid", { points: 0 }], ["rewards_points_invalid", { points: 1.5 }], ["rewards_points_invalid", { points: NaN }],
      ["rewards_points_invalid", { points: 1_000_001 }], ["rewards_points_invalid", { points: -1_000_001 }], ["rewards_points_invalid", { points: "5" as unknown as number }],
      ["rewards_reason_required", { reason: " " }], ["rewards_reason_too_long", { reason: "x".repeat(501) }], ["rewards_reason_invalid", { reason: "Good\0will" }],
      ["rewards_booking_not_found", { componentBookingId: randomUUID() }], ["rewards_booking_not_found", { componentBookingId: "not-a-uuid" }],
    ] satisfies [string, Partial<Adjustment>][])("refuses %s for %j", async (code, input) => {
      const customer = await addMember();
      expect(await change(customer, input)).toEqual(refused(code));
      expect(await entries(customer)).toEqual([]);
    });

    it("takes the greatest and least, and a request must have an ID", async () => {
      const customer = await addMember();
      for (const points of [1_000_000, -1_000_000]) expect(await change(customer, { points, reason: "x".repeat(500) })).toMatchObject({ ok: true });
      expect(await change(customer, {}, "not-a-uuid")).toEqual(refused("rewards_request_invalid"));
    });
  });

  it("names a booking only for the customer who made it", async () => {
    const [mine, theirs] = [startJourney(database.db), startJourney(database.db)];
    const [booking, foreign] = [await mine.acceptOffer(true), await theirs.acceptOffer(true)];
    const { id: customer } = (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [mine.subject]))!;
    // Neither an account nor a booking makes anybody a member.
    expect(await joinedAtOf(database.db, customer)).toBeNull();
    await join(services(), customer, 1);
    const name = (componentBookingId: string) => adjust(services(), "staff-1", { customerId: customer, points: 5, reason: "Late", componentBookingId }, randomUUID());
    expect(await name(foreign.componentId)).toEqual(refused("rewards_booking_not_found"));
    expect(await name(booking.componentId)).toEqual(refused("rewards_booking_not_adjustable"));
    await database.db.run("insert into rewards.awards (component_booking_id, customer_id, outcome, paid, points, created_at) values ($1, $2, 'NotMember', 1000, 0, $3)", [booking.componentId, customer, now]);
    expect(await name(booking.componentId.toUpperCase())).toMatchObject({ ok: true });
    await add(customer, { pending: 7, componentBookingId: foreign.componentId });
    const listed = (await mine.get(booking)).currentRevision.components[0].title;
    expect(listed).toEqual(expect.stringMatching(/./));
    const { items } = await activityOf(database.db, customer, null, 20);
    expect(items.map((item) => item.booking)).toEqual([null, { checkoutId: booking.id, title: listed }]);
  });

  it("outlives an unpaid checkout that it names", async () => {
    const journey = startJourney(database.db);
    const checkout = await journey.acceptOffer(true);
    const { id: customer } = (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [journey.subject]))!;
    await join(services(), customer, 1);
    // As corrections were saved before they needed an award.
    await add(customer, { kind: "Adjusted", available: 5, reason: "Late", actorSubject: "staff-1", componentBookingId: checkout.componentId });
    const [kept, held] = [await entries(customer), await balance(customer)];
    await sweepRetention({ db: database.db, now: () => new Date("2027-02-15T00:00:00Z"), files: new MemoryFiles() });
    expect(await database.db.query("select 1 from booking.checkout_sessions where id = $1", [checkout.id])).toEqual([]);
    expect(await entries(customer)).toEqual(kept);
    expect(kept).toMatchObject([{ component_booking_id: checkout.componentId }]);
    expect(await balance(customer)).toEqual(held);
    expect((await activityOf(database.db, customer, null, 20)).items).toMatchObject([{ points: 5, booking: null }]);
  });

  describe("activity", () => {
    it("shows what each entry changed, newest first, a page at a time", async () => {
      const [customer, other] = [await addMember(), await addMember()];
      await add(customer, { pending: 200 });
      await add(other, { pending: 999 });
      await add(customer, { kind: "Available", pending: -200, available: 200 });
      await add(customer, { kind: "Reversed", available: -200 });
      await add(customer, { kind: "Reversed", pending: -30 });
      await add(customer, { kind: "Adjusted", pending: -30, available: -20, reason: "Secret", actorSubject: "staff-1" });
      const first = await activityOf(database.db, customer, null, 3);
      expect(first.items).toEqual([["Adjusted", -50], ["Reversed", -30], ["Reversed", -200]].map(([kind, points], index) =>
        ({ id: 5 - index, kind, points, exactPoints: points, isFromCancelledBooking: false, createdAt: start, booking: null, esim: null })));
      expect(first.next).toBe(first.items[2]!.id);
      const second = await activityOf(database.db, customer, first.next, 2);
      expect(second.items.map(({ kind, points }) => [kind, points])).toEqual([["Available", 200], ["Pending", 200]]);
      expect(second.next).toBeNull();
      expect(await activityOf(database.db, await addCustomer(), null, 3)).toEqual({ items: [], next: null });
    });
  });

  describe("the API", () => {
    const client = (subject: string | null, change: Parameters<typeof testClient>[1] = {}) => testClient(database.db, { now: () => now, ...change }).as(subject);
    const routes = [["GET", "/me/rewards"], ["POST", "/me/rewards/membership"], ["DELETE", "/me/rewards/membership"], ["GET", "/me/rewards/activity"]] as const;
    const someone = async () => {
      const subject = `customer-${randomUUID()}`;
      return { subject, id: await addCustomer("Active", subject), api: client(subject) };
    };
    const joined = async () => {
      const person = await someone();
      expect((await person.api.send("POST", "/me/rewards/membership", { termsVersion: 1 })).status).toBe(200);
      return person;
    };
    const answers = async (api: ReturnType<typeof client>) => {
      const replies = await Promise.all(routes.map(([method, path]) => api.send(method, path, method === "POST" ? { termsVersion: 1 } : undefined)));
      return replies.map(({ status, body }) => [status, body.code]);
    };
    const four = <T>(answer: T) => routes.map(() => answer);

    it("says whether somebody could join now, whoever asks", async () => {
      const [member, stranger] = [await joined(), await someone()];
      const open = async () => {
        const seen = await Promise.all([member, stranger].map(async ({ api }) => (await api.send("GET", "/me/rewards")).body.isOpen));
        // Joining itself has to agree.
        const { id } = await someone();
        return [...seen, (await join(services(), id, 1)).ok];
      };
      expect(await open()).toEqual([true, true, true]);
      now = after(1000);
      await pause();
      expect(await open()).toEqual([false, false, false]);
      now = after(2000);
      await pause(true);
      expect(await open()).toEqual([true, true, true]);
      await database.db.run("truncate rewards.programme_changes");
      expect(await open()).toEqual([false, false, false]);
      // Running, but with nothing to agree to.
      await pause(true);
      await database.db.run("truncate rewards.terms cascade");
      expect((await stranger.api.send("GET", "/me/rewards")).body.isOpen).toBe(false);
      expect((await stranger.api.send("POST", "/me/rewards/membership", { termsVersion: 1 })).status).toBe(409);
    });

    it("answers nobody who is signed out, and says when the programme is off", async () => {
      expect(await answers(client(null))).toEqual(four([401, "request_failed"]));
      const { subject } = await joined();
      const off = { rewardsEnabled: false };
      expect(await answers(client(subject, off))).toEqual(four([404, "rewards_off"]));
      expect(await answers(client("no-profile", off))).toEqual(four([404, "rewards_off"]));
      expect((await client(subject, off).send("POST", "/me/rewards/membership", {})).body.code).toBe("rewards_off");
      expect(await answers(client(null, off))).toEqual(four([401, "request_failed"]));
      expect(await answers(client(subject, { allow: async (limit) => limit !== "PUBLIC_API" }))).toEqual(four([429, "request_failed"]));
    });

    it("wants an active customer", async () => {
      expect(await answers(client("no-profile"))).toEqual(four([409, "profile_required"]));
      const { api } = await joined();
      expect((await api.send("POST", "/me/close")).status).toBe(204);
      expect(await answers(api)).toEqual(four([409, "profile_required"]));
    });

    it("shows the programme to somebody who never joined", async () => {
      const { api } = await someone();
      expect((await api.send("GET", "/me/rewards")).body).toEqual({
        isOpen: true, isMember: false, joinedAt: null, terms: { version: 1, body: "Terms" }, acceptedTermsVersion: null, balance: none, pointsPerAud: 100, value: 0,
      });
      expect((await api.send("GET", "/me/rewards/activity")).body).toEqual({ items: [], next: null });
      await database.db.run("truncate rewards.point_values, rewards.terms cascade");
      expect((await api.send("GET", "/me/rewards")).body).toMatchObject({ terms: null, pointsPerAud: null, value: null });
    });

    it("joins, leaves and joins again, and keeps the points", async () => {
      const { id, api } = await someone();
      now = after(1000);
      const reply = await api.send("POST", "/me/rewards/membership", { termsVersion: 1 });
      expect(reply).toMatchObject({ status: 200, body: { isMember: true, joinedAt: after(1000).toISOString() } });
      expect((await api.send("GET", "/me/rewards")).body).toEqual(reply.body);
      await add(id, { kind: "Available", available: 1999 });
      await add(id, { pending: 500 });
      for (const _ of [1, 2]) expect((await api.send("DELETE", "/me/rewards/membership")).status).toBe(204);
      const left = { isMember: false, joinedAt: null, balance: { available: 1999, pending: 500, reserved: 0 }, value: 19.99 };
      expect((await api.send("GET", "/me/rewards")).body).toMatchObject(left);
      expect((await api.send("GET", "/me/rewards/activity")).body.items).toHaveLength(2);
      now = after(5000);
      expect((await api.send("POST", "/me/rewards/membership", { termsVersion: 1 })).body).toMatchObject({ ...left, isMember: true, joinedAt: now.toISOString() });
    });

    it("says which terms a member accepted, on joining or with a payout since", async () => {
      const { id, api } = await joined();
      const seen = async () => { const { terms, acceptedTermsVersion } = (await api.send("GET", "/me/rewards")).body; return [terms.version, acceptedTermsVersion]; };
      expect(await seen()).toEqual([1, 1]);
      now = after(1000);
      await publishTerms(services(), "staff-1", { body: "New terms", reason: "Test" }, randomUUID());
      expect(await seen()).toEqual([2, 1]);
      const payout = randomUUID();
      await database.db.transaction(async (tx) => {
        await addEntry(tx, { customerId: id, kind: "Available", available: 5000, dedupeKey: randomUUID(), createdAt: now });
        await tx.run(
          `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient)
           values ($1, $2, 'x', 'Requested', 'PayPal', 5000, 100, 0, 50, 2, $3, 'M', 'm', 'x')`, [payout, id, now]);
        await addEntry(tx, { customerId: id, kind: "Reserved", available: -5000, reserved: 5000, payoutId: payout, dedupeKey: randomUUID(), createdAt: now });
      });
      expect(await seen()).toEqual([2, 2]);
      now = after(2000);
      await publishTerms(services(), "staff-1", { body: "Newest terms", reason: "Test" }, randomUUID());
      for (const [method, body, expected] of [["DELETE", undefined, [3, null]], ["POST", { termsVersion: 3 }, [3, 3]]] as const) {
        await api.send(method, "/me/rewards/membership", body);
        expect(await seen()).toEqual(expected);
      }
    });

    it("says why somebody cannot join", async () => {
      const { api } = await someone();
      const attempt = async (termsVersion: unknown) => {
        const { status, body } = await api.send("POST", "/me/rewards/membership", { termsVersion });
        return [status, body.code];
      };
      expect(await attempt(2)).toEqual([409, "rewards_terms_changed"]);
      for (const version of ["1", 1.5, null]) expect(await attempt(version)).toEqual([400, "request_failed"]);
      expect((await api.send("POST", "/me/rewards/membership", { termsVersion: 1, isAdult: true })).status).toBe(400);
      now = after(1000);
      await pause();
      expect(await attempt(1)).toEqual([409, "rewards_not_running"]);
    });

    it.each([
      [100, 1999, 19.99], [300, 1000, 3.33], [300, 2999, 9.99], [10_000, 99, 0], [7, 1_000_000_000_000, 142_857_142_857.14],
      // A floating-point division gives one cent less.
      [100, 900_000_000_154, 9_000_000_001.54], [100, -500, 0],
    ])("values points at %s to the dollar: %s are worth %s", async (pointsPerAud, available, value) => {
      const { id, api } = await joined();
      now = after(1000);
      await publishValue(services(), "staff-1", { pointsPerAud, reason: "Test" }, randomUUID());
      await add(id, { kind: "Reversed", available });
      expect((await api.send("GET", "/me/rewards")).body).toMatchObject({ balance: { ...none, available }, pointsPerAud, value });
    });

    it("shows whole points, and what those are worth, and keeps the rest", async () => {
      const { id, api } = await joined();
      const shown = async () => {
        const { balance: { available, pending }, value } = (await api.send("GET", "/me/rewards")).body;
        return [available, pending, value];
      };
      await add(id, { kind: "Available", available: 25.476 });
      await add(id, { pending: 4.524 });
      expect(await shown()).toEqual([25, 4, 0.25]);
      await add(id, { kind: "Available", pending: -4.524, available: 4.524 });
      expect(await shown()).toEqual([30, 0, 0.3]);
      await add(id, { kind: "Reversed", available: -30.5 });
      expect(await balance(id)).toEqual({ ...none, available: -0.5 });
      expect(await shown()).toEqual([-1, 0, 0]);
    });

    it("lists whole points, toward zero, beside the exact ones", async () => {
      const { id, api } = await joined();
      for (const available of [25.476, -0.5, -30.5, 7]) await add(id, { kind: "Adjusted", available, reason: "Test", actorSubject: "staff-1" });
      expect((await api.send("GET", "/me/rewards/activity")).body.items.map((item: { points: number; exactPoints: number }) => [item.points, item.exactPoints]))
        .toEqual([[7, 7], [-30, -30.5], [0, -0.5], [25, 25.476]]);
    });

    it("never shows one customer's points to another", async () => {
      const [mine, theirs] = [await joined(), await joined()];
      await add(theirs.id, { pending: 777 });
      await add(theirs.id, { kind: "Available", available: 888 });
      const newest = (await entries(theirs.id)).at(-1)!.number as number;
      expect((await mine.api.send("GET", "/me/rewards")).body).toMatchObject({ balance: none, value: 0 });
      for (const query of ["", `?before=${newest + 1}`]) expect((await mine.api.send("GET", `/me/rewards/activity${query}`)).body).toEqual({ items: [], next: null });
      expect((await theirs.api.send("GET", "/me/rewards")).body.balance).toEqual({ available: 888, pending: 777, reserved: 0 });
    });

    it("lists activity 20 at a time, without who and why", async () => {
      const { id, api } = await joined();
      for (let index = 1; index <= 21; index++) await adjust(services(), "staff-name", { customerId: id, points: index, reason: "Private", componentBookingId: null }, randomUUID());
      const first = await api.send("GET", "/me/rewards/activity");
      expect(first.body.items.map((item: { points: number }) => item.points)).toEqual(Array.from({ length: 20 }, (_, index) => 21 - index));
      expect(first.body.items[0]).toEqual({ id: 21, kind: "Adjusted", points: 21, exactPoints: 21, isFromCancelledBooking: false, createdAt: start.toISOString(), booking: null, esim: null });
      expect((await api.send("GET", `/me/rewards/activity?before=${first.body.next}`)).body).toMatchObject({ items: [{ points: 1 }], next: null });
      for (const before of ["", "x", "-1", "0", "1.5", "1e3", "99999999999999999999"]) expect((await api.send("GET", `/me/rewards/activity?before=${before}`)).status, before).toBe(400);
    });

    it("ends the membership with the account, also while the programme is off", async () => {
      for (const rewardsEnabled of [true, false]) {
        const { subject, id } = await joined();
        now = after(1000);
        for (const _ of [1, 2]) expect((await client(subject, { rewardsEnabled }).send("POST", "/me/close")).status).toBe(204);
        expect((await events(id)).map(({ action }) => action)).toEqual(["Joined", "Left"]);
        now = start;
      }
      const { id, api } = await someone();
      expect((await api.send("POST", "/me/close")).status).toBe(204);
      expect(await events(id)).toEqual([]);
    });

    it.each(["membership_events", "notification_outbox"])("closes nothing, takes nothing and ends nothing when writing to %s fails", async (table) => {
      const { subject, id } = await joined();
      await add(id, { pending: 5 });
      const broken = { ...database.db, transaction: <T>(work: (tx: typeof database.db) => Promise<T>) => database.db.transaction((tx) => {
        const failing: typeof tx = { ...tx, transaction: (inner) => inner(failing), run: (sql, values) => sql.includes(table) ? Promise.reject(new Error("down")) : tx.run(sql, values) };
        return work(failing);
      }) };
      expect((await testClient(broken).as(subject).send("POST", "/me/close", { pointsLost: 5 })).status).toBe(500);
      expect(await balance(id)).toEqual({ ...none, pending: 5 });
      expect(await database.db.one("select status from consumer.customers where id = $1", [id])).toEqual({ status: "Active" });
      expect(await joinedAtOf(database.db, id)).toEqual(start);
    });

    it("closes an account while it joins, leaves and is adjusted", async () => {
      // The one that waits for the customer sees that they have gone.
      const { id, api } = await joined();
      await leave(services(), id);
      const [closed, refusal] = await whileLocked("rewards.members", "customer_id", id, 2, () => {
        const closing = api.send("POST", "/me/close");
        return [closing, vi.waitFor(async () => expect(await lockWaits(database.db)).toHaveLength(1))
          .then(() => join(services(), id, 1))];
      });
      expect(closed).toMatchObject({ status: 204 });
      expect(refusal).toEqual(refused("profile_required"));

      for (let round = 0; round < 10; round++) {
        const person = await (round % 2 ? joined() : someone());
        const request = { customerId: person.id, points: 5, reason: "Test", componentBookingId: null };
        const [closing, joining, , adjusted] = await Promise.all([
          person.api.send("POST", "/me/close"), person.api.send("POST", "/me/rewards/membership", { termsVersion: 1 }),
          person.api.send("DELETE", "/me/rewards/membership"), adjust(services(), "staff-1", request, randomUUID()),
        ]);
        // The points came first, or not at all.
        if (adjusted.ok) {
          expect(closing).toMatchObject({ status: 409, body: { code: "points_would_be_lost", points: 5 } });
          expect((await person.api.send("POST", "/me/close", { pointsLost: 5 })).status).toBe(204);
        } else expect(closing.status).toBe(204);
        expect([200, 409]).toContain(joining.status);
        expect(await balance(person.id)).toEqual(none);
        expect(await joinedAtOf(database.db, person.id)).toBeNull();
      }
    });

    it("plans no correction for somebody who joins while it is made", async () => {
      const { id, api } = await someone();
      let locks = 0;
      // They join once the lock has found nobody, and close the account before the entry would be added.
      const between: typeof database.db = { ...database.db, transaction: (work) => database.db.transaction((tx) => work({ ...tx, one: async (sql, values) => {
        const isLock = /from rewards\.members .* for no key update/.test(sql);
        if (isLock && ++locks === 2) expect((await api.send("POST", "/me/close")).status).toBe(204);
        const row = await tx.one(sql, values);
        if (isLock && locks === 1) expect(await join(services(), id, 1)).toEqual({ ok: true });
        return row as any;
      } })) };
      const request = { customerId: id, points: 5, reason: "Test", componentBookingId: null };
      expect(await adjust({ ...services(), db: between }, "staff-1", request, randomUUID())).toEqual(refused("rewards_member_not_found"));
      expect(locks).toBe(1);
      expect(await balance(id)).toEqual(none);
    });

    describe("closing an account with points", () => {
      const close = (api: ReturnType<typeof client>, body?: unknown) => api.send("POST", "/me/close", body);
      const moved = async (id: string) => (await entries(id)).map(({ kind, pending, available }) => [kind, pending, available]);
      const isOpen = async (id: string) => (await database.db.one<{ status: string }>("select status from consumer.customers where id = $1", [id]))!.status === "Active";
      const emailed = () => database.db.query("select payload_json as payload from booking.notification_outbox where template = 'account-closed-v1' order by created_at, id");
      const adjusting = (id: string, points: number, requestId: string = randomUUID(), mayGoBelowZero = false) =>
        adjust(services(), "staff-1", { customerId: id, points, reason: "Test", componentBookingId: null, mayGoBelowZero }, requestId);
      beforeEach(() => database.db.run("truncate booking.notification_outbox cascade"));

      it.each([true, false])("needs their exact number, also while the programme is off: %s", async (rewardsEnabled) => {
        const { subject, id } = await joined();
        const api = client(subject, { rewardsEnabled });
        await add(id, { kind: "Available", available: 800 });
        await add(id, { pending: 7 });
        const before = await entries(id);
        for (const body of [undefined, {}, { pointsLost: 806 }, { pointsLost: 808 }, { pointsLost: 800 }, { pointsLost: 0 }, { pointsLost: -807 }]) {
          expect(await close(api, body), JSON.stringify(body)).toMatchObject({ status: 409, body: { code: "points_would_be_lost", points: 807, value: 8.07 } });
        }
        expect([await entries(id), await isOpen(id), await joinedAtOf(database.db, id), await emailed()]).toEqual([before, true, start, []]);

        now = after(1000);
        expect((await close(api, { pointsLost: 807 })).status).toBe(204);
        expect(await isOpen(id)).toBe(false);
        expect(await balance(id)).toEqual(none);
        expect((await entries(id)).at(-1)).toMatchObject({ kind: "Forfeited", available: -800, pending: -7, reserved: 0, award_id: null, payout_id: null, created_at: now });
        expect((await activityOf(database.db, id, null, 1)).items).toMatchObject([{ kind: "Forfeited", points: -807 }]);
        expect(await emailed()).toEqual([{ payload: JSON.stringify({ pointsLost: 807 }) }]);
        // Closed already, so every answer is the first one's.
        for (const body of [undefined, { pointsLost: 807 }, { pointsLost: 1 }]) expect((await close(api, body)).status).toBe(204);
        expect(await entries(id)).toHaveLength(3);
        expect(await emailed()).toHaveLength(1);
      });

      it("no longer counts them as owed", async () => {
        const [gone, stays] = [await joined(), await joined()];
        await add(gone.id, { kind: "Available", available: 800 });
        await add(gone.id, { pending: 7 });
        await add(stays.id, { pending: 50 });
        expect(await exposure(database.db, now)).toMatchObject({ members: 2, available: 800, pending: 57 });
        await close(gone.api, { pointsLost: 807 });
        expect(await exposure(database.db, now)).toMatchObject({ members: 1, available: 0, pending: 50, reserved: 0, belowZero: 0 });
        expect((await membersBehind(database.db, now, "owed", 0, 10)).members.map(({ customerId }) => customerId)).toEqual([stays.id]);
      });

      it("says no value when none is published", async () => {
        const { id, api } = await joined();
        await database.db.run("truncate rewards.point_values cascade");
        await add(id, { pending: 5 });
        expect((await close(api)).body).toMatchObject({ code: "points_would_be_lost", points: 5, value: null });
      });

      it.each([{ pointsLost: "5" }, { pointsLost: 5.5 }, { pointsLost: null }, { points: 5 }, "{", []])("cannot read %j", async (body) => {
        const { id, api } = await joined();
        await add(id, { pending: 5 });
        expect((await close(api, body)).status).toBe(400);
        expect(await isOpen(id)).toBe(true);
      });

      it("asks again when the number changed", async () => {
        const { id, api } = await joined();
        await add(id, { pending: 5 });
        expect((await close(api)).body.points).toBe(5);
        await adjusting(id, 3);
        expect(await close(api, { pointsLost: 5 })).toMatchObject({ status: 409, body: { points: 8, value: 0.08 } });
        expect(await balance(id)).toEqual({ available: 3, pending: 5, reserved: 0 });
        expect((await close(api, { pointsLost: 8 })).status).toBe(204);
        expect(await balance(id)).toEqual(none);
      });

      it.each([
        // Available and pending before, the entry, and what is left available.
        ["nothing", 0, 0, null, 0], ["a balance below zero", -5, 0, null, -5], ["pending points that make up for it", -300, 300, [-300, 300], 0],
        ["pending points that make up for some of it", -500, 300, [-300, 300], -200],
      ] as const)("asks nothing and takes nothing with %s", async (_, available, pending, entry, left) => {
        const { id, api } = await joined();
        if (available) await add(id, { kind: "Reversed", available });
        if (pending) await add(id, { pending });
        const before = await moved(id);
        // A number from before does not matter either.
        expect((await close(api, available ? { pointsLost: 50 } : undefined)).status).toBe(204);
        expect(await moved(id)).toEqual([...before, ...(entry ? [["Forfeited", ...entry]] : [])]);
        expect(await balance(id)).toEqual({ ...none, available: left });
        expect(await emailed()).toEqual([{ payload: "{}" }]);
      });

      it.each([["Pending", 0.4, 0], ["Available", 0, 0.4]] as const)("asks nothing about less than one point, and takes it: %s", async (kind, pending, available) => {
        const { id, api } = await joined();
        await add(id, { kind, pending, available });
        expect((await close(api)).status).toBe(204);
        expect(await moved(id)).toEqual([[kind, pending, available], ["Forfeited", 0 - pending, 0 - available]]);
        expect([await balance(id), await emailed()]).toEqual([none, [{ payload: "{}" }]]);
      });

      it("asks about whole points, and takes the exact number", async () => {
        const { id, api } = await joined();
        await add(id, { kind: "Available", available: 800.9 });
        await add(id, { pending: 6.576 });
        for (const pointsLost of [806, 808]) expect(await close(api, { pointsLost })).toMatchObject({ status: 409, body: { points: 807, value: 8.07 } });
        expect((await close(api, { pointsLost: 807 })).status).toBe(204);
        expect((await moved(id)).at(-1)).toEqual(["Forfeited", -6.576, -800.9]);
        expect([await balance(id), await emailed()]).toEqual([none, [{ payload: JSON.stringify({ pointsLost: 807 }) }]]);
      });

      it.each([[-0.5, 0.9, [-0.9, 0.5], 0], [-0.5, 0.3, [-0.3, 0.3], -0.2], [-0.5, 0, null, -0.5]] as const)("asks nothing with %s available and %s pending", async (available, pending, entry, left) => {
        const { id, api } = await joined();
        await add(id, { kind: "Reversed", available });
        if (pending) await add(id, { pending });
        expect((await close(api)).status).toBe(204);
        expect((await moved(id)).at(-1)).toEqual(entry ? ["Forfeited", ...entry] : ["Reversed", 0, available]);
        expect(await balance(id)).toEqual({ ...none, available: left });
      });

      it("takes what is left when more is pending than available is below zero", async () => {
        const { id, api } = await joined();
        await add(id, { kind: "Reversed", available: -300 });
        await add(id, { pending: 500 });
        expect((await close(api)).body).toMatchObject({ points: 200, value: 2 });
        expect((await close(api, { pointsLost: 200 })).status).toBe(204);
        expect(await balance(id)).toEqual(none);
        expect((await activityOf(database.db, id, null, 1)).items).toMatchObject([{ kind: "Forfeited", points: -200 }]);
      });

      it("lets nothing change them afterwards", async () => {
        const { id, api } = await joined();
        const requestId = randomUUID();
        const given = await adjusting(id, 5, requestId);
        await close(api, { pointsLost: 5 });
        const before = await entries(id);
        for (const points of [5, -5]) expect(await adjusting(id, points, randomUUID(), true)).toEqual(refused("rewards_account_closed"));
        // A repeated form still gets its first answer.
        expect(await adjusting(id, 5, requestId)).toEqual(given);
        for (const entry of [{ pending: 5 }, { kind: "Available", available: 5 }, { kind: "Reversed", available: -5 }] as const) await expect(add(id, entry)).rejects.toThrow("account is closed");
        expect(await entries(id)).toEqual(before);
      });

      it("never gives points", async () => {
        const { id } = await joined();
        await expect(add(id, { kind: "Forfeited", pending: -5, available: 6 })).rejects.toMatchObject({ constraint: "entries_forfeited_check" });
        expect(await add(id, { kind: "Forfeited", pending: -5, available: 5 })).not.toBeNull();
      });

      it("takes them once from two tabs", async () => {
        const { id, api } = await joined();
        await add(id, { pending: 5 });
        const replies = await whileLocked("consumer.customers", "id", id, 2, () => [close(api, { pointsLost: 5 }), close(api, { pointsLost: 5 })]);
        expect(replies.map((reply) => (reply as { status: number }).status)).toEqual([204, 204]);
        expect(await moved(id)).toEqual([["Pending", 5, 0], ["Forfeited", -5, 0]]);
        expect(await emailed()).toHaveLength(1);
      });

      it("meets a correction: whichever is second sees what the first did", async () => {
        for (const isClosingFirst of [true, false]) {
          const { id, api } = await joined();
          await add(id, { pending: 5 });
          const work = [() => close(api, { pointsLost: 5 }), () => adjusting(id, 3)];
          if (!isClosingFirst) work.reverse();
          const all: Promise<unknown>[] = [];
          await database.db.transaction(async (tx) => {
            await tx.run("select 1 from rewards.members where customer_id = $1 for no key update", [id]);
            for (const each of work) {
              all.push(each());
              await vi.waitFor(async () => {
                await tx.run("select pg_stat_clear_snapshot()");
                expect(await lockWaits(tx)).toHaveLength(all.length);
              });
            }
          });
          const results = await Promise.all(all);
          if (isClosingFirst) expect(results).toMatchObject([{ status: 204 }, refused("rewards_account_closed")]);
          else expect(results).toMatchObject([{ ok: true }, { status: 409, body: { code: "points_would_be_lost", points: 8 } }]);
          expect([await isOpen(id), await balance(id)]).toEqual(isClosingFirst ? [false, none] : [true, { available: 3, pending: 5, reserved: 0 }]);
        }
      });
    });

    describe("as docs/api/openapi.json describes it", () => {
      it("answers with the types it names", async () => {
        const journey = startJourney(database.db);
        const { componentId } = await journey.acceptOffer(true);
        const { id } = (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [journey.subject]))!;
        const api = client(journey.subject);
        const body = async (method: string, path: string, sent?: unknown) => (await api.send(method, path, sent)).body;
        const request = { termsVersion: 1 };
        expectSchema(described("POST", "/me/rewards/membership").requestBody!.content["application/json"]!.schema, [request], "join");
        const joinedNow = await body("POST", "/me/rewards/membership", request);
        for (let index = 0; index < 21; index++) await add(id, { kind: "Available", available: index % 3 ? 5 : 5.25, componentBookingId: index % 2 ? componentId : null });
        const pages = [await body("GET", "/me/rewards/activity"), await body("GET", "/me/rewards/activity?before=2")];
        const member = await body("GET", "/me/rewards");
        await leave(services(), id);
        await database.db.run("truncate rewards.point_values, rewards.terms cascade");
        const answer = (method: string, path: string) => described(method, path).responses["200"]!.content!["application/json"]!.schema;
        expectSchema(answer("GET", "/me/rewards"), [member, await body("GET", "/me/rewards")], "rewards");
        expect(answer("POST", "/me/rewards/membership")).toEqual(answer("GET", "/me/rewards"));
        expect(sorted(Object.keys(joinedNow))).toEqual(sorted(Object.keys(member)));
        // Points used for an eSIM are in esim-points.test.ts.
        const ofEsim = { ...pages[0].items[0], esim: { orderId: componentId, name: "x" } };
        expectSchema(answer("GET", "/me/rewards/activity"), [...pages, { items: [ofEsim], next: null }], "activity");
      });

      it("answers with the statuses it names", async () => {
        const { subject } = await joined();
        for (const [method, path] of routes) {
          const sent = method === "POST" ? { termsVersion: 1 } : undefined;
          const replies = [
            await client(null).send(method, path, sent), await client(subject, { rewardsEnabled: false }).send(method, path, sent),
            await client("no-profile").send(method, path, sent), await client(subject, { allow: async () => false }).send(method, path, sent),
            await client(subject).send(method, path, sent),
            ...(method === "POST" ? [await client(subject).send(method, path, {}), await client(subject).send(method, path, "x", { "content-type": "text/plain" })] : []),
            ...(path.endsWith("/activity") ? [await client(subject).send(method, `${path}?before=x`)] : []),
          ];
          const { responses } = described(method, path);
          expect(sorted(replies.map(({ status }) => String(status))), `${method} ${path}`).toEqual(sorted(Object.keys(responses)));
          for (const { status, headers } of replies.filter((reply) => reply.status >= 400)) {
            expect(headers.get("content-type")).toBe("application/problem+json");
            expect(responses[status]!.content, `${method} ${path} ${status}`).toEqual({ "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetails" } } });
          }
        }
      });
    });
  });

  it.each(["members", "membership_events", "entries"])("never changes or deletes a row of %s", async (table) => {
    await add(await addMember(), { pending: 5 });
    await expect(database.db.run(`update rewards.${table} set created_at = now()`)).rejects.toThrow("append-only");
    await expect(database.db.run(`delete from rewards.${table}`)).rejects.toThrow("append-only");
  });
});
