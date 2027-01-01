import { beforeEach, describe, expect, it, vi } from "vitest";
import { type CustomerMessage, deliverCustomerMessages, notBefore } from "../src/booking/customer-messages.ts";
import { checkBookings } from "../src/booking/checks.ts";
import type { RetrievedState } from "../src/booking/suppliers.ts";
import { canonicalSnapshot, describeChange } from "../src/booking/versions.ts";
import type { SendResult } from "../src/lib/queue.ts";
import { useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { duffelOffer, duffelOrder, recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});

const segment = (change: Partial<RetrievedState["flightSegments"][number]> = {}) => ({
  identity: "ZZ0605-SYD-AVV-20270211", marketingCarrier: "ZZ", flightNumber: "0605", origin: "SYD", destination: "AVV",
  scheduledDeparture: "2027-02-11T08:10:00+11:00", scheduledArrival: "2027-02-11T09:40:00+11:00", ...change,
});
const flight = (change: Partial<RetrievedState> = {}): RetrievedState => ({
  product: "Flight", status: "Confirmed", customerConfirmation: "RZPNX8", hotel: null, flightSegments: [segment()], total: 119.36, currency: "AUD",
  supplierObservedAt: null, ...change,
});
const hotel = { propertyName: "Novotel", checkIn: "2027-02-11", checkOut: "2027-02-13", room: "Queen", inclusions: ["Wifi", "Breakfast"], cancellationPolicy: "None" };
const stay = (change: Partial<typeof hotel> = {}) => flight({ product: "Hotel", flightSegments: [], hotel: { ...hotel, ...change } });
const change = (before: RetrievedState, after: RetrievedState) => describeChange(canonicalSnapshot(before), canonicalSnapshot(after));

describe("booking versions", () => {
  it("do not change when a supplier only reorders or reformats", () => {
    const home = segment({ identity: "ZZ0606-AVV-SYD-20270213", flightNumber: "0606" });
    expect(canonicalSnapshot(flight({ flightSegments: [home, segment()] }))).toBe(canonicalSnapshot(flight({ flightSegments: [
      segment({ marketingCarrier: "zz ", scheduledDeparture: "2027-02-10T21:10:00Z" }), home] })));
    expect(canonicalSnapshot(stay())).toBe(canonicalSnapshot(stay({ inclusions: ["Breakfast ", "", "Wifi"] })));
  });

  it("record exactly what changed", () => {
    const later = flight({ flightSegments: [segment({ scheduledDeparture: "2027-02-11T09:10:00+11:00" })] });
    expect(change(flight(), later)).toEqual({
      diff: [{ path: "flightSegments[0].scheduledDeparture", changeType: "replaced", oldValue: "2027-02-10T21:10:00.000Z", newValue: "2027-02-10T22:10:00.000Z" }],
      flags: ["schedule"], severity: "Material", tellCustomer: true,
    });
    expect(describeChange(null, canonicalSnapshot(flight()))).toEqual({ diff: [], flags: ["initial"], severity: "Informational", tellCustomer: false });
  });

  it.each([
    ["a 29-minute move", flight(), flight({ flightSegments: [segment({ scheduledDeparture: "2027-02-11T08:39:00+11:00" })] }), "Minor"],
    ["a 30-minute move", flight(), flight({ flightSegments: [segment({ scheduledDeparture: "2027-02-11T07:40:00+11:00" })] }), "Material"],
    ["a later arrival", flight(), flight({ flightSegments: [segment({ scheduledArrival: "2027-02-11T10:10:00+11:00" })] }), "Material"],
    ["another airport", flight(), flight({ flightSegments: [segment({ destination: "MEL" })] }), "Material"],
    ["a removed flight", flight({ flightSegments: [segment(), segment({ identity: "x" })] }), flight(), "Material"],
    ["an added flight", flight(), flight({ flightSegments: [segment(), segment({ identity: "x" })] }), "Material"],
    ["a cancellation", flight(), flight({ status: "Cancelled" }), "TravelBlocking"],
    ["another hotel", stay(), stay({ propertyName: "Elsewhere" }), "TravelBlocking"],
    ["another room", stay(), stay({ room: "Twin" }), "Material"],
    ["another confirmation number", flight(), flight({ customerConfirmation: "ABC123" }), "Informational"],
  ])("rate %s", (_, before, after, severity) => {
    expect(change(before, after)).toMatchObject({ severity, tellCustomer: severity !== "Informational" });
  });
});

describe("the hour a change is sent", () => {
  it.each([
    ["Minor", "2026-12-28T11:30:00Z", "2026-12-28T20:00:00.000Z"], ["Minor", "2026-12-28T19:59:00Z", "2026-12-28T20:00:00.000Z"],
    ["Minor", "2026-12-28T10:59:00Z", "2026-12-28T10:59:00.000Z"], ["TravelBlocking", "2026-12-28T11:30:00Z", "2026-12-28T11:30:00.000Z"],
    // The clocks go forward in Sydney during this night.
    ["Minor", "2026-10-03T13:00:00Z", "2026-10-03T20:00:00.000Z"],
  ] as const)("%s at %s", (severity, at, expected) => {
    expect(notBefore(severity, "Australia/Sydney", new Date(at)).toISOString()).toBe(expected);
  });
});

describe("checking bookings", () => {
  const database = useDatabase();
  beforeEach(() => database.db.run(
    "truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.operational_cases, booking.booking_versions, booking.notification_outbox cascade"));

  const order = (options: { departing?: string; synced?: string; cancelled?: boolean } = {}) => ({ data: {
    ...duffelOrder, synced_at: options.synced ?? null, cancelled_at: options.cancelled ? "2026-12-28T09:00:00Z" : null,
    slices: [{ segments: [{ ...duffelOffer.slices[0]!.segments[0]!, ...(options.departing ? { departing_at: options.departing } : {}) }] }],
  } });
  /** A confirmed booking whose first check is due. */
  const book = async (isHotel = false) => {
    const app = startJourney(database.db, { duffel: !isHotel });
    const checkout = await app.acceptOffer(isHotel);
    await app.ok("POST", `${await app.openPayment(checkout, { gender: "F" })}/complete${isHotel ? "" : "?confirmed=true"}`);
    const { db } = database;
    const check = () => checkBookings(app.services);
    const work = async () => (await db.query<any>("select * from booking.reconciliation_work"))[0]!;
    return {
      app, checkout, check, work,
      reply: (body: unknown) => app.supplier.reply("GET /air/orders/ord_example", body),
      component: async () => (await db.query<any>("select * from booking.component_bookings"))[0]!,
      versions: () => db.query<any>("select * from booking.booking_versions order by version_number"),
      attempts: () => db.query<any>("select outcome, error_code from booking.reconciliation_attempts order by attempt_number"),
      cases: () => db.query<any>("select category, reason from booking.operational_cases"),
      messages: () => db.query<any>("select * from booking.notification_outbox where template = 'booking-change-v1' order by created_at"),
      hoursUntilNext: async () => ((await work()).due_at.getTime() - app.services.now().getTime()) / 3_600_000,
      dueNow: () => db.run("update booking.reconciliation_work set due_at = $1, status = 'Pending'", [app.services.now()]),
    };
  };

  it("keeps one version while nothing changes, and checks again tomorrow", async () => {
    const booking = await book();
    await booking.check();
    await booking.dueNow();
    await booking.check();
    expect(await booking.versions()).toMatchObject([{ version_number: 1, flags_json: '["initial"]', severity: "Informational" }]);
    expect(await booking.component()).toMatchObject({ status: "Confirmed", current_version_number: 1, last_reconciled_at: booking.app.services.now() });
    expect(await booking.attempts()).toEqual([{ outcome: "Succeeded", error_code: null }, { outcome: "Succeeded", error_code: null }]);
    expect(await booking.messages()).toEqual([]);
    expect(await booking.hoursUntilNext()).toBe(24);
  });

  it("checks hotels daily", async () => {
    const booking = await book(true);
    await booking.check();
    expect(await booking.versions()).toMatchObject([{ next_departure_at: null }]);
    expect(await booking.hoursUntilNext()).toBe(24);
  });

  it.each([
    ["2026-12-29T20:00:00", 1, 1], ["2026-12-29T19:00:00", 0, 1], ["2026-12-29T20:00:00", 0, 1], ["2027-01-01T19:00:00", 0, 24], ["2026-12-30T08:00:00", 0, 13],
  ])("watches a flight at %s more closely as it nears", async (departing, later, hours) => {
    const booking = await book();
    booking.app.advance(later * 60);
    booking.reply(order({ departing }));
    await booking.check();
    expect(await booking.hoursUntilNext()).toBeCloseTo(hours, 2);
  });

  /** The airline has been paid but has not confirmed. */
  const bookPending = async (departing?: string) => {
    const booking = await book();
    const pending = order(departing ? { departing } : {});
    booking.reply({ data: { ...pending.data, payment_status: { awaiting_payment: true } } });
    await database.db.run("update booking.component_bookings set status = 'BookingPending'");
    await database.db.run("update booking.checkout_sessions set status = 'BookingPending'");
    return booking;
  };

  it.each([[0, 5], [59, 5], [60, 30], [23 * 60, 30], [24 * 60, 360]])(
    "asks again about a flight still pending after %i minutes in %i minutes", async (waited, minutes) => {
      const booking = await bookPending();
      booking.app.advance(waited);
      await booking.check();
      expect((await booking.component()).status).toBe("BookingPending");
      expect(await booking.hoursUntilNext()).toBeCloseTo(minutes / 60, 3);
    });

  it("goes back to the usual checks once a pending flight is confirmed", async () => {
    const booking = await bookPending();
    await booking.check();
    booking.reply(order());
    booking.app.advance(5);
    await booking.check();
    expect((await booking.component()).status).toBe("Confirmed");
    expect(await booking.hoursUntilNext()).toBe(24);
  });

  it("gives up a stay still pending a week after check-out, and tells staff once", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    const { data } = JSON.parse(recording("hotel-booking"));
    const pending = { data: { ...data, status: "PENDING" } };
    app.supplier.reply("POST /v3.0/rates/book", pending);
    app.supplier.reply(`GET /v3.0/bookings/${data.bookingId}`, pending);
    await app.ok("POST", `${page}/complete`);
    const until = async (moment: string) => {
      app.advance((Date.parse(moment) - app.services.now().getTime()) / 60_000);
      await checkBookings(app.services);
      return [(await database.db.one("select status from booking.reconciliation_work")), await database.db.query("select category, reason, resolved_at is null as open from booking.operational_cases")];
    };
    const told = (open: boolean) => [{ category: "Reconciliation", reason: "booking_never_confirmed", open }];
    expect(await until("2027-02-19T23:59:00Z")).toEqual([{ status: "Pending" }, []]);
    expect(await until("2027-02-20T06:00:00Z")).toEqual([{ status: "Completed" }, told(true)]);
    await database.db.run("update booking.operational_cases set resolved_at = now()");
    // A customer who looks again, or a webhook, has it checked once more.
    await app.send("POST", `/checkouts/${checkout.id}/recover`, {});
    expect(await until("2027-02-20T07:00:00Z")).toEqual([{ status: "Completed" }, told(false)]);
  });

  it("stops asking about a pending flight that has left", async () => {
    const booking = await bookPending("2026-12-28T10:00:00");
    await booking.check();
    expect(await booking.work()).toMatchObject({ status: "Completed", due_at: null });
    expect(await booking.cases()).toEqual([{ category: "Reconciliation", reason: "booking_never_confirmed" }]);
  });

  it("stops once the flight has left, but not before the flight home", async () => {
    const booking = await book();
    const home = { ...duffelOffer.slices[0]!.segments[0]!, departing_at: "2027-01-10T08:00:00" };
    const both = order({ departing: "2026-12-28T10:00:00" });
    both.data.slices.push({ segments: [home] });
    booking.reply(both);
    await booking.check();
    expect(await booking.hoursUntilNext()).toBe(24);
    booking.reply(order({ departing: "2026-12-28T10:00:00" }));
    await booking.dueNow();
    await booking.check();
    expect(await booking.work()).toMatchObject({ status: "Completed", due_at: null });
  });

  it("saves a change, tells the customer and shows it in the history", async () => {
    const booking = await book();
    await booking.check();
    booking.reply(order({ departing: "2027-02-11T09:10:00" }));
    await booking.dueNow();
    await booking.check();
    expect(await booking.messages()).toMatchObject([{ severity: "Material", status: "Pending", template: "booking-change-v1", locale: "en-AU" }]);
    const history = await booking.app.ok("GET", `/checkouts/${booking.checkout.id}/history`);
    expect(history.components[0].versions).toMatchObject([{ number: 1 }, { number: 2, severity: "Material", flags: ["schedule"] }]);
    // The customer sees the new time, and still the price and details that were accepted.
    const shown = await booking.app.get(booking.checkout);
    expect(shown.components[0].itinerary.lines[0]).toEqual({ kind: "time", label: "Flight", values: ["SYD – AVV", "11 Feb 2027 09:10 to 09:40", "ZZ0605"], isLong: false });
    expect(shown.components[0].itinerary.title).toBe("Duffel Airways, SYD – AVV");
    expect(shown.components[0].itinerary.flight).toMatchObject({ ways: [[{ departure: "2027-02-11T09:10:00+11:00" }]], fare: { name: "Basic" } });
    expect(shown.currentRevision.components[0].lines[0].values[1]).toBe("11 Feb 2027 08:10 to 09:40");
    // Going back to the first schedule is a third version, not the first one again.
    booking.reply(order());
    await booking.dueNow();
    await booking.check();
    expect((await booking.app.get(booking.checkout)).components[0].itinerary).toBeNull();
    expect((await booking.versions()).map((version) => version.version_number)).toEqual([1, 2, 3]);
  });

  it("shows a hotel that moved, but not a supplier's other name for the same room", async () => {
    const booking = await book(true);
    await booking.check();
    expect((await booking.app.get(booking.checkout)).components[0].itinerary).toBeNull();
    const { data } = JSON.parse(recording("hotel-booking"));
    booking.app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", { data: { ...data, hotelName: "Elsewhere", hotel: { name: "Elsewhere" }, checkout: "2027-02-14" } });
    await booking.dueNow();
    await booking.check();
    const shown = await booking.app.get(booking.checkout);
    const [accepted] = shown.currentRevision.components;
    const { title, lines } = shown.components[0].itinerary;
    expect(title).toBe("Elsewhere");
    expect(lines).toEqual(accepted.lines.map((line: any) => line.label === "Check-out" ? { ...line, values: ["14 Feb 2027"] } : line));
  });

  it("treats a supplier's cancellation as urgent and stops checking", async () => {
    const booking = await book();
    await booking.check();
    booking.reply(order({ cancelled: true }));
    await booking.dueNow();
    await booking.check();
    expect(await booking.app.get(booking.checkout)).toMatchObject({ status: "RequiresSupport", components: [{ status: "Cancelled" }] });
    expect(await booking.messages()).toMatchObject([{ severity: "TravelBlocking" }]);
    expect(await booking.cases()).toEqual([{ category: "TravelBlockingChange", reason: "customer_action_required" }]);
    expect(await booking.work()).toMatchObject({ status: "Completed", due_at: null });
  });

  it.each([[null, null], ["2026-12-28T09:00:00Z", "2026-12-28T08:30:00Z"], ["2026-12-28T09:00:00Z", null]])(
    "does not revive a cancelled booking (cancelled as of %s, answer from %s)", async (cancelledAt, laterAt) => {
      const booking = await book();
      booking.reply(order({ cancelled: true, ...(cancelledAt ? { synced: cancelledAt } : {}) }));
      await booking.check();
      booking.reply(order(laterAt ? { synced: laterAt } : {}));
      await booking.dueNow();
      await booking.check();
      expect((await booking.component()).status).toBe("Cancelled");
      expect((await booking.attempts()).at(-1)).toEqual({ outcome: "IgnoredStale", error_code: "supplier_state_stale" });
      expect(await booking.versions()).toHaveLength(1);
    });

  it("tries again when the supplier cannot answer, then asks staff once", async () => {
    const booking = await book();
    await booking.check();
    await booking.dueNow();
    booking.app.supplier.fail("GET /air/orders/ord_example");
    await booking.check();
    expect(await booking.work()).toMatchObject({ status: "Pending", consecutive_failures: 1, last_error_code: "supplier_retrieval_failed" });
    expect(await booking.hoursUntilNext()).toBeCloseTo(2 / 60, 5);
    for (let attempt = 0; attempt < 10; attempt++) {
      booking.app.advance(60);
      await booking.check();
    }
    expect((await booking.attempts()).slice(1)).toHaveLength(8);
    expect(await booking.work()).toMatchObject({ status: "Completed" });
    await booking.dueNow();
    for (let attempt = 0; attempt < 10; attempt++) {
      booking.app.advance(60);
      await booking.check();
    }
    expect(await booking.cases()).toEqual([{ category: "Reconciliation", reason: "supplier_retrieval_retry_exhausted" }]);
    expect((await booking.component()).status).toBe("Confirmed");
  });

  it("stops at once when the supplier answers about another booking", async () => {
    const booking = await book();
    booking.reply({ data: { ...duffelOrder, id: "ord_other" } });
    await booking.check();
    expect(await booking.cases()).toEqual([{ category: "Reconciliation", reason: "booking_reference_mismatch" }]);
    expect(await booking.versions()).toEqual([]);
  });

  it("picks up a check whose worker stopped, and never runs one twice at once", async () => {
    const booking = await book();
    await database.db.run("update booking.reconciliation_work set status = 'Processing', lease_expires_at = $1", [booking.app.services.now()]);
    const before = booking.app.supplier.count("GET /air/orders/ord_example");
    await Promise.all([booking.check(), booking.check(), booking.check()]);
    expect(booking.app.supplier.count("GET /air/orders/ord_example")).toBe(before + 1);
    expect(await booking.versions()).toHaveLength(1);
  });

  it("recognises the hotel recording", async () => {
    const booking = await book(true);
    await booking.check();
    const moved = JSON.parse(recording("hotel-booking"));
    moved.data.hotel.name = moved.data.hotelName = "Another Hotel";
    booking.app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", moved);
    await booking.dueNow();
    await booking.check();
    expect(await booking.messages()).toMatchObject([{ severity: "TravelBlocking" }]);
  });

  describe("telling the customer", () => {
    let sent: CustomerMessage[];
    const changed = async () => {
      const booking = await book();
      await booking.check();
      booking.reply(order({ departing: "2027-02-11T09:10:00" }));
      await booking.dueNow();
      await booking.check();
      await database.db.run("delete from booking.notification_outbox where template <> 'booking-change-v1'");
      sent = [];
      const deliver = (result: SendResult | Error) => deliverCustomerMessages({ ...booking.app.services, sendCustomerMessage: async (message) => {
        sent.push(message);
        if (result instanceof Error) throw result;
        return result;
      } });
      return { ...booking, deliver };
    };

    it("sends each change once", async () => {
      const booking = await changed();
      await deliverCustomerMessages({ ...booking.app.services, sendCustomerMessage: null });
      expect(await booking.messages()).toMatchObject([{ status: "Pending", attempts: 0 }]);
      for (const _ of [1, 2]) await booking.deliver({ sent: true, reference: "m-1" });
      expect(sent).toMatchObject([{ checkoutId: booking.checkout.id, payload: { product: "Flight", versionNumber: 2, flags: ["schedule"] } }]);
      expect(await booking.messages()).toMatchObject([{ status: "Sent", delivery_reference: "m-1" }]);
    });

    it("tries eight times, then asks staff", async () => {
      const booking = await changed();
      for (let attempt = 0; attempt < 10; attempt++) {
        await booking.deliver(new Error("offline"));
        booking.app.advance(60);
      }
      expect(sent).toHaveLength(8);
      expect(new Set(sent.map((message) => message.dedupeKey)).size).toBe(1);
      expect(await booking.messages()).toMatchObject([{ status: "Failed", attempts: 8 }]);
      expect(await booking.cases()).toEqual([{ category: "Notification", reason: "notification_retry_exhausted" }]);
      expect(await booking.versions()).toHaveLength(2);
    });

    it("asks staff at once when trying again cannot help", async () => {
      const booking = await changed();
      await booking.deliver({ sent: false, retryable: false, errorCode: "address_rejected" });
      expect(await booking.messages()).toMatchObject([{ status: "Failed", attempts: 1 }]);
      expect(await booking.cases()).toEqual([{ category: "Notification", reason: "address_rejected" }]);
    });
  });
});
