import { beforeEach, describe, expect, it } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import type { FlightSegment } from "../src/search/flights.ts";
import { liteApiSegment } from "../src/search/liteapi-flights.ts";
import { describeOnboard, onboardOf, withOnboard } from "../src/search/onboard.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording } from "./supplier-stub.ts";

const amenity = (category: string, name: string, available: unknown, chargeable?: unknown, details?: string) => ({ category, name, available, chargeable, details });
const read = (aircraftType: string | undefined, ...amenities: object[]) => onboardOf({ segmentAmenities: [{ segmentKey: "a", aircraftType, amenities }] } as never, "a");
// The same words as in answers of the sandbox in January 2027.
const plane = ["320", amenity("wifi", "Wi-Fi", false), amenity("power", "AC Power, USB-A, USB-C", true, false), amenity("entertainment", "Streaming", true, true), amenity("food", "Light Meal", true, null),
  amenity("seat_comfort", "Below Average Legroom", true, undefined, '29" pitch')] as const;

describe("what is on board", () => {
  it("is read as the supplier says it, with what is unknown kept apart from what is missing", () => {
    const onboard = read(...plane)!;
    expect(onboard).toEqual({
      aircraft: "Airbus A320", seatPitchInches: 29,
      items: [
        { kind: "Wifi", isAvailable: false, isPaid: null, options: [] }, { kind: "Power", isAvailable: true, isPaid: false, options: ["AC", "USB-A", "USB-C"] },
        { kind: "Entertainment", isAvailable: true, isPaid: true, options: ["Streaming"] }, { kind: "Food", isAvailable: true, isPaid: null, options: ["LightMeal"] },
      ],
    });
    expect(describeOnboard(onboard)).toBe("Wi-Fi: none · Power: AC, USB-A, USB-C, free · Entertainment: streaming, for a fee · Food: light meal, cost not known · Seat pitch: 29 in");
    expect(describeOnboard(read("789", amenity("wifi", "Wi-Fi", true, false))!)).toBe("Wi-Fi: free · Power: not known · Entertainment: not known · Food: not known");
  });

  it.each([
    ["USB Charging", ["USB"]], ["Power", []], ["USB-A", ["USB-A"]], ["AC Power, USB-C", ["AC", "USB-C"]],
  ])("names sockets only when they are named (%s)", (name, options) => expect(read(undefined, amenity("power", name, true, false))!.items[0]!.options).toEqual(options));
  it.each([["Meal", ["Meal"]], ["Snack Box", ["Snack"]], ["Food", []], ["Light Meal", ["LightMeal"]]])("knows kinds of food (%s)", (name, options) =>
    expect(read(undefined, amenity("food", name, true))!.items[0]!.options).toEqual(options));
  it.each([["Seat Pitch", "31 inches", 31], ["Above Average Legroom", '33" pitch', 33], ["Seat Selection", undefined, null], ["Standard Legroom", "17 inch width", null], ["Seat pitch", "3 inches", null]])(
    "takes the pitch of a seat only from a pitch (%s, %s)", (name, details, pitch) => expect(read("320", amenity("seat_comfort", name, true, null, details))!.seatPitchInches).toBe(pitch));
  it.each([["77w", "Boeing 777-300ER"], ["Boeing 737 MAX 8", "Boeing 737 MAX 8"], ["Airbus A320neo", "Airbus A320neo"], ["32F", null], ["<b>Boeing</b>", null], [undefined, null]])(
    "names the aircraft %s", (code, name) => expect(read(code, amenity("wifi", "Wi-Fi", true))!.aircraft).toBe(name));
  it("leaves out what nobody can rely on", () => {
    expect(onboardOf({} as never, "a")).toBeNull();
    expect(onboardOf({ segmentAmenities: [{ segmentKey: "b", aircraftType: "320", amenities: [] }] } as never, "a")).toBeNull();
    expect(read(undefined)).toBeNull();
    expect(read(undefined, amenity("lounge", "Lounge", true), amenity("wifi", "Wi-Fi", null), amenity("wifi", "Wi-Fi", "yes"))).toBeNull();
    // Two that disagree about the fee.
    expect(read(undefined, amenity("wifi", "Wi-Fi", true, true), amenity("wifi", "Wi-Fi messages", true, false))!.items).toEqual([{ kind: "Wifi", isAvailable: true, isPaid: null, options: [] }]);
  });

  it("stays with the same flight, and is unknown once that changes", () => {
    const flight = (change: Partial<FlightSegment> = {}): FlightSegment => ({
      origin: "SYD", destination: "SIN", departure: "2027-02-11T09:00:00+11:00", arrival: "2027-02-11T14:00:00+08:00", marketingCarrier: "QF", operatingCarrier: "EK", flightNumber: "1", ...change });
    const known = flight({ operatedBy: "Emirates", onboard: read(...plane) });
    const next = flight({ flightNumber: "2", onboard: read("388", amenity("wifi", "Wi-Fi", true, false)) });
    const after = (...flights: FlightSegment[]) => withOnboard([flights], [[known, next]])[0]!.map(({ onboard }) => onboard?.aircraft ?? null);
    expect(after(flight(), flight({ flightNumber: "2" }))).toEqual(["Airbus A320", "Airbus A380-800"]);
    // What a booking says names only the airline that sold it.
    expect(withOnboard([[flight({ operatingCarrier: "QF" })]], [[known]])[0]![0]).toMatchObject({ operatedBy: "Emirates", onboard: { aircraft: "Airbus A320" } });
    expect(after(flight({ departure: "2027-02-11T10:00:00+11:00" }), flight({ flightNumber: "2" }))).toEqual([null, "Airbus A380-800"]);
    expect(after(flight({ operatingCarrier: "BA" }))).toEqual([null]);
  });

  it("keeps the stops of a flight when a later answer leaves them out", () => {
    const flight = (change: object = {}) => ({ originCode: "SYD", destinationCode: "SIN", departureTime: "2027-02-11T09:00:00", arrivalTime: "2027-02-11T14:00:00", carrier: { marketingCode: "QF" }, flight: { marketingNumber: "1" }, ...change });
    const zones = new Map([["SYD", "Australia/Sydney"], ["SIN", "Asia/Singapore"]]);
    const before = liteApiSegment(flight({ stops: [{ airportCode: "DRW" }] }), zones)!;
    const after = (change: object) => withOnboard([[liteApiSegment(flight(change), zones)!]], [[before]])[0]![0]!.stopsAt;
    expect([after({}), after({ departureTime: "2027-02-11T09:30:00" }), after({ stops: [] }), after({ stops: [{ airportCode: "PER" }] }), after({ flight: { marketingNumber: "2" } })])
      .toEqual([["DRW"], ["DRW"], [], ["PER"], []]);
  });
});

describe("what is on board a flight that is booked", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records, booking.operational_cases cascade");
    app = startJourney(database.db);
    const rates = JSON.parse(recording("flight-rates"));
    const [journey] = rates.data[0].journeys;
    Object.assign(journey.segments[0], { segmentKey: "a", carrier: { ...journey.segments[0].carrier, operatingCode: "QF", operatingName: "Qantas" } });
    const [aircraftType, ...amenities] = plane;
    journey.cheapestOffer.segmentAmenities = [{ segmentKey: "a", aircraftType, amenities }];
    app.supplier.reply("POST /v3.0/flights/rates", rates);
    // The final check says nothing about it.
    const { segmentAmenities: _, ...offer } = journey.cheapestOffer;
    app.supplier.reply("POST /v3.0/flights/verify", { data: [{ journey: { ...offer, segments: journey.segments } }] });
  });

  it("is shown from the search to the booking, and to staff", async () => {
    const { offers: [offer] } = await app.search(false);
    expect(offer.segments[0]).toMatchObject({ operatedBy: "Qantas", onboard: { aircraft: "Airbus A320", seatPitchInches: 29 } });
    const { onboard } = offer.segments[0];
    expectSchema(schemas["Onboard"]!, [onboard, { aircraft: null, seatPitchInches: null, items: [] }], "onboard");
    expect(Object.keys(offer.segments[0]).sort()).toEqual([...schemas["FlightSegmentHttpResponse"]!.required!].sort());
    const checkout: JourneyCheckout = await app.acceptOffer(false);
    const flightShown = async () => (await app.get(checkout)).currentRevision.components[0].flight.ways[0][0];
    expect(await flightShown()).toMatchObject({ operatedBy: "Qantas", onboard: { aircraft: "Airbus A320" } });
    const admin = createAdminApp({ ...testServices(database.db), ...app.services, authenticate: async () => ({ subject: "staff", email: "s@example.com", roles: ["support-agent"], needsTwoStep: false }) }, {} as StaffSignIn);
    const page = await (await admin.request(`http://localhost/staff/bookings/${checkout.id}`)).text();
    for (const text of ["JQ613", "Qantas", "Airbus A320", "Wi-Fi: none"]) expect(page).toContain(text);
  });
});
