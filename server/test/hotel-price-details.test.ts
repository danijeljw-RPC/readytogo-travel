import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { changedFacts } from "../src/booking/itinerary.ts";
import { describe as describeFacts } from "../src/search/facts.ts";
import { findOffer } from "../src/search/offers.ts";
import { wordsIn } from "../src/lib/words.ts";
import { testClient, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording, SupplierStub } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

// Made up after what the sandbox returned for real hotels.
const melbourne = { latitude: -37.8245, longitude: 144.9529 };
const charge = (description: string, amount: number, change: object = {}) => ({ included: false, description, amount, currency: "AUD", ...change });
const step = (cancelTime: string, amount: number, change: object = {}) => ({ cancelTime, amount, currency: "AUD", type: "amount", timezone: "GMT", ...change });
const policies = (refundableTag: string, ...cancelPolicyInfos: object[]) => ({ refundableTag, cancelPolicyInfos, hotelRemarks: [] });
const room = (name: string, change: object = {}, taxesAndFees: object[] = []) => ({
  name, boardName: "Room Only", boardType: "RO", occupancyNumber: 1, adultCount: 2, childCount: 0, childrenAges: [], maxOccupancy: 4, remarks: "",
  retailRate: { total: [{ amount: 250, currency: "AUD" }], taxesAndFees }, cancellationPolicies: policies("NRFN"), ...change,
});
const ratesOf = (price: number, rates: object[], position: object = melbourne) => {
  const reply = JSON.parse(recording("hotel-rates"));
  Object.assign(reply.hotels[0], position);
  Object.assign(reply.data[0].roomTypes[0], { offerRetailRate: { amount: price, currency: "AUD" }, rates });
  return reply;
};
const search = { destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 3, childAges: [5, 11], rooms: 2, requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1" };

describe("what a hotel's price comes with", () => {
  const database = useDatabase();
  const find = async (price: number, rates: object[], now = "2026-12-28T08:00:00Z", position?: object) => {
    const supplier = new SupplierStub();
    supplier.reply("POST /v3.0/hotels/rates", ratesOf(price, rates, position));
    const reply = await testClient(database.db, { suppliers: supplier.suppliers(), now: () => new Date(now) }).send("POST", "/search/hotels", search);
    const [offer] = reply.body.offers;
    const stored = offer && await findOffer(database.db, offer.offerId);
    return { offer, facts: stored?.facts as any };
  };

  it("names each room, who it is for, and its charges, without adding a deposit to any total", async () => {
    const { offer, facts } = await find(500, [
      room("Queen Room", { childCount: 2, childrenAges: [5, 11], remarks: "<br/>Minimum check-in age 21.<BR>Check-in after 22:00 on request.<br/>Minimum check-in age 21.<br/><br/>" }, [charge("Resort fee", 20.1), charge("VAT", 30, { included: true }), charge("Security deposit", 100)]),
      room("Twin Room", { adultCount: 1, boardName: "Breakfast Included", remarks: "Minimum check-in age 21." }, [charge("Resort fee", 20.1), charge("City tax", 4), charge("", 1), charge("VAT", 20, { included: true }), charge("Security deposit", 100)]),
    ]);
    expect(offer).toMatchObject({ price: { minimumTotal: 545.2, includedFees: 45.2 }, payAtProperty: 45.2, refundable: false, cancellationSteps: [], propertyCharges: [
      { name: "Resort fee", amount: 40.2, isDeposit: false }, { name: "City tax", amount: 4, isDeposit: false }, { name: null, amount: 1, isDeposit: false }, { name: "Security deposit", amount: 200, isDeposit: true }] });
    expect(facts.terms).toBe("Room Only + Breakfast Included. Non-refundable. AUD 45.20 is payable at the property. A deposit of AUD 200.00 is payable at the property.");
    expect(facts.stay).toMatchObject({
      freeUntil: null, rooms: [{ name: "Queen Room", board: "Room Only", adults: 2, childAges: [5, 11] }, { name: "Twin Room", board: "Breakfast Included", adults: 1, childAges: [] }],
      included: [{ name: "VAT", amount: 50 }], notes: ["Minimum check-in age 21.", "Check-in after 22:00 on request."],
    });
    const { required, properties } = schemas["HotelOfferHttpResponse"]!;
    expect(Object.keys(offer).sort()).toEqual([...required!].sort());
    expectSchema(properties!["propertyCharges"]!.items!, offer.propertyCharges, "charges");
  });

  it("gives up the accepted rooms once the hotel has changed them, and keeps the guests", async () => {
    const { facts } = await find(500, [room("Queen Room", { childCount: 2, childrenAges: [5, 11] }), room("Twin Room", { adultCount: 1 })]);
    const trip = (room: string) => ({ hotel: { propertyName: facts.property, checkIn: facts.checkIn, checkOut: facts.checkOut, room, inclusions: [], cancellationPolicy: "" }, flights: [] });
    const now = (room: string) => changedFacts({ trips: [{ componentId: "c1", first: trip("Queen + Twin"), latest: trip(room) }] } as any, "c1", facts);
    expect(now("Queen + Twin")).toBeNull();
    const { lines } = describeFacts(wordsIn("en-AU"), now("Queen + Suite"));
    expect(lines.filter(({ label }) => /Room|Guests/.test(label)).map(({ label, values }) => [label, ...values])).toEqual([["Room", "Queen + Suite"], ["Guests", "Adults: 3", "Ages of children: 5, 11"]]);
  });

  it("does not sell what cannot be added up, or a room that is too small", async () => {
    expect((await find(500, [room("Queen Room"), room("Twin Room", {}, [charge("City tax", 20, { currency: "USD" })])])).offer).toBeUndefined();
    expect((await find(500, [room("Queen Room", {}, [charge("Security deposit", 100, { currency: "USD" })])])).offer).toBeUndefined();
    expect((await find(500, [room("Queen Room", { maxOccupancy: 2, childCount: 1 })])).offer).toBeUndefined();
  });

  it("gives every step of the penalty for all rooms together, on the hotel's own clock", async () => {
    const tiers = policies("RFN", step("2027-02-01 13:00:00", 0), step("2027-02-09 13:00:00", 250), step("2027-02-06 12:59:00", 100.01));
    const { offer, facts } = await find(500, [room("Queen Room", { cancellationPolicies: tiers }), room("Queen Room", { cancellationPolicies: policies("RFN", step("2027-02-09 13:00:00", 250)) })]);
    expect(offer).toMatchObject({
      refundable: true, freeCancellationUntil: "2027-02-06T12:59:00.000Z", freeCancellationUntilLocal: "2027-02-06T23:59",
      cancellationSteps: [{ from: "2027-02-06T12:59:00.000Z", fromLocal: "2027-02-06T23:59", amount: 101 }, { from: "2027-02-09T13:00:00.000Z", fromLocal: "2027-02-10T00:00", amount: 500 }],
    });
    expect(facts.terms).toBe("Room Only. Free cancellation until 6 Feb 2027 23:59 local time at the hotel. Cancelling after 6 Feb 2027 23:59 local time at the hotel costs up to AUD 101.00. "
      + "Cancelling after 10 Feb 2027 00:00 local time at the hotel costs up to AUD 500.00.");
    expect(facts.stay.freeUntil).toBe("2027-02-06T12:59:00.000Z");
    // The clocks in Melbourne go back on 4 April 2027.
    const autumn = await find(250, [room("Queen Room", { cancellationPolicies: policies("RFN", step("2027-04-03 13:30:00", 50), step("2027-04-04 13:30:00", 250)) })]);
    expect(autumn.offer.cancellationSteps.map(({ fromLocal }: any) => fromLocal)).toEqual(["2027-04-04T00:30", "2027-04-04T23:30"]);
    const nowhere = await find(250, [room("Queen Room", { cancellationPolicies: tiers })], undefined, {});
    expect(nowhere.offer.cancellationSteps[0].fromLocal).toBeNull();
    expectSchema(schemas["HotelOfferHttpResponse"]!.properties!["cancellationSteps"]!.items!, [...offer.cancellationSteps, ...nowhere.offer.cancellationSteps], "steps");
  });

  it("never calls a cancellation free once it costs something, or when that is not clear", async () => {
    const two = policies("RFN", step("2026-12-20 00:00:00", 100), step("2027-02-09 13:00:00", 250));
    const past = await find(250, [room("Queen Room", { cancellationPolicies: two })]);
    expect(past.offer).toMatchObject({ refundable: false, freeCancellationUntil: null, cancellationSteps: [{ amount: 100 }, { amount: 250 }] });
    expect(past.facts.terms).not.toMatch(/Free|Non-refundable/);
    for (const cancellationPolicies of [policies("RFN", step("2026-12-20 00:00:00", 250)), policies("NRFN", step("2027-02-09 00:00:00", 250)), policies("NRFN")]) {
      expect((await find(250, [room("Queen Room", { cancellationPolicies })])).facts.terms).toBe("Room Only. Non-refundable.");
    }
    for (const cancellationPolicies of [policies("RFN"), policies("RFN", step("soon", 250)), policies("RFN", step("2027-02-09 00:00:00", 0))]) {
      const { offer, facts } = await find(250, [room("Queen Room", { cancellationPolicies })]);
      expect(offer).toMatchObject({ refundable: true, freeCancellationUntil: null, cancellationSteps: [] });
      expect(facts.terms).toBe("Room Only. Refundable under the property's cancellation policy.");
    }
    // One room that cannot be cancelled decides for all. Amounts that cannot be read are left out.
    expect((await find(500, [room("A", { cancellationPolicies: policies("RFN", step("2027-02-09 13:00:00", 250)) }), room("B")])).offer).toMatchObject({ refundable: false, freeCancellationUntil: null, cancellationSteps: [] });
    for (const change of [{ currency: "USD" }, { type: "percent" }]) {
      expect((await find(250, [room("A", { cancellationPolicies: policies("RFN", step("2027-02-09 13:00:00", 50, change)) })])).offer).toMatchObject({ freeCancellationUntil: "2027-02-09T13:00:00.000Z", cancellationSteps: [] });
    }
  });

  describe("at checkout", () => {
    beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade"));
    const free = policies("RFN", step("2027-02-09 13:00:00", 734.81));
    const start = async (change: object, final: object = {}, taxes: object[] = [], finalTaxes = taxes) => {
      const app = startJourney(database.db);
      const prebook = JSON.parse(recording("hotel-prebook"));
      prebook.data.roomTypes[0].rates = [room("Queen Room", { ...change, ...final }, finalTaxes)];
      app.supplier.reply("POST /v3.0/hotels/rates", ratesOf(734.81, [room("Queen Room", change, taxes)]));
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      return { app, checkout: await app.acceptOffer(true) };
    };
    const linesOf = (checkout: any) => Object.fromEntries(checkout.currentRevision.components[0].lines.map(({ label, values }: any) => [label, values]));

    it("shows the house rules that only come with the final price, and keeps them with the booking", async () => {
      const { app, checkout } = await start({ cancellationPolicies: free }, { remarks: "Minimum check-in age 21.<br/>A deposit of USD 250 is taken <b>on arrival</b>." }, [charge("City tax", 12)]);
      const before = await app.get(checkout);
      expect(before.currentRevision.components[0].payAtProperty).toBe(12);
      expect(linesOf(before)).toMatchObject({ Guests: ["Adults: 2"], "At the property": ["AUD 12.00 is payable at the property", "City tax: AUD 12.00"] });
      expect(linesOf(before)).not.toHaveProperty("Notes from the hotel");
      const page = await app.openPayment(checkout);
      const notes = ["Minimum check-in age 21.", "A deposit of USD 250 is taken on arrival."];
      expect((await app.page(page)).body).toContain(`<details><summary>Notes from the hotel</summary>${notes.map((note) => `<p><bdi>${note}</bdi></p>`).join("")}</details>`);
      await app.ok("POST", `${page}/complete`);
      const booked = await app.get(checkout);
      expect(linesOf(booked)["Notes from the hotel"]).toEqual(notes);
      // An app that does not know about long lines still shows these with the other conditions.
      expect(booked.currentRevision.components[0].lines.at(-1)).toEqual({ kind: "terms", label: "Notes from the hotel", values: notes, isLong: true });
    });

    it.each([
      ["a new charge on arrival", {}, [charge("City tax", 12)]], ["a deposit", {}, [charge("Security deposit", 50)]],
      ["a dearer cancellation", { cancellationPolicies: policies("RFN", step("2027-02-05 13:00:00", 100), step("2027-02-09 13:00:00", 734.81)) }, []],
    ])("asks again when the final price comes with %s", async (_, final, taxes) => {
      const { app, checkout } = await start({ cancellationPolicies: free }, final, [], taxes);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(app.openPayment(checkout)).rejects.toThrow();
      errors.mockRestore();
      expect(await app.get(checkout)).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2 } });
    });

    it("does not ask again about a cent, which the supplier's own rounding can move", async () => {
      const { app, checkout } = await start({ cancellationPolicies: policies("RFN", step("2027-02-09 13:00:00", 100.86)) }, { cancellationPolicies: policies("RFN", step("2027-02-09 13:00:00", 100.85)) });
      expect(await app.openPayment(checkout)).toMatch(/^\//);
    });

    describe("the reminder before free cancellation ends", () => {
      const book = async (cancellationPolicies = free) => {
        const { app, checkout } = await start({ cancellationPolicies });
        const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation-reminder`;
        const unpaid = await app.send("PUT", path, { isOn: true });
        expect([unpaid.status, unpaid.body.code]).toEqual([409, "reminder_not_possible"]);
        await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
        const sent: string[] = [];
        const deliver = () => deliverCustomerMessages({ ...app.services, sendCustomerMessage: async ({ template }) => { sent.push(template); return { sent: true, reference: "x" }; } });
        const until = (time: string) => app.advance((Date.parse(time) - app.services.now().getTime()) / 60_000);
        const reminders = () => sent.filter((template) => template === "cancellation-deadline-v1").length;
        const deadline = async () => (await app.get(checkout)).components[0].deadline;
        return { app, checkout, path, deliver, until, reminders, deadline };
      };

      it("goes out once, a day before, only to those who asked", async () => {
        const booking = await book();
        expect(await booking.deadline()).toEqual({ freeUntil: "2027-02-09T13:00:00.000Z", remindAt: "2027-02-08T13:00:00.000Z", isOn: false });
        expectSchema(schemas["CancellationDeadline"]!, [await booking.deadline()], "deadline");
        for (const isOn of [true, false, true, true]) expect((await booking.app.ok("PUT", booking.path, { isOn })).components[0].deadline.isOn).toBe(isOn);
        // Midnight in Melbourne is no time for an email, so it waits for the morning.
        booking.until("2027-02-08T19:59:00Z");
        await booking.deliver();
        expect(booking.reminders()).toBe(0);
        booking.until("2027-02-08T20:00:00Z");
        for (const _ of [1, 2]) await booking.deliver();
        expect(booking.reminders()).toBe(1);
        expect((await booking.app.send("PUT", booking.path, { isOn: true })).status).toBe(409);
      });

      it("stays away when switched off, cancelled or too late", async () => {
        const off = await book();
        await off.app.ok("PUT", off.path, { isOn: true });
        await off.app.ok("PUT", off.path, { isOn: false });
        off.until("2027-02-08T22:00:00Z");
        await off.deliver();
        expect(off.reminders()).toBe(0);
        await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade");
        const late = await book();
        await late.app.ok("PUT", late.path, { isOn: true });
        late.until("2027-02-09T13:00:00Z");
        await late.deliver();
        expect(late.reminders()).toBe(0);
        await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade");
        const cancelled = await book();
        await cancelled.app.ok("PUT", cancelled.path, { isOn: true });
        await database.db.run("update booking.component_bookings set status = 'Cancelled'");
        cancelled.until("2027-02-08T22:00:00Z");
        await cancelled.deliver();
        expect(cancelled.reminders()).toBe(0);
      });

      it("is not offered without a deadline", async () => {
        expect(await (await book(policies("RFN"))).deadline()).toBeNull();
      });
    });
  });
});
