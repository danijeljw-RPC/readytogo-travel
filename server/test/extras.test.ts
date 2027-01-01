import { describe, expect, it } from "vitest";
import { type ChosenExtra, choose, type ExtraCategory, type Flyer } from "../src/booking/extras.ts";
import { liteApiAttached, liteApiOffered } from "../src/booking/liteapi-extras.ts";
import { recording } from "./supplier-stub.ts";

const data = JSON.parse(recording("flight-extras")).data[0];
const services: any[] = data.servicesAttachable.groups.flatMap((group: any) => group.services);
const withServices = (...list: object[]) => liteApiOffered({ ...data, servicesAttachable: { groups: [{ category: "x", services: list }] } }, "AUD");
const seat = (number: string, meta: object = {}, rest: object = {}) => ({
  serviceId: `s-${number}`, name: `Seat ${number}`, category: "seat", passengerType: "ALL", segmentKey: "ecc9394d", pricing: { display: { amount: 10, currency: "AUD" } },
  metadata: { seat: { available: true, seatNumber: number, seatRow: Number(number.slice(0, -1)), seatColumn: number.slice(-1), seatType: "standard", ...meta } }, ...rest,
});
const bag = (name: string, meta: object = {}) => ({
  serviceId: `b-${name}`, name, category: "baggage", passengerType: "ALL", segmentKey: "ecc9394d", pricing: { display: { amount: 30, currency: "AUD" } }, metadata: { baggage: { bagType: "checked", pieces: 1, ...meta } },
});
const [ann, bo, kim, teen, baby]: Flyer[] = [
  { travellerId: "ann", type: "adult", isMinor: false }, { travellerId: "bo", type: "adult", isMinor: false }, { travellerId: "kim", type: "child", isMinor: true },
  { travellerId: "teen", type: "adult", isMinor: true }, { travellerId: "baby", type: "infant", isMinor: true },
] as const as any;
const flyers = [ann!, bo!, kim!, teen!, baby!];
const everything = new Set<ExtraCategory>(["seat", "bag"]);
const pick = (offered: ReturnType<typeof liteApiOffered>, ...chosen: [who: string, name: string, quantity?: number][]) => {
  const result = choose(offered, flyers, chosen.map(([travellerId, name, quantity = 1]): ChosenExtra => ({ travellerId, extraId: offered.extras.find((extra) => extra.name === name)!.id, quantity })), everything);
  return result.ok ? result.services.map(({ serviceId }) => serviceId) : result.code;
};
const [invalid, gone] = ["flight_services_invalid", "flight_services_unavailable"];

describe("what an airline offers with a flight", () => {
  it("has the same ID each time, whatever the supplier's own is", () => {
    const again = liteApiOffered({ ...data, servicesAttachable: { groups: [{ services: services.map((service) => ({ ...service, serviceId: `other-${service.serviceId}` })) }] } }, "AUD");
    const first = liteApiOffered(data, "AUD");
    expect(again.extras.map(({ id }) => id)).toEqual(first.extras.map(({ id }) => id));
    expect(new Set(first.extras.map(({ id }) => id)).size).toBe(services.length);
  });

  it("is sold only as seats and bags with a price in the right currency", () => {
    const { extras } = withServices(seat("1A"), seat("1B", {}, { pricing: { display: { amount: 0, currency: "AUD" } } }), seat("1C", {}, { pricing: { display: { amount: 5, currency: "USD" } } }),
      { ...bag("Lunch"), category: "meal", metadata: {} }, { ...bag("Wi-Fi"), category: "wifi", metadata: {} });
    expect(extras.map(({ category, kind, amount }) => [category, kind, amount])).toEqual([["seat", "Prepaid", 10], ["seat", "Free", 0], ["seat", "OnRequest", null], ["meal", "OnRequest", null], ["other", "OnRequest", null]]);
  });

  it("reads seats from their details, or else from their name", () => {
    const { extras } = withServices(seat("3A", { seatType: "extra_legroom", position: "window" }), seat("4C", { seatType: "aisle" }), seat("12B", { seatType: "exit_row" }), { ...seat("20D"), name: "Seat 20D", metadata: {} }, { ...seat("x"), name: "Any seat", metadata: {} });
    expect(extras.map((extra) => extra.seat)).toEqual([
      { number: "3A", row: 3, column: "A", type: "ExtraLegroom", position: "Window" }, { number: "4C", row: 4, column: "C", type: "Standard", position: "Aisle" },
      { number: "12B", row: 12, column: "B", type: "ExitRow", position: null }, { number: "20D", row: 20, column: "D", type: "Standard", position: null },
    ]);
  });

  it("is given to nobody who may not have it", () => {
    const offered = withServices(seat("1A"), seat("1B", { available: false }), seat("2A", { seatType: "exit_row" }), seat("2B", { restrictions: ["no_child"] }), seat("3A", { restrictions: ["must_fly_plane"] }),
      seat("4A", {}, { passengerType: "CHD" }), seat("5A", {}, { passengerType: "XYZ" }));
    expect(pick(offered, ["kim", "Seat 1A"])).toEqual(["s-1A"]);
    expect(pick(offered, ["ann", "Seat 2A"])).toEqual(["s-2A"]);
    for (const [who, name, code] of [
      ["baby", "Seat 1A", invalid], ["stranger", "Seat 1A", invalid], ["ann", "Seat 1B", gone], ["kim", "Seat 2A", invalid], ["teen", "Seat 2A", invalid], ["kim", "Seat 2B", invalid], ["ann", "Seat 3A", gone],
      ["ann", "Seat 4A", invalid], ["ann", "Seat 5A", invalid],
    ] as const) expect(pick(offered, [who, name]), `${who} ${name}`).toBe(code);
  });

  it("is one seat for one person on one flight", () => {
    const offered = withServices(seat("1A"), seat("1B"), seat("1A", {}, { passengerType: "CHD", name: "Seat 1A for a child", serviceId: "s-child" }));
    expect(pick(offered, ["ann", "Seat 1A"], ["bo", "Seat 1B"])).toEqual(["s-1A", "s-1B"]);
    expect(pick(offered, ["ann", "Seat 1A"], ["bo", "Seat 1A"])).toBe(invalid);
    expect(pick(offered, ["ann", "Seat 1A"], ["ann", "Seat 1B"])).toBe(invalid);
    expect(pick(offered, ["ann", "Seat 1A"], ["kim", "Seat 1A for a child"])).toBe(invalid);
    expect(pick(offered, ["ann", "Seat 1A", 2])).toBe(invalid);
  });

  it("keeps to how many bags the airline takes", () => {
    const offered = withServices(bag("23 kg", { maxQuantity: 1, maxBagsAllowed: 3 }), bag("32 kg", { maxQuantity: 3, maxBagsAllowed: 3 }), bag("Cabin", { bagType: "cabin", maxBagsAllowed: 1 }), bag("No limits said"));
    expect(pick(offered, ["ann", "23 kg"], ["ann", "32 kg", 2], ["ann", "Cabin"], ["bo", "32 kg", 3])).toHaveLength(4);
    expect(pick(offered, ["ann", "23 kg", 2])).toBe(invalid);
    expect(pick(offered, ["ann", "23 kg"], ["ann", "32 kg", 3])).toBe(invalid);
    expect(pick(offered, ["ann", "No limits said", 2])).toBe(invalid);
    expect(pick(offered, ["baby", "Cabin"])).toBe(invalid);
  });

  it("counts as added only while it was not replaced", () => {
    const booked = (status: string, rest: object = {}) => ({ ...seat("1A"), passengerIndex: 1, quantity: 1, status, ...rest });
    expect(liteApiAttached({ booking: { bookedServices: [booked("replaced"), booked("pending")] } }, "AUD")).toMatchObject([{ passengerIndex: 1, quantity: 1, extra: { name: "Seat 1A" } }]);
    expect(liteApiAttached({ booking: { bookedServices: [booked("replaced")] } }, "AUD")).toEqual([]);
    for (const reply of [{}, { booking: {} }, { booking: { selectedServices: [] } }, { booking: { bookedServices: [booked("pending", { passengerIndex: null })] } }]) expect(liteApiAttached(reply, "AUD")).toBeNull();
  });
});
