import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBookings } from "../src/booking/checks.ts";
import { useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

const prebook = "POST /v3.0/rates/prebook";
const packages = "GET /v3.0/addons/esimply/packages/AU";
const stayPrice = 734.81;
/** How many of the currency of the booking a dollar costs. */
const rate = 1.5;
const lpa = "LPA:1$lpa.example.com$TEST-416670944217";
const rideUrl = "https://r.uber.com/rTest59shpHn";
const sold = (kind: "esimply" | "uber", change: object = {}) => kind === "uber"
  ? { addon: "uber", value: 20, currency: "USD", expiryDate: "2027-11-19", addonVoucherCode: rideUrl, status: "SUCCESS", ...change }
  : { addon: "esimply", originalValue: 4, originalCurrency: "USD", addonVoucherCode: lpa, status: "SUCCESS", addonDetails: { esimply: { orderId: 1, purchases: [{ iccid: "894000000000036358", qrCode: lpa }] } }, ...change };

describe("an eSIM and rides sold with a stay", () => {
  const database = useDatabase();
  let [app, checkout] = [] as unknown as [ReturnType<typeof startJourney>, JourneyCheckout];
  const turn = (feature: string, isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', $2, $3, case when $3 then 'x' end, case when $3 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), feature, isOn]);
  /** Answers like the sandbox did: the price has the add-ons in it, in the currency of the booking, and an eSIM costs what its package costs. */
  const sells = ({ price = stayPrice, dollars = rate, esim = 4, change = (data: any) => data }: { price?: number; dollars?: number; esim?: number; change?: (data: any) => any } = {}) =>
    app.supplier.answer(prebook, async () => {
      const asked: any[] = app.supplier.last(prebook).body.addons ?? [];
      const data = JSON.parse(recording("hotel-prebook").replaceAll("734.81", price.toFixed(2))).data;
      const addonsRequest = asked.map((one) => (one.addon === "esimply" ? { ...one, value: esim, addonDetails: { ...one.addonDetails, cart_key: "CART" } } : one));
      const addonsTotalAmount = Math.round(addonsRequest.reduce((sum, { value }) => sum + value, 0) * dollars * 100) / 100;
      return Response.json({ data: change(asked.length === 0 ? data : { ...data, price: Math.round((price + addonsTotalAmount) * 100) / 100, addonsRequest, addonsTotalAmount }) });
    });
  const books = (addons: object[] | undefined, change: object = {}) => {
    const { data } = JSON.parse(recording("hotel-booking"));
    const reply = { data: { ...data, ...(addons ? { addons } : {}), ...change } };
    app.supplier.reply("POST /v3.0/rates/book", reply);
    app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", reply);
  };
  const check = async () => {
    await database.db.run("update booking.reconciliation_work set due_at = '2026-12-01', status = 'Pending'");
    await checkBookings(app.services);
  };
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases, booking.hotel_details cascade");
    await turn("HotelEsims", true);
    await turn("HotelRides", true);
    app = startJourney(database.db);
    app.supplier.reply(packages, { code: "SUCCESS", data: [
      { package_id: 1, name: "1 GB", data_size_mb: 1024, validity_days: 7, calculated_price: 4, currency: "USD", external_package_id: "private" },
      { package_id: 2, name: "2 GB", data_size_mb: 2048, validity_days: 14, calculated_price: 7, currency: "EUR" }, { package_id: 3, name: "Free", calculated_price: 0, currency: "USD" }] });
    sells();
    checkout = await app.acceptOffer(true);
    for (const log of logs) log.mockClear();
  });
  const path = () => `/checkouts/${checkout.id}/add-ons`;
  const offered = () => app.ok("GET", path());
  const now = () => app.get(checkout);
  const choose = async (esimPackageId: number | null, rideValue: number | null, revisionNumber?: number) => {
    app.advance(0.1);
    return app.send("PUT", path(), { revisionNumber: revisionNumber ?? (await now()).currentRevision.number, esimPackageId, rideValue });
  };
  const lines = (body: any, label: string) => body.currentRevision.components[0].lines.find((line: any) => line.label === label)?.values;
  const pay = async () => { await app.accept(await now()); return app.openPayment(checkout); };
  const buy = async (esimPackageId: number | null, rideValue: number | null) => {
    expect((await choose(esimPackageId, rideValue)).status).toBe(200);
    const page = await pay();
    app.supplier.paidAmount = Math.round((await now()).currentRevision.total * 100);
    await app.ok("POST", `${page}/complete`);
    await check();
  };
  const delivered = () => app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/add-ons`);
  const sales = async (): Promise<any[]> => (await now()).components[0].extras.toSorted((a: any, b: any) => a.category.localeCompare(b.category));
  const quote = () => app.ok("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation-quote`);
  const cases = async () => (await database.db.query<{ reason: string }>("select reason from booking.operational_cases where category = 'Extras' order by reason")).map(({ reason }) => reason);

  it("are offered for the country and days of the stay", async () => {
    const open = await offered();
    expect(open).toEqual({
      revisionNumber: 1, currency: "USD", country: "AU", activateFrom: "2027-02-10", activateUntil: "2027-02-14", rides: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
      esims: [{ id: 1, name: "1 GB", dataMb: 1024, validityDays: 7, price: 4 }], chosen: { esimPackageId: null, rideValue: null },
    });
    await choose(1, 20);
    const chosen = await offered();
    expect(chosen.chosen).toEqual({ esimPackageId: 1, rideValue: 20 });
    app.supplier.reply(packages, { code: "SUCCESS", data: [{ package_id: 1, name: "1 GB", calculated_price: 4, currency: "USD" }] });
    const silent = await offered();
    await turn("HotelEsims", false);
    await turn("HotelRides", false);
    const closed = await offered();
    expect(closed).toMatchObject({ country: null, esims: [], rides: [] });
    expectSchema(described("GET", "/checkouts/{checkoutId}/add-ons").responses["200"]!.content!["application/json"]!.schema, [open, chosen, silent, closed], "add-ons");
    expect((await choose(1, null)).body.code).toBe("add_on_unavailable");
  });

  it("are not offered in a country that has none", async () => {
    app.supplier.reply(packages, { code: "SUCCESS", data: [] });
    expect(await offered()).toMatchObject({ country: null, activateFrom: null, esims: [] });
    expect((await choose(1, null)).body.code).toBe("add_on_unavailable");
    expect(app.supplier.count(prebook)).toBe(0);
  });

  it("are accepted in both currencies and as non-refundable before they are paid for, in one payment", async () => {
    const { status, body } = await choose(1, 20);
    expect(status).toBe(200);
    expect(app.supplier.last(prebook).body.addons).toEqual([
      { addon: "esimply", value: 4, currency: "USD", addonDetails: { package_id: 1, destination_code: "AU", start_date: "2027-02-10", end_date: "2027-02-14" } }, { addon: "uber", value: 20, currency: "USD" }]);
    expect(body).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2, total: 770.81 } });
    expect(lines(body, "eSIM")).toEqual(["Australia · 1 GB · Days: 7", "USD 4.00 (AUD 6.00)", expect.stringContaining("Can be activated from"), "Non-refundable, also if you cancel the stay."]);
    expect(body.currentRevision.components[0].addOns).toEqual([{ kind: "esim", price: 4, currency: "USD", amount: 6 }, { kind: "ride", price: 20, currency: "USD", amount: 30 }]);
    expect(lines(body, "Uber voucher")).toEqual(["USD 20.00 (AUD 30.00)", "Non-refundable, also if you cancel the stay."]);
    // What was accepted before does not hold for this.
    await expect(app.openPayment(checkout)).rejects.toThrow();
    const page = await pay();
    expect((await now()).payments).toMatchObject([{ amount: 770.81, currency: "AUD" }]);
    expect((await app.page(page)).body).toContain("770.81");
    expect(app.supplier.last(prebook).body.addons).toHaveLength(2);
    // Too late now.
    expect(await offered()).toMatchObject({ esims: [], rides: [], chosen: { esimPackageId: 1, rideValue: 20 } });
    expect((await choose(null, null)).body.code).toBe("add_ons_not_possible");
  });

  it("can be changed and taken off again, but not from an old window", async () => {
    await choose(1, 20);
    expect((await choose(1, null)).body.currentRevision).toMatchObject({ number: 3, total: 740.81 });
    expect((await choose(null, 10, 2)).body.code).toBe("checkout_revision_changed");
    expect((await choose(null, null)).body.currentRevision).toMatchObject({ number: 4, total: stayPrice });
    await pay();
    expect(app.supplier.last(prebook).body).not.toHaveProperty("addons");
  });

  it.each([[null, 15], [null, 110], [99, null]])("are only what is offered (%j, %j)", async (esim, ride) => {
    expect((await choose(esim, ride)).body.code).toBe("add_on_unavailable");
    expect(app.supplier.count(prebook)).toBe(0);
    expect((await now()).currentRevision.number).toBe(1);
  });

  it("leave the checkout alone when the supplier would not sell them, or answers with something else", async () => {
    app.supplier.reply(prebook, { error: { code: 4000, description: "failed to validate addons", message: "bad request" } }, 400);
    expect((await choose(1, null)).body.code).toBe("add_on_unavailable");
    const other = (change: object) => (data: any) => ({ ...data, addonsRequest: [{ ...data.addonsRequest[0], ...change }] });
    for (const change of [other({ addon: "uber" }), other({ currency: "EUR" }), other({ addonDetails: { package_id: 2 } }), (data: any) => ({ ...data, addonsTotalAmount: 0 }), (data: any) => ({ ...data, addonsRequest: [] })]) {
      sells({ change });
      expect(await choose(1, null)).toMatchObject({ status: 502, body: { code: "supplier_unavailable" } });
    }
    expect((await now()).currentRevision).toMatchObject({ number: 1, total: stayPrice });
  });

  it("ask again when dollars or the eSIM cost something else by now, and when the stay does", async () => {
    await choose(1, null);
    for (const [now_, total] of [[{ dollars: 2 }, 742.81], [{ dollars: 2, esim: 5 }, 744.81], [{ dollars: 2, esim: 5, price: 700 }, 710]] as const) {
      sells(now_);
      await expect(pay()).rejects.toThrow("price_acceptance_required");
      expect((await now()).currentRevision.total).toBe(total);
    }
    await pay();
    expect((await now()).payments).toMatchObject([{ amount: 710 }]);
  });

  it("are taken out, and nothing put in their place, when they are no longer sold at payment", async () => {
    for (const end of [() => app.supplier.answer(prebook, async () => (app.supplier.last(prebook).body.addons ? Response.json({ error: { code: 4000, description: "failed to validate addons" } }, { status: 400 }) : new Response(recording("hotel-prebook")))), () => turn("HotelEsims", false)]) {
      sells();
      expect((await choose(1, null)).body.currentRevision.total).toBe(740.81);
      await end();
      await expect(pay()).rejects.toThrow("price_acceptance_required");
      const left = await now();
      expect(left.currentRevision.total).toBe(stayPrice);
      expect(lines(left, "eSIM")).toBeUndefined();
    }
    expect(app.supplier.calls.some(({ url }) => url.includes("esim-go"))).toBe(false);
  });

  it("are delivered to the buyer alone, and never written down in the open", async () => {
    books([sold("esimply"), sold("uber")]);
    await buy(1, 20);
    expect(await sales()).toMatchObject([{ category: "esim", name: "AU 1 GB", amount: 6, currency: "AUD", status: "Confirmed", refund: null }, { category: "ride", name: "USD 20", amount: 30, status: "Confirmed" }]);
    const shown = await delivered();
    expect(shown.addOns).toMatchObject([
      { kind: "esim", installation: { iccid: "894000000000036358", smdpAddress: "lpa.example.com", activationCode: "TEST-416670944217", qr: lpa }, url: null }, { kind: "ride", installation: null, url: rideUrl }]);
    expect((await app.everyone.as("someone-else").send("GET", `/checkouts/${checkout.id}/components/${checkout.componentId}/add-ons`)).status).toBe(404);
    const kept = await database.db.query<{ row: string }>(`select to_jsonb(k)::text as row from booking.add_on_codes k union all select to_jsonb(i)::text from booking.idempotency_records i
      union all select to_jsonb(v)::text from booking.booking_versions v union all select to_jsonb(s)::text from booking.extra_sales s`);
    expect(kept.length).toBeGreaterThan(4);
    const everything = JSON.stringify([kept, logs.map((log) => log.mock.calls), await now()]);
    for (const secret of ["TEST-416670944217", "rTest59shpHn", "894000000000036358"]) expect(everything).not.toContain(secret);
    expect(await cases()).toEqual([]);
    expect(await database.db.query(`select kind, to_char(ends_on, 'YYYY-MM-DD') as "endsOn" from booking.add_on_codes order by kind`)).toEqual([{ kind: "esim", endsOn: "2027-02-21" }, { kind: "ride", endsOn: "2027-11-19" }]);

    // One that failed has nothing to use it with.
    books([sold("esimply", { addonDetails: {} }), sold("uber")]);
    await check();
    const unnumbered = await delivered();
    expect(unnumbered.addOns[0].installation).toMatchObject({ iccid: null, qr: lpa });
    books([sold("esimply", { status: "FAILED", addonVoucherCode: "" }), sold("uber")]);
    await check();
    expectSchema(described("GET", "/checkouts/{checkoutId}/components/{componentId}/add-ons").responses["200"]!.content!["application/json"]!.schema, [shown, unnumbered, await delivered()], "delivered add-ons");
  });

  it("are owed back when they fail while the stay stands", async () => {
    books([sold("esimply", { status: "FAILED", addonVoucherCode: "" }), sold("uber")]);
    await buy(1, 20);
    expect((await now()).components[0].status).toBe("Confirmed");
    expect((await sales()).map(({ category, status: own, refund }: any) => [category, own, refund?.amount ?? null])).toEqual([["esim", "Failed", 6], ["ride", "Confirmed", null]]);
    expect(await cases()).toEqual(["extra_not_delivered"]);
    expect((await delivered()).addOns[0]).toMatchObject({ kind: "esim", status: "Failed", installation: null });
  });

  it.each([
    ["does not say", undefined], ["is not done", [sold("esimply", { status: "PENDING", addonVoucherCode: "" })]], ["gives no usable code", [sold("esimply", { addonVoucherCode: "https://example.com/x", addonDetails: {} })]],
  ])("stay open, and staff are told after a day, when the supplier %s", async (_, addons) => {
    books(addons);
    await buy(1, null);
    expect((await delivered()).addOns).toMatchObject([{ status: "Waiting", installation: null }]);
    expect(await cases()).toEqual([]);
    app.advance(25 * 60);
    await check();
    expect(await cases()).toEqual(["extra_not_confirmed"]);
  });

  it.each(["http://r.uber.com/x", "https://uber.com.example.com/x", "https://example.com/uber.com", "https://a@r.uber.com/x", "javascript:alert(1)"])("never send a customer to %s", async (addonVoucherCode) => {
    books([sold("uber", { addonVoucherCode })]);
    await buy(null, 20);
    expect((await delivered()).addOns).toMatchObject([{ status: "Waiting", url: null }]);
  });

  it.each([["has them in its price", 740.81], ["has the stay alone", stayPrice]])("do not come back with a cancelled stay when the supplier %s", async (_, price) => {
    books([sold("esimply")], { price, cancellationPolicies: { refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: "2026-12-01 00:00:00", amount: 100 }] } });
    await buy(1, null);
    expect(await quote()).toMatchObject({ canCancel: true, refundAmount: 634.81, cancellationFee: 106 });
    app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { status: "CANCELLED", bookingId: "hotel-booking-1" } });
    const cancelled = await app.ok("POST", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`, { acceptedRefundAmount: 634.81 });
    expect(cancelled.components[0]).toMatchObject({ status: "Cancelled", refund: { amount: 634.81 } });
    // It was paid for and still works.
    expect((await delivered()).addOns).toMatchObject([{ status: "Confirmed", installation: { qr: lpa } }]);
  });

  it("do not go with a coupon or points", async () => {
    await choose(1, null);
    expect((await app.send("PUT", `/checkouts/${checkout.id}/coupon`, { code: "SUMMER" })).body.code).toBe("coupon_with_add_ons");
    expect((await app.send("PUT", `/checkouts/${checkout.id}/points`, { points: 100 })).body.code).toBe("points_with_add_ons");
  });
});
