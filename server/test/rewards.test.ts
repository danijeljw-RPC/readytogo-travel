import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { pointsFor } from "../src/rewards/points.ts";
import {
  currentTerms, isRunningAt, type Product, publishRule, publishTerms, publishValue, ruleAt, setRunning, valueAt,
} from "../src/rewards/settings.ts";
import { DUFFEL } from "../src/suppliers/duffel.ts";
import { LITEAPI } from "../src/suppliers/liteapi.ts";
import { useDatabase } from "./harness.ts";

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
    expect(pointsFor(paid, percentage, pointsPerAud, maximum)).toBe(points);
  });
});

describe("points programme settings", () => {
  const database = useDatabase();
  const start = new Date("2027-01-10T00:00:00.000Z");
  /** Midnight, this many days after the start. */
  const day = (days: number) => new Date(start.getTime() + days * 86_400_000);
  beforeEach(() => database.db.run("truncate rewards.programme_changes, rewards.point_values, rewards.terms, rewards.earning_rules"));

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

    it("gives terms published at once different versions", async () => {
      const saved = await Promise.all(["A", "B", "C", "D", "E", "F"].map((body) => addTerms(body)));
      expect(saved.every((result) => result.ok)).toBe(true);
      expect((await rows("terms")).map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it.each([
      ["rewards_reason_required", { reason: " " }], ["rewards_reason_too_long", { reason: "x".repeat(501) }],
      ["rewards_provider_unknown", { provider: "Sabre" }], ["rewards_provider_unknown", { provider: "" }],
      ["rewards_percentage_invalid", { percentage: 1.005 }], ["rewards_percentage_invalid", { percentage: -1 }],
      ["rewards_percentage_invalid", { percentage: 100.01 }], ["rewards_percentage_invalid", { percentage: NaN }],
      ["rewards_maximum_invalid", { maximumPoints: 0 }], ["rewards_maximum_invalid", { maximumPoints: 1.5 }],
      ["rewards_maximum_invalid", { maximumPoints: 2 ** 53 }], ["rewards_maximum_invalid", { percentage: null, maximumPoints: 500 }],
      ["rewards_start_invalid", { startsAt: new Date(NaN) }], ["rewards_start_in_past", { startsAt: new Date(start.getTime() - 1) }],
    ] satisfies [string, Partial<typeof rule>][])("refuses a rule: %s for %j", async (code, change) => {
      expect(await addRule(change)).toEqual(refused(code));
      expect(await counts()).toEqual([0, 0, 0, 0]);
    });

    it("refuses a value, terms or a change that is not complete", async () => {
      for (const value of [0, 10_001, 1.5, NaN]) expect(await addValue(value)).toEqual(refused("rewards_value_invalid"));
      expect(await addValue(100, " ")).toEqual(refused("rewards_reason_required"));
      expect(await addTerms(" ")).toEqual(refused("rewards_terms_required"));
      expect(await addTerms("x".repeat(10_001))).toEqual(refused("rewards_terms_too_long"));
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

    it("does not start on a rule that was withdrawn", async () => {
      await addValue();
      await addTerms();
      await addRule();
      await addRule({ percentage: null });
      await addRule({ product: "Flight", startsAt: day(3) });
      await addRule({ product: "Flight", percentage: null, startsAt: day(3) });
      expect(await run(true)).toEqual(refused("rewards_not_ready"));
    });

    it("can always be paused", async () => {
      expect(await run(false, "Pause")).toMatchObject({ ok: true });
      expect(await isRunningAt(database.db, start)).toBe(false);
    });
  });
});
