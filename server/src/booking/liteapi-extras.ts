import { at, items, type Json, number, text } from "../suppliers/json.ts";
import type { ExtraStatus } from "./checkout.ts";
import type { BookedService } from "./extra-sales.ts";
import type { PassengerType } from "./party.ts";
import type { LaterCatalogue, LaterSale } from "./suppliers.ts";
import { type Bag, type Extra, type ExtraCategory, extraId, type ExtraSegment, isSold, type Seat } from "./extras.ts";

// Reads Nuitée's list of what can be added to a held flight. Its categories are only names: that one is listed does not mean that it can be bought.

const categories: Record<string, ExtraCategory> = { seat: "seat", baggage: "bag", meal: "meal", lounge: "lounge", pet: "pet", assistance: "assistance" };
const positions: Record<string, Seat["position"]> = { window: "Window", middle: "Middle", aisle: "Aisle" };

function seatOf(service: Json, name: string): Seat | null {
  const meta = at(service, "metadata", "seat");
  // Nuitée's own guide reads the name of a seat that has no details.
  const named = /\b(\d{1,3})([A-Z])\b/.exec(text(meta, "seatNumber") ?? name);
  const row = number(meta, "seatRow") ?? (named ? Number(named[1]) : null);
  const column = text(meta, "seatColumn") ?? named?.[2] ?? null;
  if (row === null || column === null) return null;
  const type = text(meta, "seatType") ?? "";
  return {
    number: text(meta, "seatNumber") ?? `${row}${column}`, row, column, type: type === "exit_row" ? "ExitRow" : type === "extra_legroom" ? "ExtraLegroom" : "Standard",
    // Some airlines give the position as the type of the seat.
    position: positions[text(meta, "position") ?? type] ?? null,
  };
}
const bagOf = (service: Json): Bag => {
  const meta = at(service, "metadata", "baggage");
  const type = text(meta, "bagType");
  return { type: type === "checked" ? "Checked" : type === "cabin" ? "Cabin" : "Other", pieces: Math.max(1, number(meta, "pieces") ?? 1), weightKg: number(meta, "weightKg"), most: number(meta, "maxBagsAllowed") };
};
/** An infant sits on somebody's lap. Nuitée refuses seats and bags for them. */
const typesOf = (written: string | null): Extra["passengerTypes"] => written === "ALL" ? ["adult", "child"] : written === "ADT" ? ["adult"] : written === "CHD" ? ["child"] : [];

/** One service as we show it, or null for one that cannot be told apart. */
export function liteApiExtra(service: Json, currency: string): Extra | null {
  const [serviceId, name, segmentKey] = [text(service, "serviceId"), text(service, "name"), text(service, "segmentKey")];
  const category = categories[text(service, "category") ?? ""] ?? "other";
  const seat = category === "seat" && name !== null ? seatOf(service, name) : null;
  if (serviceId === null || name === null || segmentKey === null || (category === "seat" && !seat)) return null;
  const price = number(service, "pricing", "display", "amount");
  const amount = isSold(category) && price !== null && price >= 0 && text(service, "pricing", "display", "currency") === currency ? price : null;
  const restrictions = at(service, "metadata", "seat", "restrictions");
  const limits = Array.isArray(restrictions) ? restrictions.map(String) : [];
  const extra: Omit<Extra, "id"> = {
    serviceId, category, name, segmentKey, amount, kind: amount === null ? "OnRequest" : amount === 0 ? "Free" : "Prepaid",
    // A rule that we do not know might be one that the traveller breaks.
    isAvailable: at(service, "metadata", "seat", "available") !== false && limits.every((limit) => limit === "no_child" || limit === "no_infant"),
    most: category === "bag" ? Math.max(1, number(service, "metadata", "baggage", "maxQuantity") ?? 1) : 1,
    passengerTypes: typesOf(text(service, "passengerType")), isAdultsOnly: seat?.type === "ExitRow" || limits.includes("no_child"), seat, bag: category === "bag" ? bagOf(service) : null,
  };
  return { id: extraId(extra), ...extra };
}

export function liteApiOffered(data: Json, currency: string): { segments: ExtraSegment[]; extras: Extra[] } {
  const segments = items(data, "booking", "journey", "segments").flatMap((segment): ExtraSegment[] => {
    const [key, origin, destination, departure] = [text(segment, "segmentKey"), text(segment, "originCode"), text(segment, "destinationCode"), text(segment, "departureTime")];
    return key && origin && destination && departure
      ? [{ key, origin, destination, departure, number: `${text(segment, "carrier", "marketingCode") ?? ""}${text(segment, "flight", "marketingNumber") ?? ""}` }] : [];
  });
  const known = new Set(segments.map(({ key }) => key));
  const extras = new Map<string, Extra>();
  for (const service of items(data, "servicesAttachable", "groups").flatMap((group) => items(group, "services"))) {
    const extra = liteApiExtra(service, currency);
    if (extra && known.has(extra.segmentKey) && !extras.has(extra.id)) extras.set(extra.id, extra);
  }
  return { segments, extras: [...extras.values()] };
}

const passengerTypes: Record<string, PassengerType> = { ADT: "adult", CHD: "child", INF: "infant" };
/** From a booking and its list of services. The list only shows what the airline still sells, but the booking has to allow it too. */
export function liteApiLater(booking: Json, listed: Json): LaterCatalogue | null {
  const [currency, expiry] = [text(booking, "pricing", "currency"), text(listed, "expiresAt")];
  const expiresAt = new Date(expiry ?? Number.NaN);
  if (text(booking, "status") !== "CONFIRMED" || at(booking, "canAddServicesAfterTicketing") !== true || currency === null || Number.isNaN(expiresAt.getTime())) return null;
  return {
    currency, expiresAt, booked: liteApiBooked(booking) ?? [], offered: liteApiOffered({ booking, servicesAttachable: listed } as Json, currency),
    passengers: items(booking, "passengers").map((passenger) => ({
      givenName: [text(passenger, "firstName"), text(passenger, "middleName")].filter(Boolean).join(" "), familyName: text(passenger, "lastName") ?? "",
      type: passengerTypes[text(passenger, "type") ?? ""] ?? null,
    })),
  };
}
export function liteApiSale(sale: Json): LaterSale | null {
  const status = text(sale, "status");
  const sold = at(sale, "soldServices");
  const read = Array.isArray(sold) ? (sold as Json[]).map((service) => ({ serviceId: text(service, "serviceId"), passengerIndex: number(service, "passengerIndex") })) : null;
  const isRead = read?.every((each): each is { serviceId: string; passengerIndex: number } => each.serviceId !== null && each.passengerIndex !== null);
  return status === null ? null : { status, sold: isRead ? read as { serviceId: string; passengerIndex: number }[] : null, charged: number(sale, "chargedAmount") };
}

/** Nuitée keeps what was there before, and says that it was replaced. */
const isGone = (service: Json): boolean => ["replaced", "cancelled", "canceled", "removed", "failed", "dropped"].includes(text(service, "status") ?? "");
/**
 * What is on the flight now. Only `bookedServices` says so: in the answer to a change, `selectedServices` is still the selection from before it (sandbox, 2027-01-02).
 * Null when Nuitée does not say.
 */
export function liteApiAttached(data: Json, currency: string): { extra: Extra; passengerIndex: number; quantity: number }[] | null {
  const booked = at(data, "booking", "bookedServices");
  if (!Array.isArray(booked)) return null;
  const read = (booked as Json[]).filter((service) => !isGone(service)).map((service) => ({
    extra: liteApiExtra(service, currency), passengerIndex: number(service, "passengerIndex"), quantity: number(service, "quantity") ?? 1,
  }));
  return read.every((each): each is { extra: Extra; passengerIndex: number; quantity: number } => each.extra !== null && each.passengerIndex !== null) ? read : null;
}

/** Statuses as documented for `bookedServices`. An included bag was not sold by us, and a replaced service is no longer meant. */
const bookedAs: Record<string, ExtraStatus | null> = { confirmed: "Confirmed", failed: "Failed", dropped: "Failed", cancelled: "Failed", canceled: "Failed", replaced: null, included: null };
/** The seats and bags of a booking that was made. Undefined when Nuitée does not list any. A status that we do not know counts as not decided. */
export function liteApiBooked(booking: Json): BookedService[] | undefined {
  const booked = at(booking, "bookedServices");
  if (!Array.isArray(booked)) return undefined;
  const segments = items(booking, "journey", "segments");
  return (booked as Json[]).flatMap((service): BookedService[] => {
    const [name, written, passengerIndex] = [text(service, "name"), text(service, "status")?.toLowerCase() ?? "", number(service, "passengerIndex")];
    const status = Object.hasOwn(bookedAs, written) ? bookedAs[written] ?? null : "Waiting";
    if (name === null || passengerIndex === null || status === null) return [];
    const category = categories[text(service, "category") ?? ""] ?? "other";
    const segment = segments.find((each) => text(each, "segmentKey") === text(service, "segmentKey"));
    const extra = liteApiExtra(service, "");
    return [{
      // Nuitée may name the type of this very traveller where its offer was for more than one.
      extraIds: extra ? (["ALL", "ADT", "CHD"] as const).map((type) => extraId({ ...extra, passengerTypes: typesOf(type) })) : [],
      passengerIndex, category, name, seat: category === "seat" ? seatOf(service, name)?.number ?? null : null, origin: text(segment, "originCode"), destination: text(segment, "destinationCode"),
      quantity: number(service, "quantity") ?? 1, status, supplierStatus: written.slice(0, 50),
    }];
  });
}
