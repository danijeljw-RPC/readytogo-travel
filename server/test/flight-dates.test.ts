import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { daysAround } from "../src/search/flight-dates.ts";
import type { FlightSearch } from "../src/search/requests.ts";
import { requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";

(["info", "warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const matrix = "POST /v3.0/flights/rates/matrix";
const leg = (origin: string, destination: string, departureDate: string) => ({ origin, destination, departureDate });
const there = leg("SYD", "AVV", "2027-02-11");
const back = leg("AVV", "SYD", "2027-02-13");

describe("flight prices for nearby dates", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'FlexibleDates', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  const ask = (legs: object[] = [there], change = {}) => app.send("POST", "/search/flights/dates", { legs, adults: 2, children: 1, infants: 0, cabinClass: "Business", requestedCurrency: "AUD", pointOfSale: "AU", ...change });
  const cell = (outboundDate: string, returnDate: string | null, price: number | null, more = {}) => ({ outboundDate, ...(returnDate ? { returnDate } : {}), price, currency: "AUD", success: true, cached: true, ...more });
  const reply = (...cells: object[]) => app.supplier.reply(matrix, { data: [{ baseOutboundDate: "2027-02-11", cells, flexDays: 3 }] });
  const counted = async () => (await database.db.query<{ count: number }>("select count::float8 as count from booking.supplier_usage where kind = 'FlightSearch'")).map(({ count }) => count);
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.flight_date_prices, booking.supplier_usage cascade");
    await turn(true);
    app = startJourney(database.db);
    app.supplier.reply("GET /v3.0/data/flights/airports/iatas/SYD", { data: [{ iata: "SYD", name: "Sydney", tz: "Australia/Sydney" }] });
  });

  it("keep route, party and cabin one way, and mark the days without a price", async () => {
    reply(cell("2027-02-08", null, 120.456), cell("2027-02-09", null, 99, { success: false }), cell("2027-02-10", null, 80, { currency: "USD" }), cell("2027-02-11", null, 150), cell("2027-02-12", null, null), cell("2027-02-20", null, 1));
    const { status, body } = await ask();
    expect(status).toBe(200);
    expect(app.supplier.last(matrix).body).toEqual({
      legs: [{ origin: "SYD", destination: "AVV", date: "2027-02-11", direction: "OUTBOUND" }], adults: 2, children: 1, infants: 0, flexDays: 3,
      filters: { cabinClass: "BUSINESS", cabinClassMatch: "at_least" }, currency: "AUD", country: "AU" });
    expect(body).toEqual({ currency: "AUD", adults: 2, children: 1, infants: 0, prices: [
      ["2027-02-08", 120.46], ["2027-02-09", null], ["2027-02-10", null], ["2027-02-11", 150], ["2027-02-12", null], ["2027-02-13", null], ["2027-02-14", null],
    ].map(([departureDate, total]) => ({ departureDate, returnDate: null, total })) });
  });

  it("pair each departure with the returns that come after it", async () => {
    reply(cell("2027-02-11", "2027-02-13", 300), cell("2027-02-14", "2027-02-14", 280), cell("2027-02-14", "2027-02-13", 1));
    const { body } = await ask([there, back]);
    const at = (departure: string, home: string) => body.prices.find(({ departureDate, returnDate }: any) => departureDate === departure && returnDate === home)?.total;
    expect([at("2027-02-11", "2027-02-13"), at("2027-02-14", "2027-02-14"), at("2027-02-14", "2027-02-13"), at("2027-02-08", "2027-02-10")]).toEqual([300, 280, undefined, null]);
    // 7 by 7, less the 10 that would come home before they leave.
    expect(body.prices).toHaveLength(39);
    expect(app.supplier.last(matrix).body.legs[1]).toEqual({ origin: "AVV", destination: "SYD", date: "2027-02-13", direction: "INBOUND" });
    const one = (await ask()).body;
    expectSchema(described("POST", "/search/flights/dates").responses["200"]!.content!["application/json"]!.schema, [body, one], "date prices");
  });

  it("start with today where the trip starts, and end where the supplier ends", () => {
    const search = (...legs: object[]) => ({ legs }) as unknown as FlightSearch;
    expect(daysAround(search(leg("SYD", "AVV", "2027-01-02")), "2027-01-01").map(({ departureDate }) => departureDate)).toEqual(["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05"]);
    expect(daysAround(search(leg("SYD", "AVV", "2027-12-01")), "2027-01-01").at(-1)!.departureDate).toBe("2027-12-01");
    expect(daysAround(search(leg("SYD", "AVV", "2026-12-01")), "2027-01-01")).toEqual([]);
  });

  it("go by the day at the airport, not by ours", async () => {
    reply();
    // 08:00 UTC on 28 December. It is the 29th already in Auckland ten hours later, while UTC still has the 28th.
    app.advance(9 * 60);
    app.supplier.reply("GET /v3.0/data/flights/airports/iatas/AKL", { data: [{ iata: "AKL", name: "Auckland", tz: "Pacific/Auckland" }] });
    const { body } = await ask([leg("AKL", "AVV", "2026-12-29")]);
    expect(body.prices[0].departureDate).toBe("2026-12-29");
  });

  it("are not asked for again within minutes, and count as the searches that they are", async () => {
    reply(cell("2027-02-11", null, 150));
    const first = (await ask()).body;
    reply(cell("2027-02-11", null, 170));
    app.advance(19);
    expect((await ask()).body).toEqual(first);
    expect([app.supplier.count(matrix), await counted()]).toEqual([1, [7]]);
    // Somebody else's party or cabin is another question.
    await ask([there], { adults: 1 });
    expect(app.supplier.count(matrix)).toBe(2);
    app.advance(2);
    expect((await ask()).body.prices[3].total).toBe(170);
    app.advance(21);
    await sweepCheckouts({ ...testServices(database.db), ...app.services } as never);
    expect(await database.db.query("select 1 from booking.flight_date_prices")).toEqual([]);
  });

  it("are only a hint: the chosen day is searched and checked like any other", async () => {
    reply(cell("2027-02-11", null, 1));
    await ask();
    const { offers } = await app.search(false);
    expect(app.supplier.count("POST /v3.0/flights/rates")).toBe(1);
    expect(offers[0].price.minimumTotal).toBeGreaterThan(1);
  });

  it("are refused for journeys that cannot be compared, and say when the supplier fails", async () => {
    for (const legs of [[there, leg("AVV", "MEL", "2027-02-13")], [there, { ...back, departureDate: "2027-02-10" }], [there, back, there]]) expect((await ask(legs)).body.code).toBe("invalid_flight_legs");
    expect((await ask([there], { cabinClass: "Cargo" })).status).toBe(400);
    expect(app.supplier.count(matrix)).toBe(0);
    app.supplier.reply(matrix, { error: { code: 40301 } }, 403);
    expect((await ask()).status).toBeGreaterThanOrEqual(400);
    expect(await counted()).toEqual([1]);
    expect((await app.ok("GET", "/platform")).flightDatesEnabled).toBe(true);
    await turn(false);
    expect([(await ask()).status, (await app.ok("GET", "/platform")).flightDatesEnabled, app.supplier.count(matrix)]).toEqual([503, false, 1]);
  });

  it("are not asked for while the supplier's own flights are off, also when another one's are on", async () => {
    const { suppliers } = app.services;
    const others = suppliers.capabilities.map((capability) => (capability.operation === "FlightSearch" ? { ...capability, provider: "Duffel" } : capability));
    const client = testClient(database.db, { ...app.services, suppliers: { ...suppliers, capabilities: others } });
    const { body } = await client.send("GET", "/platform");
    expect([body.flightsEnabled, body.flightDatesEnabled]).toEqual([true, false]);
    const asked = await client.send("POST", "/search/flights/dates", { legs: [there], adults: 1, children: 0, infants: 0, cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU" });
    expect([asked.status, app.supplier.count(matrix)]).toEqual([503, 0]);
  });

  it("can never carry a way to pay", () => {
    expect(() => requireCustomerFunded("LiteAPI", "x", "POST", "flights/rates/matrix", { payment: {} })).toThrow();
    expect(() => requireCustomerFunded("LiteAPI", "x", "POST", "flights/rates/other", {})).toThrow();
  });
});
