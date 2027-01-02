import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { mayUseVouchers, openQuestions } from "../src/search/launch.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { canBeSwitched, features, sellingNow, setSwitch } from "../src/search/selling.ts";
import { testServices, useDatabase } from "./harness.ts";
import { paymentRequest, startJourney } from "./journey.ts";
import { duffelOffer, recording } from "./supplier-stub.ts";

const bookHotel = "POST /v3.0/rates/book";

describe("what we sell from suppliers", () => {
  const database = useDatabase();
  const start = (options?: Parameters<typeof startJourney>[1]) => startJourney(database.db, options);
  const staff = async (path: string, form?: Record<string, string>, { roles = ["supplier-manager"], suppliers }: { roles?: string[]; suppliers?: ReturnType<typeof start>["services"]["suppliers"] } = {}) => {
    const services = { ...testServices(database.db), ...(suppliers ? { suppliers } : {}), now: () => new Date("2027-01-02T00:00:00Z"), authenticate: async () => ({ subject: "max", email: "max@example.com", roles, needsTwoStep: false }) };
    const answer = await createAdminApp(services, {} as StaffSignIn).request(`http://admin.example/staff/suppliers${path}`,
      form ? { method: "POST", body: new URLSearchParams({ form: randomUUID(), seen: "0", reason: "A reason", ...form }), headers: { origin: "http://admin.example", "sec-fetch-site": "same-origin" } } : {});
    return { status: answer.status, text: await answer.text() };
  };
  const seenOn = async (path: string) => /name="seen" value="(\d+)"/.exec((await staff(path)).text)![1]!;
  const change = async (path: string, to: "on" | "off", more: Record<string, string> = {}) => staff(path, { to, seen: await seenOn(path), ...(to === "on" ? { evidence: "Nuitée's e-mail of 1 January", verifiedOn: "2027-01-01" } : {}), ...more });
  const hotelsPath = "/sandbox/liteapi/Hotels";
  const answer = async (question: string, isEnough = "yes", more: Record<string, string> = {}) =>
    staff(`/answers/${question}`, { seen: await seenOn(`/answers/${question}`), answer: "Yes, for customers in Australia", evidence: "Contract, clause 4", answeredOn: "2027-01-01", isEnough, ...more });
  const answerAll = async (product: "Hotels" | "Flights") => { for (const key of (await openQuestions(database.db))[product]) expect((await answer(key)).status, key).toBe(303); };
  const block = (code: string, kind = "Airline", to = "stop", provider = "LiteAPI") => staff("/sandbox/blocks", { code, kind, to, provider });

  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.supplier_blocks, booking.supplier_answers cascade");
    await database.db.run("alter table booking.supplier_switches disable trigger reject_change");
    await database.db.run("delete from booking.supplier_switches where created_by not like 'migration %'");
    await database.db.run("alter table booking.supplier_switches enable trigger reject_change");
  });

  it("starts with what the sandboxes sold before, and nothing live", async () => {
    const { suppliers } = start().services;
    expect((await sellingNow(database.db, suppliers)).capabilities.filter(({ enabled }) => enabled).map(({ environment, operation }) => `${environment} ${operation}`).sort())
      .toEqual(["Sandbox Booking", "Sandbox Booking", "Sandbox FlightSearch", "Sandbox HotelSearch", "Sandbox PriceVerification", "Sandbox PriceVerification"]);
    const live = await sellingNow(database.db, { ...suppliers, environment: "Production" });
    expect(live.capabilities.some(({ enabled, productionEnabled }) => enabled || productionEnabled)).toBe(false);
  });

  it("keeps test and live apart", async () => {
    const { suppliers } = start().services;
    await answerAll("Hotels");
    expect((await change("/production/liteapi/Hotels", "on")).status).toBe(303);
    expect((await change(hotelsPath, "off")).status).toBe(303);
    const sells = async (environment: "Sandbox" | "Production") => (await sellingNow(database.db, { ...suppliers, environment })).capabilities.filter(({ enabled }) => enabled).map(({ product }) => product);
    expect(new Set(await sells("Production"))).toEqual(new Set(["Accommodation"]));
    expect(new Set(await sells("Sandbox"))).toEqual(new Set(["Flight"]));
  });

  it("sells nothing that is unknown, not built or not proven", async () => {
    const { suppliers } = start().services;
    const row = (provider: string | null, feature: string) => database.db.run(
      `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at) values ($1, 'Production', $2, 'AU', $3, true, 'x', '2027-01-01', 'x', 'x', now())`, [randomUUID(), provider, feature]);
    for (const [provider, feature] of [["Somebody", "Hotels"], ["LiteAPI", "Trains"], ["Duffel", "Flights"]] as const) await row(provider, feature);
    expect((await sellingNow(database.db, { ...suppliers, environment: "Production" })).capabilities.some(({ enabled }) => enabled)).toBe(false);
    expect((await sellingNow(database.db, { environment: "Production", capabilities: start({ duffel: true }).services.suppliers.capabilities })).capabilities.some(({ enabled }) => enabled)).toBe(false);
    await expect(database.db.run(`insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, reason, created_by, created_at) values ($1, 'Production', 'LiteAPI', 'AU', 'Hotels', true, 'x', 'x', now())`, [randomUUID()])).rejects.toThrow("proof_check");
    for (const feature of Object.keys(features) as (keyof typeof features)[]) if (!features[feature].isBuilt) expect(canBeSwitched(feature, "LiteAPI", "Sandbox")).toBe(false);
    for (const path of ["/sandbox/liteapi/FlightPayLater", "/production/duffel/Flights", "/sandbox/duffel/Hotels", "/sandbox/other/Hotels", "/other/liteapi/Hotels", "/sandbox/liteapi/toString"]) {
      expect((await staff(path)).status, path).toBe(404);
      expect((await staff(path, { to: "on", evidence: "x", verifiedOn: "2027-01-01" })).status, path).toBe(404);
    }
  });

  it("sells live only what every answer allows, hotels apart from flights", async () => {
    const live = { environment: "Production" as const, capabilities: start().services.suppliers.capabilities };
    const sold = async () => [...new Set((await sellingNow(database.db, live)).capabilities.filter(({ enabled }) => enabled).map(({ product }) => product))];
    const early = await change("/production/liteapi/Hotels", "on");
    expect([early.status, early.text.includes("answers for this product are not complete")]).toEqual([400, true]);
    await answerAll("Hotels");
    expect((await change("/production/liteapi/Hotels", "on")).status).toBe(303);
    expect(await sold()).toEqual(["Accommodation"]);
    // Flights need more: access, the airlines, First Line and a test flight.
    expect((await openQuestions(database.db)).Flights).toEqual(["flightAccess", "carriers", "firstLine", "flightsProven"]);
    expect((await change("/production/liteapi/Flights", "on")).status).toBe(400);
    await answerAll("Flights");
    expect((await change("/production/liteapi/Flights", "on")).status).toBe(303);
    expect((await sold()).sort()).toEqual(["Accommodation", "Flight"]);
    // An answer that is not good any more stops what needs it, and only that.
    expect((await answer("firstLine", "no")).status).toBe(303);
    expect(await sold()).toEqual(["Accommodation"]);
    expect((await staff("")).text).toContain("Waiting for answers");
    expect((await answer("merchant", "no")).status).toBe(303);
    expect(await sold()).toEqual([]);
  });

  it("keeps every answer, with its evidence", async () => {
    for (const wrong of [{ answer: " " }, { evidence: "" }, { answeredOn: "2027-01-03" }, { isEnough: "" }] as Record<string, string>[]) expect((await answer("merchant", "yes", wrong)).status, JSON.stringify(wrong)).toBe(400);
    expect((await answer("merchant", "no", { answer: "Only <sometimes>" })).status).toBe(303);
    expect((await answer("merchant", "yes", { seen: "0" })).status).toBe(409);
    expect((await answer("merchant")).status).toBe(303);
    const { text } = await staff("/answers/merchant");
    for (const part of ["Only &lt;sometimes&gt;", "Yes, for customers in Australia", "Contract, clause 4", "max"]) expect(text).toContain(part);
    await expect(database.db.run("update booking.supplier_answers set is_enough = true")).rejects.toThrow("append-only");
    expect((await staff("/answers/other")).status).toBe(404);
    expect((await staff("/answers/merchant", undefined, { roles: ["support-agent"] })).status).toBe(403);
  });

  it("charges our own card for a live discount only once that is approved", async () => {
    const { suppliers } = start().services;
    const may = (environment: "Sandbox" | "Production") => mayUseVouchers(database.db, { ...suppliers, environment });
    expect([await may("Sandbox"), await may("Production")]).toEqual([true, false]);
    await answer("accountVouchers", "no");
    expect(await may("Production")).toBe(false);
    await answer("accountVouchers");
    expect(await may("Production")).toBe(true);
    // It opens nothing else.
    expect((await openQuestions(database.db)).Hotels).toHaveLength(8);
  });

  it("refuses at every step that the app could skip, and hides it from the app", async () => {
    const app = start();
    const accepted = await app.acceptOffer(true);
    const input = await app.prepare(true);
    const page = await app.openPayment(await app.acceptOffer(true));
    expect((await app.page(page)).status).toBe(200);
    expect(await app.ok("GET", "/platform")).toMatchObject({ hotelsEnabled: true, flightsEnabled: true });
    const prebooks = app.supplier.count("POST /v3.0/rates/prebook");

    expect((await change(hotelsPath, "off")).status).toBe(303);
    expect(await app.ok("GET", "/platform")).toMatchObject({ hotelsEnabled: false, flightsEnabled: true });
    const stay = { destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 1, childAges: [], rooms: 1, requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1" };
    for (const [method, path, body, code] of [
      ["POST", "/search/hotels", stay, "search_capability_unavailable"], ["GET", `/search/hotels/${input.offerId}`, undefined, "search_capability_unavailable"],
      ["POST", "/checkouts", app.createBody(input), "booking_capability_unavailable"],
      ["POST", `/checkouts/${accepted.id}/payment-session`, paymentRequest(accepted), "booking_capability_unavailable"],
    ] as const) {
      const reply = await app.send(method, path, body);
      expect([reply.status, reply.body.code ?? reply.body.errorCode], path).toEqual([503, code]);
    }
    expect(app.supplier.count("POST /v3.0/rates/prebook")).toBe(prebooks);
    expect((await app.page(page)).status).toBe(410);
    await app.search(false);

    // Once it is on again, the same checkout can be paid, as long as its price stands.
    expect((await change(hotelsPath, "on")).status).toBe(303);
    expect((await app.page(page)).status).toBe(200);
    await app.openPayment(accepted);
    app.advance(31);
    expect((await app.send("POST", "/checkouts", app.createBody(input))).body.code).toBe("checkout_offer_expired");
  });

  it("books and looks after what was paid for, whatever is stopped since", async () => {
    const app = start();
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    expect((await staff("/sandbox/stop", {})).status).toBe(303);
    expect((await app.ok("POST", `${page}/complete`)).status).toBe("confirmed");
    expect(app.supplier.count(bookHotel)).toBe(1);
    expect(await app.get(checkout)).toMatchObject({ status: "Completed" });
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}`;
    expect((await app.ok("GET", `${path}/hotel`)).name).toBe("Novotel Melbourne South Wharf");
    expect(await app.ok("GET", `${path}/cancellation-quote`)).toMatchObject({ canCancel: true });
    app.supplier.reply("PUT /v3.0/bookings/hotel-booking-1", { data: { bookingId: "hotel-booking-1", status: "CANCELLED_WITH_CHARGES", cancellation_fee: 734.81, refund_amount: 0, currency: "AUD" } });
    expect(await app.ok("POST", `${path}/cancellation`, { acceptedRefundAmount: 0 })).toMatchObject({ status: "Cancelled" });
  });

  it("confirms no booking without a charge that is not sold any more", async () => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout, { gender: "M" });
    await staff("/sandbox/stop", {});
    expect((await app.ok("POST", `${page}/complete?confirmed=true`)).status).toBe("unpaid");
    expect(app.supplier.count("POST /air/orders")).toBe(0);
    expect((await app.page(page)).status).toBe(410);
    expect((await staff("/sandbox/resume", { seen: await seenOn("") })).status).toBe(303);
    expect((await app.ok("POST", `${page}/complete?confirmed=true`)).status).toBe("confirmed");
  });

  it.each(["the customer", "the sweep"])("sends no order without a charge that was confirmed before the stop (%s)", async (who) => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout, { gender: "M" });
    await app.ok("POST", `/checkouts/${checkout.id}/payment-return`, { completionReference: page.split("/").at(-1) });
    await staff("/sandbox/stop", {});
    if (who === "the customer") await app.send("POST", `/checkouts/${checkout.id}/book`, {});
    else {
      app.advance(5);
      await sweepCheckouts(app.services);
    }
    expect(app.supplier.count("POST /air/orders")).toBe(0);
    expect(await app.get(checkout)).toMatchObject({ status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", failureCode: "booking_capability_unavailable" }] });
  });

  it("still finds an order without a charge that was sent before the stop", async () => {
    const app = start({ duffel: true });
    const checkout = await app.acceptOffer(false);
    const page = await app.openPayment(checkout, { gender: "M" });
    await app.ok("POST", `/checkouts/${checkout.id}/payment-return`, { completionReference: page.split("/").at(-1) });
    await database.db.run("update booking.supplier_prebooks set ordered_at = created_at");
    await staff("/sandbox/stop", {});
    await app.send("POST", `/checkouts/${checkout.id}/book`, {});
    expect(app.supplier.count("POST /air/orders")).toBe(0);
    expect((await app.get(checkout)).status).toBe("RequiresSupport");
  });

  it("leaves out airlines and hotels that are not sold", async () => {
    const app = start();
    const hotelId: string = JSON.parse(recording("hotel-rates")).data[0].hotelId;
    const input = await app.prepare(true);
    const flight = (await app.search(false)).offers[0];
    expect((await block(hotelId, "Hotel")).status).toBe(303);
    expect((await app.search(true)).offers).toEqual([]);
    expect((await app.send("GET", `/search/hotels/${input.offerId}`)).status).toBe(503);
    expect((await app.send("POST", "/checkouts", app.createBody(input))).body.code).toBe("booking_capability_unavailable");

    expect((await block(flight.marketingCarrier.toLowerCase())).status).toBe(303);
    expect((await app.search(false)).offers).toEqual([]);
    expect((await app.send("POST", "/checkouts", app.createBody({ ...input, offerId: flight.offerId }))).body.code).toBe("booking_capability_unavailable");

    expect((await block(hotelId, "Hotel", "sell")).status).toBe(303);
    await app.ok("POST", "/checkouts", app.createBody(input));
    const text = (await staff("")).text;
    expect(text).toContain("Sold again");
    expect(text).toContain(flight.marketingCarrier);
    for (const [code, kind, provider] of [["JETSTAR", "Airline", "LiteAPI"], ["a b", "Hotel", "LiteAPI"], ["JQ", "Ship", "LiteAPI"], ["JQ", "Airline", "Other"], ["h1", "Hotel", "Duffel"]]) {
      expect((await block(code!, kind, "stop", provider)).status, `${code} ${kind}`).toBe(400);
    }
  });

  it("counts an airline wherever it flies a part of the way, and for its own supplier only", async () => {
    const carriers = new Set<string>();
    const app = start({ duffel: true });
    for (const { segments } of duffelOffer.slices) for (const one of segments as any[]) carriers.add(one.operating_carrier.iata_code);
    const [operating] = carriers;
    expect((await app.search(false)).offers).toHaveLength(1);
    await block(operating!, "Airline", "stop", "LiteAPI");
    expect((await app.search(false)).offers).toHaveLength(1);
    await block(operating!, "Airline", "stop", "Duffel");
    expect((await app.search(false)).offers).toHaveLength(0);
  });

  it("asks for proof and a reason, and never overwrites somebody else's change", async () => {
    await change(hotelsPath, "off");
    for (const [wrong, message] of [[{ evidence: " " }, "Enter what says"], [{ verifiedOn: "2027-01-03" }, "cannot be in the future"], [{ verifiedOn: "soon" }, "cannot be in the future"], [{ reason: " " }, "Enter a reason"]] as const) {
      const reply = await change(hotelsPath, "on", wrong);
      expect([reply.status, reply.text.includes(message)], message).toEqual([400, true]);
    }
    const seen = await seenOn(hotelsPath);
    const form = { to: "on", seen, evidence: "x", verifiedOn: "2027-01-01", form: randomUUID() };
    const count = async () => (await database.db.one<{ n: number }>("select count(*)::int as n from booking.supplier_switches"))!.n;
    const before = await count();
    // Sent twice, it is saved once.
    expect([(await staff(hotelsPath, form)).status, (await staff(hotelsPath, form)).status]).toEqual([303, 303]);
    expect(await count()).toBe(before + 1);
    expect((await staff(hotelsPath, { ...form, form: randomUUID() })).status).toBe(409);
    // An emergency stop goes through whatever was seen. Selling again does not.
    expect((await staff("/sandbox/stop", { seen: "0" })).status).toBe(303);
    expect((await staff("/sandbox/resume", { seen: "0" })).status).toBe(409);
    expect((await staff("/sandbox/stop", { reason: "" })).status).toBe(400);
    await expect(database.db.run("update booking.supplier_switches set is_on = true")).rejects.toThrow("append-only");
    await expect(database.db.run("delete from booking.supplier_blocks")).resolves.toBe(0);
    const last = Number(await seenOn(hotelsPath));
    const both = await Promise.all(["a", "b"].map(async (subject) => setSwitch({ db: database.db, now: () => new Date("2027-01-02T00:00:00Z") },
      { environment: "Sandbox", market: "AU", target: { provider: "LiteAPI", feature: "Hotels" }, isOn: false, evidence: "", verifiedOn: "", seen: last }, { requestId: randomUUID(), subject, reason: "x" })));
    expect(new Set(both)).toEqual(new Set(["switch_changed", null]));
  });

  it("shows staff what is sold, who changed it and why", async () => {
    const { suppliers } = start().services;
    const first = (await staff("", undefined, { suppliers })).text;
    expect(first.indexOf("<h2>Test</h2>")).toBeLessThan(first.indexOf("<h2>Live</h2>"));
    for (const text of ["Hotels", "Flight prices for nearby dates", "Not available", "On, not connected", "Every airline and hotel is sold."]) expect(first).toContain(text);
    await staff("/sandbox/stop", { reason: "Prices are <wrong>" });
    const text = (await staff("", undefined, { suppliers })).text;
    for (const part of ["Stopped by max", "Prices are &lt;wrong&gt;", "Sell again", "Everything"]) expect(text).toContain(part);
    for (const roles of [["support-agent"], ["esim-publisher"], []]) {
      expect((await staff("", undefined, { roles })).status).toBe(403);
      expect((await staff("/sandbox/stop", {}, { roles })).status).toBe(403);
      expect((await staff(hotelsPath, { to: "off" }, { roles })).status).toBe(403);
    }
  });
});
