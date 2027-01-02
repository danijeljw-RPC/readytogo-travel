import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { readFlightAmounts, readHotelAmounts } from "../src/margin/amounts.ts";
import { readCommissionReports } from "../src/margin/commission-reports.ts";
import { addEntry, type EntryInput } from "../src/margin/ledger.ts";
import { currentMargins, type MarginInput, setMargin } from "../src/margin/margins.ts";
import { bookingsIn, entriesIn, moneyMonths, openBookings } from "../src/margin/report.ts";
import { countUse, usageMonths } from "../src/margin/usage.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording, SupplierStub } from "./supplier-stub.ts";

const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")];
for (const log of logs) log.mockImplementation(() => {});
const stay = { destination: "Melbourne", destinationId: "place-1", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 1, childAges: [], rooms: 1, requestedCurrency: "AUD", pointOfSale: "AU" };
const json = (name: string) => JSON.parse(recording(name));

describe("what Nuitée says about the money of a booking", () => {
  it("reads a stay, and keeps what is silent apart from nothing", () => {
    expect(readHotelAmounts({ currency: "AUD", price: 100 })).toEqual({
      currency: "AUD", total: 100, base: null, taxes: null, fees: null, commission: null, isWorkedOut: false, ticketingFee: null, merchantFee: null, ancillaryFee: null, processingFee: null, voucher: null, goodwill: null, refunded: null,
      refundType: null, cancellationFee: null,
    });
    // Only the client's part is ours when others share in it.
    expect(readHotelAmounts({ currency: "EUR", price: 83.38, commission: 8.34, clientCommission: 4.17, processingFee: 1.2, voucherTotalAmount: 5, amountRefunded: 0, goodwillPayment: { amount: 20, currency: "EUR" } }))
      .toMatchObject({ commission: 4.17, processingFee: 1.2, voucher: 5, refunded: 0, goodwill: 20 });
    expect(readHotelAmounts({ currency: "AUD", price: 100, commission: 0 })!.commission).toBe(0);
    expect(readHotelAmounts({ currency: "AUD", price: 100, goodwillPayment: { amount: 20, currency: "EUR" } })!.goodwill).toBeNull();
    for (const bad of [{}, { currency: "AUD" }, { price: 1 }, { currency: "dollars", price: 1 }]) expect(readHotelAmounts(bad)).toBeNull();
  });

  it("works out our part of a flight only where it can", () => {
    const flight = (pricing: object, fare: object | null, more: object = {}) => readFlightAmounts({ pricing: { totalAmount: 110, currency: "AUD", ...pricing }, journey: { pricing: { display: fare } }, ...more })!;
    const fare = { total: 110, base: 80, taxes: 15, fees: 5, currency: "AUD" };
    expect(flight({}, fare)).toMatchObject({ commission: 10, isWorkedOut: true, base: 80, taxes: 15, fees: 5, ticketingFee: null });
    expect(flight({ ticketingFee: 2, merchantOfRecordFee: 1, feesIncludedInTotal: true }, fare)).toMatchObject({ ticketingFee: 2, merchantFee: 1 });
    // A booking that is looked up may have the fare in another place, as Nuitée's description shows.
    const found = (journey: object) => readFlightAmounts({ pricing: { totalAmount: 110, currency: "AUD" }, journey })!;
    for (const journey of [{ price: fare }, { price: fare, pricing: {} }, { price: { ...fare, base: 1 }, pricing: { display: fare } }]) expect(found(journey)).toMatchObject({ commission: 10, isWorkedOut: true, base: 80, taxes: 15, fees: 5 });
    for (const price of [{ ...fare, total: 100 }, { ...fare, currency: "EUR" }]) expect(found({ price })).toMatchObject({ commission: null, isWorkedOut: false, base: null });
    // Seats and bags are in the total but not in the fare.
    for (const unclear of [flight({ totalAmount: 130 }, fare), flight({}, { ...fare, currency: "EUR" }), flight({}, null), flight({}, { ...fare, taxes: undefined }), flight({}, { ...fare, base: 200 })])
      expect(unclear).toMatchObject({ commission: null, isWorkedOut: false });
    expect(flight({}, { ...fare, total: 110, base: 90 })).toMatchObject({ commission: 0, isWorkedOut: true });
    expect(flight({}, fare, { cancellation: { refund_amount: 60, cancellation_fee: 50, currency: "AUD", refund_type: "partial" } })).toMatchObject({ refunded: 60, cancellationFee: 50, refundType: "partial" });
    expect(flight({}, fare, { cancellation: { refund_amount: 60, cancellation_fee: 50, currency: "EUR" } })).toMatchObject({ refunded: null, cancellationFee: null });
  });
});

describe("with a database", () => {
  const database = useDatabase();
  const now = new Date("2026-12-28T02:00:00Z");
  const sandbox = { environment: "Sandbox" } as const;
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.supplier_margins, booking.supplier_ledger, booking.supplier_usage, booking.commission_reports, booking.commission_report_reads cascade");
    for (const feature of ["Margin", "MarginReports", "PrivateRates"]) await turn(feature, false);
    for (const log of logs) log.mockClear();
  });
  const turn = (feature: string, isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', $2, $3, case when $3 then 'x' end, case when $3 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), feature, isOn]);
  const set = (change: Partial<MarginInput> = {}, requestId: string = randomUUID()) => setMargin({ db: database.db, now: () => now },
    { ...sandbox, kind: "Hotels", range: { lowest: 5, highest: 15, percentage: 10 }, evidence: "Board, 1 December", reason: "Launch", seen: 0, ...change }, requestId, "manager");

  describe("the margin", () => {
    it("stays within what was approved", async () => {
      const range = (lowest: number, highest: number, percentage: number) => set({ range: { lowest, highest, percentage } });
      for (const bad of [range(-1, 10, 5), range(0, 51, 5), range(0, 10, NaN), range(0, 10, 5.123)]) expect(await bad).toBe("percentage_invalid");
      for (const bad of [range(5, 15, 4.99), range(5, 15, 15.01), range(15, 5, 10)]) expect(await bad).toBe("margin_out_of_range");
      expect([await set({ evidence: " " }), await set({ reason: "" })]).toEqual(["evidence_invalid", "reason_invalid"]);
      const id = randomUUID();
      expect([await range(0, 0, 0), await set({}, id)]).toEqual([null, "margin_changed"]);
      const seen = (await currentMargins(database.db))[0]!.id;
      expect([await set({ seen }, id), await set({ seen }, id)]).toEqual([null, null]);
      expect(await currentMargins(database.db)).toMatchObject([{ kind: "Hotels", lowest: 5, highest: 15, percentage: 10 }]);
      await expect(database.db.run("update booking.supplier_margins set percentage = 12")).rejects.toThrow("append-only");
    });

    it("is sent with searches once it is switched on, and never added here", async () => {
      const supplier = new SupplierStub();
      supplier.reply("POST /v3.0/hotels/rates", json("hotel-rates"));
      supplier.reply("POST /v3.0/flights/rates", json("flight-rates"));
      const client = testClient(database.db, { now: () => now, suppliers: supplier.suppliers() });
      const search = async () => {
        const hotels = await client.send("POST", "/search/hotels", stay);
        const flights = await client.send("POST", "/search/flights", { legs: [{ origin: "SYD", destination: "AVV", departureDate: "2027-02-11" }], adults: 1, children: 0, infants: 0, cabinClass: "Economy", requestedCurrency: "AUD", pointOfSale: "AU" });
        expect([hotels.status, flights.status], JSON.stringify([hotels.body, flights.body])).toEqual([200, 200]);
        return { hotel: supplier.last("POST /v3.0/hotels/rates").body.margin, flight: supplier.last("POST /v3.0/flights/rates").body.margin, totals: [hotels.body, flights.body].map((body: any) => body.offers.map((offer: any) => offer.price.minimumTotal)) };
      };
      const plain = await search();
      expect([plain.hotel, plain.flight]).toEqual([undefined, undefined]);
      await set();
      for (const [kind, percentage] of [["Fares", 3], ["Bags", 0]] as const) await set({ kind, range: { lowest: 0, highest: 5, percentage } });
      expect((await search()).hotel).toBeUndefined();
      await turn("Margin", true);
      expect(await search()).toEqual({ hotel: 10, flight: { rateSearch: 3, bags: 0 }, totals: plain.totals });
      const seen = (await currentMargins(database.db)).find(({ kind }) => kind === "Hotels")!.id;
      await set({ range: null, seen });
      expect((await search()).hotel).toBeUndefined();
      // Live has a margin of its own.
      await set({ environment: "Production" });
      expect((await search()).hotel).toBeUndefined();
    });

    it("keeps a price below the hotel's suggestion from the public", async () => {
      await turn("PrivateRates", true);
      await turn("Margin", true);
      await set({ range: { lowest: 0, highest: 15, percentage: 1 } });
      const supplier = new SupplierStub();
      const rates = json("hotel-rates");
      const price = (total: number) => { for (const { roomTypes } of rates.data) for (const room of roomTypes) { room.offerRetailRate = { amount: total, currency: "AUD" }; room.suggestedSellingPrice = { amount: 734.81, currency: "AUD" }; for (const rate of room.rates) { rate.retailRate.total = [{ amount: total, currency: "AUD" }]; rate.retailRate.suggestedSellingPrice = [{ amount: 734.81, currency: "AUD" }]; } } };
      const client = testClient(database.db, { now: () => now, suppliers: supplier.suppliers() });
      const found = async (total: number) => {
        price(total);
        supplier.reply("POST /v3.0/hotels/rates", rates);
        return ((await client.send("POST", "/search/hotels", stay)).body as any).offers.length;
      };
      expect(await found(700)).toBe(0);
      expect(await found(734.81)).toBeGreaterThan(0);
    });
  });

  describe("after booking", () => {
    let app: ReturnType<typeof startJourney>;
    let checkout: JourneyCheckout;
    beforeEach(async () => {
      app = startJourney(database.db);
      checkout = await app.acceptOffer(true);
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    });
    const answer = async (change: object) => {
      app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", { data: { ...json("hotel-booking").data, ...change } });
      await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
      await checkBookings(app.services);
    };
    const month = async () => (await database.db.one<{ month: string }>("select to_char(min(observed_at) at time zone 'Australia/Sydney', 'YYYY-MM') as month from booking.supplier_amounts"))!.month;
    const booking = async (at = app.services.now()) => (await bookingsIn(database.db, "Sandbox", at, await month()))[0]!;
    const after = (days: number) => new Date(Date.parse("2027-02-13T00:00:00Z") + days * 86_400_000);
    const entry = (change: Partial<EntryInput> = {}, at = after(8)) => addEntry({ db: database.db, now: () => at },
      { ...sandbox, kind: "Commission", booking: "hotel-booking-1", currency: "AUD", amount: 60, bookedOn: "2027-02-19", statement: "W7", isContested: false, note: "", ...change }, randomUUID(), "manager");

    it("keeps a line each time that the supplier says something else, and shows customers none of it", async () => {
      await answer({ commission: 60, clientCommission: 60 });
      await answer({ commission: 60, clientCommission: 60 });
      await answer({ commission: 61.5, clientCommission: 61.5 });
      expect(await database.db.query(`select commission::float8, ends_on::text, provider, environment from booking.supplier_amounts order by id`)).toEqual([60, 61.5].map((commission) => ({ commission, ends_on: "2027-02-13", provider: "LiteAPI", environment: "Sandbox" })));
      expect(JSON.stringify([await app.get(checkout), await app.ok("GET", `/checkouts?tripId=${(await database.db.one<{ id: string }>("select trip_id as id from booking.checkout_sessions"))!.id}`), logs.map((log) => log.mock.calls)])).not.toMatch(/commission|margin|61\.5/i);
    });

    it("follows a commission from the trip to its payment", async () => {
      await answer({ commission: 60 });
      const stateOn = async (days: number) => (await booking(after(days))).state;
      expect([await stateOn(-1), await stateOn(2), await stateOn(14), await stateOn(16)]).toEqual(["NotDue", "Due", "Due", "Overdue"]);
      expect(await openBookings(database.db, "Sandbox", after(16), 0, 5)).toMatchObject([{ reference: "hotel-booking-1", state: "Overdue" }]);
      await entry({ amount: 55 });
      expect(await booking(after(9))).toMatchObject({ state: "Differs", settled: 55 });
      await entry({ amount: 5, statement: "W8" });
      expect(await booking(after(9))).toMatchObject({ state: "Settled", settled: 60 });
      expect(await openBookings(database.db, "Sandbox", after(30), 0, 5)).toEqual([]);
      await entry({ kind: "ServicingFee", amount: -25, currency: "EUR", isContested: true, note: "The airline changed it" });
      await entry({ kind: "Voucher", booking: "", amount: -10 });
      expect(await moneyMonths(database.db, "Sandbox", after(9))).toEqual([
        { month: "2027-02", currency: "AUD", bookings: 0, sold: 0, commission: 0, unknown: 0, vouchers: 0, paid: 60, charged: -10, contested: 0, net: 50 },
        { month: "2027-02", currency: "EUR", bookings: 0, sold: 0, commission: 0, unknown: 0, vouchers: 0, paid: 0, charged: -25, contested: -25, net: -25 },
        { month: await month(), currency: "AUD", bookings: 1, sold: 734.81, commission: 60, unknown: 0, vouchers: 0, paid: 0, charged: 0, contested: 0, net: 0 },
      ]);
      expect(await moneyMonths(database.db, "Production", after(9))).toEqual([]);
    });

    it.each([
      ["no commission at all", { commission: 0 }, null, "None"],
      ["one that is not stated", {}, null, "Unknown"],
      ["another currency", { commission: 60 }, { currency: "EUR", amount: 36 }, "OtherCurrency"],
      ["a partial refund", { commission: 60, amountRefunded: 100, refundType: "partial" }, null, "Unclear"],
      ["a partial refund, paid in full", { commission: 60, amountRefunded: 100 }, {}, "Settled"],
      ["a full refund", { status: "CANCELLED", commission: 60, amountRefunded: 734.81 }, null, "Reversed"],
      ["a full refund after it was paid", { status: "CANCELLED", commission: 60, amountRefunded: 734.81 }, {}, "ToReturn"],
      ["a cancellation with charges", { status: "CANCELLED", commission: 60, amountRefunded: 300 }, null, "Unclear"],
    ])("knows %s", async (_, change, paid, state) => {
      await answer({});
      await answer(change);
      if (paid) expect(await entry(paid)).toBeNull();
      expect((await booking(after(20))).state).toBe(state);
    });

    it("lets staff close what nobody can explain, until the supplier says something else", async () => {
      await answer({ commission: 60, amountRefunded: 100 });
      expect(await entry({ kind: "Checked", note: "" })).toBe("note_missing");
      expect(await entry({ kind: "Checked", note: "Nuitée keeps it" }, after(9))).toBeNull();
      expect((await booking(after(20))).state).toBe("Checked");
      app.advance(70 * 24 * 60);
      await answer({ commission: 50, amountRefunded: 200 });
      expect((await booking(after(20))).state).toBe("Unclear");
    });

    it("is settled once a payment entered in the wrong currency is taken back", async () => {
      await answer({ commission: 60 });
      await entry({ currency: "EUR", amount: 60 });
      await entry({ currency: "USD", amount: 1 });
      await entry({ currency: "EUR", amount: -60, note: "Wrong currency" }, after(9));
      expect((await booking(after(20))).state).toBe("OtherCurrency");
      await entry({ currency: "USD", amount: -1, note: "Wrong currency" }, after(9));
      expect(await entry({}, after(9))).toBeNull();
      expect((await booking(after(20))).state).toBe("Settled");
      expect(await openBookings(database.db, "Sandbox", after(20), 0, 5)).toEqual([]);
    });

    it("keeps the booking ID of the statement when the supplier has replaced the booking since", async () => {
      await answer({ commission: 60 });
      await entry();
      await database.db.run("update booking.component_bookings set provider_booking_reference = 'hotel-booking-2'");
      await entry({ kind: "ServicingFee", amount: -5 });
      await entry({ kind: "SearchFee", booking: "", amount: -1 });
      expect((await entriesIn(database.db, "Sandbox", "2027-02")).map(({ kind, reference }) => [kind, reference])).toEqual([["Commission", "hotel-booking-1"], ["ServicingFee", "hotel-booking-1"], ["SearchFee", null]]);
    });

    it("asks staff again once a booking that they checked is cancelled, even if the supplier still names the same amounts", async () => {
      await answer({ commission: 60 });
      expect(await entry({ kind: "Checked", note: "Agreed" }, after(9))).toBeNull();
      expect((await booking(after(20))).state).toBe("Checked");
      app.advance(70 * 24 * 60);
      await answer({ commission: 60, status: "CANCELLED" });
      expect((await booking(after(20))).state).toBe("Unclear");
      expect(await entry({ kind: "Checked", note: "Nothing comes back" }, after(30))).toBeNull();
      expect((await booking(after(31))).state).toBe("Checked");
    });

    it("lets staff accept a payment in another currency, until there is another", async () => {
      await answer({ commission: 60 });
      await entry({ currency: "EUR", amount: 36 });
      expect(await entry({ kind: "Checked", note: "Converted by Nuitée" }, after(9))).toBeNull();
      expect((await booking(after(20))).state).toBe("Checked");
      expect(await openBookings(database.db, "Sandbox", after(20), 0, 5)).toEqual([]);
      await entry({ currency: "EUR", amount: 3, statement: "W8" }, after(10));
      expect((await booking(after(20))).state).toBe("OtherCurrency");
    });

    it("counts a booking in the month in which it was made, however late it is first checked", async () => {
      app.advance(40 * 24 * 60);
      await answer({ commission: 60 });
      expect(await month()).toBe("2027-02");
      expect(await bookingsIn(database.db, "Sandbox", app.services.now(), "2026-12")).toMatchObject([{ bookedOn: "2026-12-28" }]);
      expect(await moneyMonths(database.db, "Sandbox", app.services.now())).toMatchObject([{ month: "2026-12", bookings: 1 }]);
      const use = (at: string) => countUse(database.db, new Date(at), { ...sandbox, provider: "LiteAPI", kind: "HotelSearch", isRefused: false });
      await use("2026-12-28T08:00:00Z");
      await use("2027-02-06T08:00:00Z");
      expect((await usageMonths(database.db, "Sandbox", "LiteAPI", 5)).filter(({ kind }) => kind === "HotelSearch").map(({ month, bookings }) => [month, bookings])).toEqual([["2027-02", 0], ["2026-12", 1]]);
    });

    it("takes only entries that make sense", async () => {
      await answer({ commission: 60 });
      const bad: [Partial<EntryInput>, string][] = [
        [{ currency: "aud" }, "currency_invalid"], [{ amount: 0 }, "amount_invalid"], [{ amount: 1.234 }, "amount_invalid"], [{ amount: NaN }, "amount_invalid"], [{ bookedOn: "2027-02-30" }, "day_invalid"], [{ bookedOn: "2028-01-01" }, "day_invalid"],
        [{ statement: " " }, "statement_invalid"], [{ isContested: true, note: "x" }, "contested_invalid"], [{ amount: -5, isContested: true }, "contested_invalid"], [{ booking: "" }, "booking_missing"], [{ booking: "another" }, "booking_unknown"], [{ environment: "Production" }, "booking_unknown"],
      ];
      for (const [change, problem] of bad) expect(await entry(change), JSON.stringify(change)).toBe(problem);
      expect(await database.db.query("select 1 from booking.supplier_ledger")).toEqual([]);
    });

    it("is for supplier managers, who can download it", async () => {
      await answer({ commission: 60, price: 734.81 });
      const at = after(16);
      const site = (roles: string[]) => {
        const admin = createAdminApp({ ...testServices(database.db), now: () => at, authenticate: async () => ({ subject: "manager", email: "manager@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
        return async (method: "GET" | "POST", path: string, form?: Record<string, string>) => {
          const reply = await admin.request(`https://admin.example.test${path}`, { method, ...(form ? { body: new URLSearchParams(form), headers: { origin: "https://admin.example.test", "sec-fetch-site": "same-origin" } } : {}) });
          return { status: reply.status, html: await reply.text() };
        };
      };
      expect((await site(["support-agent"])("GET", "/staff/money")).status).toBe(403);
      const send = site(["supplier-manager"]);
      expect((await send("GET", "/staff/money")).html).toMatch(/To check \(open\)[\s\S]*AUD 60\.00/);
      expect((await send("GET", "/staff/money/open")).html).toMatch(/hotel-booking-1[\s\S]*Overdue/);
      const form = { form: randomUUID(), kind: "Commission", booking: "hotel-booking-1", currency: "aud", amount: "60", bookedOn: "2027-02-19", statement: "=W7", note: "" };
      expect((await send("POST", "/staff/money/entries/new", { ...form, amount: "sixty" }))).toMatchObject({ status: 400, html: expect.stringContaining("Enter an amount") });
      for (let repeat = 0; repeat < 2; repeat++) expect((await send("POST", "/staff/money/entries/new", form)).status).toBe(303);
      expect(await database.db.query("select amount::float8 as amount, created_by from booking.supplier_ledger")).toEqual([{ amount: 60, created_by: "manager" }]);
      expect((await send("GET", "/staff/money/open")).html).toContain("Nothing to check.");
      const made = await month();
      expect((await send("GET", `/staff/money/${made}`)).html).toMatch(/Commission in AUD[\s\S]*hotel-booking-1[\s\S]*Paid/);
      expect((await send("GET", `/staff/money/${made}/download`)).html).toMatch(/Hotel,[\d-]+,hotel-booking-1,2027-02-13,AUD,734\.81,,,,60,,.*,60,Paid,,/);
      expect((await send("GET", "/staff/money/2027-02/download")).html).toContain("60,,'=W7,");
      await database.db.run(`insert into booking.supplier_ledger (request_id, environment, provider, kind, currency, amount, booked_on, statement, is_contested, created_by, created_at)
        select gen_random_uuid(), 'Sandbox', 'LiteAPI', 'SearchFee', 'AUD', -1, '2027-02-20', 'S' || n, false, 'manager', now() from generate_series(1, 60) n`);
      const pages = [(await send("GET", "/staff/money/2027-02")).html, (await send("GET", "/staff/money/2027-02?entries=2")).html];
      const listed = pages.flatMap((html) => [...html.matchAll(/>S(\d+)</g)].map(([, number]) => Number(number)));
      expect(listed).toEqual(Array.from({ length: 60 }, (_, index) => index + 1));
      expect(pages[0]).toContain("page=1&amp;entries=2");
      expect((await send("GET", "/staff/money/download")).html).toContain("AUD,1,734.81,60,0,0,0,0,0,0");
      for (const path of ["/staff/money/2027-13", "/staff/money/margins/Sandbox/Nothing"]) expect((await send("GET", path)).status).toBe(404);

      const margin = { form: randomUUID(), seen: "0", to: "set", lowest: "5", highest: "15", percentage: "20", evidence: "Board", reason: "Launch" };
      expect(await send("POST", "/staff/money/margins/sandbox/Hotels", margin)).toMatchObject({ status: 400, html: expect.stringContaining("within the approved range") });
      expect((await send("POST", "/staff/money/margins/sandbox/Hotels", { ...margin, percentage: "12,5" })).status).toBe(303);
      expect((await send("POST", "/staff/money/margins/sandbox/Hotels", { ...margin, form: randomUUID() , percentage: "6" })).status).toBe(409);
      expect((await send("GET", "/staff/money/margins")).html).toMatch(/12\.50%[\s\S]*5\.00% to 15\.00%/);
    });
  });

  describe("Nuitée's own report", () => {
    const route = "POST /commissions/report";
    const start = () => {
      const supplier = new SupplierStub();
      supplier.reply(route, { success: true, data: [{ date: "2026-12-24", amount: 41.5, percentage: 11.43 }, { date: "2026-12-25", amount: 9 }, { date: "2020-01-01", amount: 5 }] });
      let at = now;
      return { supplier, run: (hours = 0) => { at = new Date(at.getTime() + hours * 3_600_000); return readCommissionReports({ db: database.db, now: () => at, suppliers: supplier.suppliers() }); } };
    };
    const kept = () => database.db.query("select day::text, amount::float8 as amount from booking.commission_reports order by day");

    it("is only asked for once it is switched on, and then daily", async () => {
      const { supplier, run } = start();
      await run();
      expect(supplier.count(route)).toBe(0);
      await turn("MarginReports", true);
      await run();
      await run();
      expect(supplier.calls.filter((call) => call.route === route).map(({ body }) => body)).toEqual([{ from: "2026-11-13", to: "2026-12-27", sandbox: "true" }]);
      expect(await kept()).toEqual([{ day: "2026-12-24", amount: 41.5 }, { day: "2026-12-25", amount: 9 }]);
      supplier.reply(route, { success: true, data: [{ date: "2026-12-25", amount: 7 }] });
      await run(25);
      expect(await kept()).toEqual([{ day: "2026-12-25", amount: 7 }]);
    });

    it.each([
      ["no list", { success: true }], ["something else than a list", { success: true, data: { date: "2026-12-25", amount: 1 } }], ["a day without an amount", { data: [{ date: "2026-12-25", amount: 1 }, { date: "2026-12-26" }] }],
      ["an amount without a day", { data: [{ amount: 1 }] }], ["a day that does not exist", { data: [{ date: "2026-11-31", amount: 1 }] }],
    ])("keeps what it had when the answer has %s, and asks again", async (_, answer) => {
      const { supplier, run } = start();
      await turn("MarginReports", true);
      await run();
      const before = await kept();
      supplier.reply(route, answer);
      await run(25);
      expect(await kept()).toEqual(before);
      expect(await database.db.one("select failed_at is not null as failed from booking.commission_report_reads")).toEqual({ failed: true });
      supplier.reply(route, { success: true, data: [] });
      await run(1);
      expect(await kept()).toEqual([]);
      expect(await database.db.one("select failed_at is not null as failed from booking.commission_report_reads")).toEqual({ failed: false });
    });

    it("keeps what it had when Nuitée does not answer", async () => {
      const { supplier, run } = start();
      await turn("MarginReports", true);
      await run();
      supplier.fail(route);
      await run(25);
      await run();
      expect([supplier.count(route), (await kept()).length]).toEqual([2, 2]);
      await run(2);
      expect(supplier.count(route)).toBe(3);
    });
  });

  it("counts the look for a place that a search for hotels makes", async () => {
    const supplier = new SupplierStub();
    const client = testClient(database.db, { now: () => now, suppliers: supplier.suppliers() });
    const { destinationId: _, ...unplaced } = stay;
    const counts = async () => Object.fromEntries((await usageMonths(database.db, "Sandbox", "LiteAPI", 5)).map(({ kind, count }) => [kind, count]));
    supplier.reply("GET /v3.0/data/places", { data: [] });
    expect((await client.send("POST", "/search/hotels", unplaced)).status).toBe(200);
    expect(await counts()).toEqual({ PlaceSearch: 1 });
    supplier.reply("GET /v3.0/data/places", { data: [{ placeId: "place-1", displayName: "Melbourne", formattedAddress: "Victoria, Australia" }] });
    supplier.reply("POST /v3.0/hotels/rates", json("hotel-rates"));
    await client.send("POST", "/search/hotels", unplaced);
    await client.send("POST", "/search/hotels", stay);
    expect(await counts()).toEqual({ PlaceSearch: 2, HotelSearch: 2 });
  });

  it("counts searches, and those that were refused as too many", async () => {
    const supplier = new SupplierStub();
    const client = testClient(database.db, { now: () => now, suppliers: supplier.suppliers() });
    supplier.reply("GET /v3.0/data/places", { data: [] });
    await client.send("GET", "/search/destinations?query=Melbourne");
    supplier.reply("GET /v3.0/data/places", { error: { code: 429 } }, 429);
    await client.send("GET", "/search/destinations?query=Melbourne");
    expect(await usageMonths(database.db, "Sandbox", "LiteAPI", 5)).toEqual([{ month: "2026-12", kind: "PlaceSearch", count: 2, refused: 1, bookings: 0 }]);
  });
});
