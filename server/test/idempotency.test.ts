import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fingerprint, type OnceReply, once } from "../src/lib/idempotency.ts";
import { useDatabase } from "./harness.ts";

type Value = Record<string, unknown>;
const done = (value: Value): OnceReply<Value> => ({ outcome: "Completed", status: 200, value });

describe("idempotent operations", () => {
  const database = useDatabase();
  const start = new Date("2026-12-28T08:00:00Z");
  const operation = (now = start, options: { print?: string; leaseMs?: number; key?: { customerId: string; key: string } } = {}) => ({
    ...(options.key ?? { customerId: randomUUID(), key: "key" }), operation: "test", now: () => now,
    fingerprint: options.print ?? "A", pending: { status: 202, value: { state: "pending" } }, ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
  });

  it("ignores property order in fingerprints", () => {
    expect(fingerprint({ a: 1, b: { c: [1, 2], d: null } })).toBe(fingerprint({ b: { d: null, c: [1, 2] }, a: 1 }));
    expect(fingerprint({ a: [1, 2] })).not.toBe(fingerprint({ a: [2, 1] }));
  });

  it("replays the first response and refuses a different request", async () => {
    const input = operation();
    expect(await once(database.db, input, async () => done({ n: 1 }))).toMatchObject({ value: { n: 1 }, isReplay: false });
    expect(await once(database.db, input, async () => done({ n: 2 }))).toMatchObject({ value: { n: 1 }, isReplay: true });
    expect(await once(database.db, { ...input, fingerprint: "B" }, async () => done({ n: 3 }))).toMatchObject({ outcome: "Conflict", value: null });
  });

  it("frees the key when nothing happened", async () => {
    const input = operation();
    await once(database.db, input, async () => ({ outcome: "Released", status: 502, value: {} }));
    expect(await once(database.db, input, async () => done({ n: 2 }))).toMatchObject({ value: { n: 2 }, isReplay: false });
  });

  it("holds an interrupted key for its lease, then lets one caller resume", async () => {
    const key = { customerId: randomUUID(), key: "key" };
    await expect(once(database.db, operation(start, { key }), async () => { throw new Error("crash"); })).rejects.toThrow("crash");
    const soon = new Date(start.getTime() + 60_000);
    expect(await once(database.db, operation(soon, { key }), async () => done({}))).toMatchObject({ outcome: "InProgress", value: { state: "pending" } });
    const later = new Date(start.getTime() + 301_000);
    let runs = 0;
    const results = await Promise.all([1, 2, 3, 4].map(() => once(database.db, operation(later, { key }), async () => { runs++; return done({ resumed: true }); })));
    expect(runs).toBe(1);
    expect(results.filter((result) => !result.isReplay)).toHaveLength(1);
  });

  it("runs once when identical requests race", async () => {
    const input = operation();
    let runs = 0;
    await Promise.all([1, 2, 3, 4].map(() => once(database.db, input, async () => { runs++; return done({}); })));
    expect(runs).toBe(1);
  });

  it("never lets a slow retry overwrite a finished response", async () => {
    const input = operation(start, { leaseMs: 0 });
    await expect(once(database.db, input, async () => { throw new Error("crash"); })).rejects.toThrow();
    const slow = await once(database.db, input, async () => {
      await once(database.db, input, async () => done({ winner: "fast" }));
      return done({ winner: "slow" });
    });
    expect(slow).toMatchObject({ value: { winner: "fast" }, isReplay: true });
  });

  it.each(["cardNumber", "customerPassport", "api_key", "accessToken", "CVV"])("refuses to store %s", async (field) => {
    await expect(once(database.db, operation(), async () => done({ nested: [{ [field]: "secret" }] }))).rejects.toThrow("reusable credentials");
  });
  it("allows harmless names that contain one", async () => {
    expect(await once(database.db, operation(), async () => done({ companyName: "Expand" }))).toMatchObject({ outcome: "Completed" });
  });
});
