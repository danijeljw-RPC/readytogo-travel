import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testClient, useDatabase } from "./harness.ts";

describe("platform", () => {
  const database = useDatabase();

  it("returns the product identity", async () => {
    const { status, body } = await testClient(database.db).send("GET", "/platform");
    expect(status).toBe(200);
    expect(body).toEqual({ product: "readytogo.travel", shortcode: "RTGT", apiVersion: "v1", registrationOpen: false, couponsEnabled: true, rewardsEnabled: true, payoutsEnabled: true, pointsAtCheckoutEnabled: true, esimsEnabled: true, esimCruisesEnabled: true, esimTopUpsEnabled: true, hotelsEnabled: false, flightsEnabled: false, experiencesEnabled: false, flightDatesEnabled: false });
  });

  it("says whether coupons, points, payouts and paying with points are switched on", async () => {
    expect((await testClient(database.db, { rewardsEnabled: false }).send("GET", "/platform")).body.rewardsEnabled).toBe(false);
    expect((await testClient(database.db, { couponsEnabled: false }).send("GET", "/platform")).body.couponsEnabled).toBe(false);
    // Payouts need the points programme.
    for (const off of [{ payoutsEnabled: false }, { rewardsEnabled: false }]) expect((await testClient(database.db, off).send("GET", "/platform")).body.payoutsEnabled).toBe(false);
    for (const flag of ["esimCruisesEnabled", "esimTopUpsEnabled"]) {
      for (const off of [{ [flag]: false }, { esimsEnabled: false }]) expect((await testClient(database.db, off).send("GET", "/platform")).body[flag]).toBe(false);
    }
    for (const off of [{ pointsAtCheckoutEnabled: false }, { rewardsEnabled: false }]) expect((await testClient(database.db, off).send("GET", "/platform")).body.pointsAtCheckoutEnabled).toBe(false);
    const { components } = JSON.parse(readFileSync(join(import.meta.dirname, "../../docs/api/openapi.json"), "utf8"));
    const { body } = await testClient(database.db).send("GET", "/platform");
    expect(components.schemas.PlatformResponse.required.toSorted()).toEqual(Object.keys(body).sort());
  });

  it("echoes a caller's correlation id and replaces an invalid one", async () => {
    const client = testClient(database.db);
    const echoed = await client.send("GET", "/health/live", undefined, { "x-correlation-id": "test-correlation" });
    expect(echoed.headers.get("x-correlation-id")).toBe("test-correlation");
    const replaced = await client.send("GET", "/health/live", undefined, { "x-correlation-id": "x".repeat(129) });
    expect(replaced.headers.get("x-correlation-id")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("describes an unknown route as problem details", async () => {
    const { status, body, headers } = await testClient(database.db).send("GET", "/not-a-route");
    expect(status).toBe(404);
    expect(headers.get("content-type")).toBe("application/problem+json");
    expect(body.code).toBe("route_not_found");
    expect(body.correlationId).toBe(headers.get("x-correlation-id"));
  });

  it("reports readiness from the database", async () => {
    expect((await testClient(database.db).send("GET", "/health/ready")).body).toBe("Healthy");
    const broken = { ...database.db, query: async () => { throw new Error("down"); } };
    expect((await testClient(broken).send("GET", "/health/ready")).status).toBe(503);
  });

  it("hides the details of an unexpected failure", async () => {
    const broken = { ...database.db, one: async () => { throw new Error("secret detail"); } };
    const { status, body } = await testClient(broken).as("someone").send("GET", "/me");
    expect(status).toBe(500);
    expect(body.code).toBe("request_failed");
    expect(JSON.stringify(body)).not.toContain("secret detail");
  });

  it("limits signed-in callers by account and others by address", async () => {
    const keys: string[] = [];
    const client = testClient(database.db, { allow: async (_, key) => { keys.push(key); return false; } });
    const refused = await client.send("GET", "/platform", undefined, { "cf-connecting-ip": "203.0.113.7" });
    await client.as("customer").send("GET", "/platform", undefined, { "cf-connecting-ip": "203.0.113.7" });
    expect(refused.status).toBe(429);
    expect(keys).toEqual(["direct:203.0.113.7", "sub:customer"]);
  });
});
