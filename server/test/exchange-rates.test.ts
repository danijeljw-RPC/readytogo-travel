import { beforeEach, describe, expect, it, vi } from "vitest";
import { enterRate, rateBetween, ratesAt, readBankRates, readRates } from "../src/fx/rates.ts";
import type { Services } from "../src/lib/api.ts";
import { digitsOf, isCurrency } from "../src/esim/uploads.ts";
import { testServices, useDatabase } from "./harness.ts";

const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
/** As the European Central Bank writes it, with invented rates. */
const answer = (asOf: string, rates: Record<string, string>) => `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><gesmes:subject>Reference rates</gesmes:subject>
	<Cube>
		<Cube time='${asOf}'>
${Object.entries(rates).map(([currency, rate]) => `			<Cube currency='${currency}' rate='${rate}'/>`).join("\n")}
		</Cube>
	</Cube>
</gesmes:Envelope>`;
const usual = { USD: "1.2500", AUD: "2.0000", JPY: "160.00" };

describe("exchange rates", () => {
  const database = useDatabase();
  let services: Services;
  let now: Date;
  let body: string;
  let status: number;
  beforeEach(async () => {
    await database.db.run("truncate fx.rates");
    now = new Date("2027-01-15T18:00:00.000Z");
    [body, status] = [answer("2027-01-15", usual), 200];
    services = { ...testServices(database.db), now: () => now, fx: { fetch: async () => new Response(body, { status }) } };
    warned.mockClear();
  });
  const later = (days: number) => { now = new Date(now.getTime() + days * 86_400_000); };
  const between = async (from: string, to: string, at = now) => (await rateBetween(database.db, from, to, at))?.rate;

  it("have the same currencies and decimals as the rest of the server", async () => {
    const all = await database.db.query<{ code: string; digits: number }>("select code, digits from fx.currencies");
    expect(all.filter(({ code, digits }) => !isCurrency(code) || digitsOf(code) !== digits)).toEqual([]);
    expect(Intl.supportedValuesOf("currency").filter((code) => !all.some((one) => one.code === code))).toEqual([]);
  });

  it("come from the bank, go both ways and make every other pair", async () => {
    expect(await readRates(services)).toBeNull();
    expect(await Promise.all([between("EUR", "AUD"), between("USD", "AUD"), between("AUD", "USD"), between("JPY", "USD"), between("AUD", "AUD"), between("KWD", "KWD"), between("USD", "KWD")]))
      .toEqual(["2", "1.6", "0.625", "0.0078125", "1", "1", undefined]);
    expect(await ratesAt(database.db, now)).toMatchObject([{ currency: "AUD", perEur: "2", asOf: "2027-01-15", source: "ECB", isStale: false }, { currency: "JPY" }, { currency: "USD" }]);
    await readRates(services);
    expect(await database.db.one("select count(*) as count from fx.rates")).toEqual({ count: 3 });
  });

  it("stay what they were for a report of an earlier day", async () => {
    await readRates(services);
    const then = now;
    later(3);
    body = answer("2027-01-18", { ...usual, AUD: "2.1000" });
    await readRates(services);
    expect([await between("EUR", "AUD"), await between("EUR", "AUD", then), await between("EUR", "AUD", new Date("2027-01-01T00:00:00Z"))]).toEqual(["2.1", "2", undefined]);
    await expect(database.db.run("update fx.rates set per_eur = 1")).rejects.toThrow("append-only");
  });

  it("are too old after the longest holiday of the bank", async () => {
    await readRates(services);
    later(5);
    expect(await rateBetween(database.db, "USD", "AUD", now)).toMatchObject({ isStale: false });
    later(1);
    expect(await rateBetween(database.db, "USD", "AUD", now)).toMatchObject({ isStale: true });
    expect(await rateBetween(database.db, "AUD", "AUD", now)).toMatchObject({ isStale: false });
  });

  it.each([
    ["nothing", ""], ["a page", "<html></html>"], ["no day", answer("2027-13-45", usual)], ["zero", answer("2027-01-15", { ...usual, JPY: "0" })], ["a negative", answer("2027-01-15", { ...usual, JPY: "-1" })], ["a word", answer("2027-01-15", { ...usual, JPY: "N/A" })],
    ["a comma", answer("2027-01-15", { ...usual, JPY: "160,00" })], ["no AUD", answer("2027-01-15", { USD: "1.25" })], ["two days", answer("2027-01-15", usual) + answer("2027-01-14", usual)],
  ])("are not taken from an answer with %s", async (_, text) => {
    expect(readBankRates(text)).toBeNull();
    body = text;
    expect(await readRates(services)).toBe("bank_failed");
    expect(await ratesAt(database.db, now)).toEqual([]);
  });

  it("survive a bank that does not answer, a day that is still to come and a rate that cannot be right", async () => {
    await readRates(services);
    status = 503;
    expect(await readRates(services)).toBe("bank_failed");
    expect(await readRates({ ...services, fx: { fetch: async () => { throw new Error("down"); } } })).toBe("bank_failed");
    expect(await readRates({ ...services, fx: { fetch: null } })).toBe("not_connected");
    status = 200;
    body = answer("2027-02-01", { ...usual, AUD: "2.1" });
    await readRates(services);
    expect(await between("EUR", "AUD")).toBe("2");
    later(3);
    body = answer("2027-01-18", { USD: "1.3000", AUD: "20.000", JPY: "161.00" });
    await readRates(services);
    expect([await between("EUR", "AUD"), await between("EUR", "USD")]).toEqual(["2", "1.3"]);
    expect(warned.mock.calls.flat().join()).toContain('"currencies":["AUD"]');
  });

  it("can be entered by staff for what the bank does not have, or has wrong", async () => {
    await readRates(services);
    const enter = (change: object) => enterRate(services, "staff-1", { base: "USD", rate: "0.307", currency: "KWD", reason: "Central Bank of Kuwait", ...change });
    expect(await enter({})).toBeNull();
    expect(await between("USD", "KWD")).toBe("0.307");
    expect(await between("KWD", "AUD")).toMatch(/^5\.2117/);
    later(0.01);
    expect(await enter({ base: "EUR", currency: "AUD", rate: "2.5" })).toBeNull();
    expect(await between("EUR", "AUD")).toBe("2.5");
    for (const change of [{ rate: "0" }, { rate: "-1" }, { rate: "1e3" }, { rate: "0.0000000001" }, { rate: "" }]) expect(await enter(change), JSON.stringify(change)).toBe("rate_invalid");
    for (const change of [{ currency: "EUR" }, { currency: "USD" }, { currency: "XXQ" }, { base: "BHD" }]) expect(await enter(change), JSON.stringify(change)).toBe("rate_currency_invalid");
    expect(await enter({ reason: " " })).toBe("reason_invalid");
    // An old rate would make a new one that looks like today's.
    later(24 * 6);
    expect(await enter({})).toBe("rates_stale");
    expect(await enter({ base: "EUR", rate: "0.33" })).toBeNull();
  });
});
