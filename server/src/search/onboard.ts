import type { FlightSegment } from "./flights.ts";
import { at, items, type Json, text } from "../suppliers/json.ts";

// What a supplier says is on board one flight. Nothing is worked out from the aircraft, and what is not said stays unknown: that is not the same as missing.

export const onboardKinds = ["Wifi", "Power", "Entertainment", "Food"] as const;
type Kind = (typeof onboardKinds)[number];
export interface OnboardItem {
  kind: Kind;
  isAvailable: boolean;
  /** Null when nobody says. */
  isPaid: boolean | null;
  /** What exactly, as far as the supplier says so. */
  options: Option[];
}
type Option = "AC" | "USB" | "USB-A" | "USB-C" | "Streaming" | "Seatback" | "Overhead" | "Meal" | "LightMeal" | "Snack";
export interface Onboard { aircraft: string | null; /** From one seat to the same point of the next. */ seatPitchInches: number | null; items: OnboardItem[] }

/** IATA's codes for types of aircraft. Another code is left out, as customers could not read it. */
const aircraftNames: Record<string, string> = {
  221: "Airbus A220-100", 223: "Airbus A220-300", 290: "Embraer E190-E2", 295: "Embraer E195-E2", "31N": "Airbus A319neo", 318: "Airbus A318", 319: "Airbus A319", 320: "Airbus A320", 321: "Airbus A321",
  "32A": "Airbus A320", "32B": "Airbus A321", "32N": "Airbus A320neo", "32Q": "Airbus A321neo", 330: "Airbus A330", 332: "Airbus A330-200", 333: "Airbus A330-300", 338: "Airbus A330-800neo", 339: "Airbus A330-900neo",
  343: "Airbus A340-300", 346: "Airbus A340-600", 350: "Airbus A350", 351: "Airbus A350-1000", 359: "Airbus A350-900", 380: "Airbus A380", 388: "Airbus A380-800",
  717: "Boeing 717", 737: "Boeing 737", 738: "Boeing 737-800", 739: "Boeing 737-900", "73G": "Boeing 737-700", "73H": "Boeing 737-800", "73J": "Boeing 737-900", "73W": "Boeing 737-700",
  "7M7": "Boeing 737 MAX 7", "7M8": "Boeing 737 MAX 8", "7M9": "Boeing 737 MAX 9", 744: "Boeing 747-400", "74H": "Boeing 747-8", 752: "Boeing 757-200", 753: "Boeing 757-300", 757: "Boeing 757", "75W": "Boeing 757-200",
  763: "Boeing 767-300", 764: "Boeing 767-400", 767: "Boeing 767", "76W": "Boeing 767-300", 772: "Boeing 777-200", 773: "Boeing 777-300", 777: "Boeing 777", "77L": "Boeing 777-200LR", "77W": "Boeing 777-300ER",
  781: "Boeing 787-10", 787: "Boeing 787", 788: "Boeing 787-8", 789: "Boeing 787-9", AT7: "ATR 72", CR2: "Bombardier CRJ200", CR7: "Bombardier CRJ700", CR9: "Bombardier CRJ900", DH4: "De Havilland Dash 8-400",
  E70: "Embraer E170", E75: "Embraer E175", E90: "Embraer E190", E95: "Embraer E195",
};
const aircraftOf = (written: string | null): string | null => written === null ? null : aircraftNames[written.trim().toUpperCase()] ?? (/^[A-Z][a-z]+ [\w -]{2,40}$/.test(written.trim()) ? written.trim() : null);

const kinds: Record<string, Kind> = { wifi: "Wifi", power: "Power", entertainment: "Entertainment", food: "Food" };
const wording: Record<Kind, readonly (readonly [RegExp, Option])[]> = {
  Wifi: [],
  Power: [[/\bAC\b/, "AC"], [/\bUSB-A\b/i, "USB-A"], [/\bUSB-C\b/i, "USB-C"], [/\bUSB\b(?!-[AC]\b)/i, "USB"]],
  Entertainment: [[/\bstreaming\b/i, "Streaming"], [/\bseatback\b/i, "Seatback"], [/\boverhead\b/i, "Overhead"]],
  Food: [[/\blight meal\b/i, "LightMeal"], [/(?<!\blight )\bmeal\b/i, "Meal"], [/\bsnack\b/i, "Snack"]],
};

const pitchOf = (amenity: Json): number | null => {
  const words = `${text(amenity, "name") ?? ""} ${text(amenity, "details") ?? ""}`;
  const inches = /\bpitch\b/i.test(words) ? /\b(\d{2})(?: ?["”]| ?-?inch(?:es)?\b)/i.exec(words) : null;
  return inches && Number(inches[1]) >= 20 ? Number(inches[1]) : null;
};

/** What the offer says about the flight with this key, or null when it says nothing. */
export function onboardOf(offer: Json, segmentKey: string | null): Onboard | null {
  const found = segmentKey === null ? undefined : items(offer, "segmentAmenities").find((each) => text(each, "segmentKey") === segmentKey);
  if (!found) return null;
  const listed = items(found, "amenities");
  const known = onboardKinds.flatMap((kind): OnboardItem[] => {
    const said = listed.filter((amenity) => kinds[text(amenity, "category") ?? ""] === kind && typeof at(amenity, "available") === "boolean");
    // Somebody who reads that there is none would be misled if another line says that there is.
    const there = said.filter((amenity) => at(amenity, "available") === true);
    if (said.length === 0) return [];
    const fees = new Set(there.map((amenity) => at(amenity, "chargeable")));
    const [fee] = fees;
    const words = there.map((amenity) => text(amenity, "name") ?? "").join(", ");
    return [{ kind, isAvailable: there.length > 0, isPaid: fees.size === 1 && typeof fee === "boolean" ? fee : null, options: wording[kind].flatMap(([pattern, option]) => pattern.test(words) ? [option] : []) }];
  });
  const aircraft = aircraftOf(text(found, "aircraftType"));
  const seatPitchInches = listed.filter((amenity) => text(amenity, "category") === "seat_comfort" && at(amenity, "available") !== false).map(pitchOf).find((pitch) => pitch !== null) ?? null;
  return aircraft === null && seatPitchInches === null && known.length === 0 ? null : { aircraft, seatPitchInches, items: known };
}

/** Suppliers say this only in a search. It stays true for the same flight at the same times. After a change, another aircraft may fly, so nothing is known. */
export function withOnboard(ways: readonly (readonly FlightSegment[])[], before: readonly (readonly FlightSegment[])[]): FlightSegment[][] {
  const known = before.flat();
  return ways.map((way) => way.map((segment) => {
    const same = known.find((other) => (["origin", "destination", "departure", "arrival", "marketingCarrier", "flightNumber"] as const).every((name) => other[name] === segment[name]));
    // A booking does not say who flies it, so it then repeats the airline that sold it.
    const isOtherOperator = same && segment.operatingCarrier !== same.operatingCarrier && segment.operatingCarrier !== segment.marketingCarrier;
    // The cabin was paid for, so another time does not change it, and the stops belong to the number. Another flight may have others.
    const sameNumber = same ?? known.find((other) => (["origin", "destination", "marketingCarrier", "flightNumber"] as const).every((name) => other[name] === segment[name]));
    const cabin = segment.cabin ?? sameNumber?.cabin ?? null;
    const stopsAt = segment.stopsAt ?? sameNumber?.stopsAt ?? [];
    return same && !isOtherOperator ? { ...segment, cabin, stopsAt, operatedBy: segment.operatedBy ?? same.operatedBy ?? null, onboard: segment.onboard ?? same.onboard ?? null } : { ...segment, cabin, stopsAt };
  }));
}

const optionNames: Record<Option, string> = { AC: "AC", USB: "USB", "USB-A": "USB-A", "USB-C": "USB-C", Streaming: "streaming", Seatback: "seatback screen", Overhead: "overhead screens", Meal: "meal", LightMeal: "light meal", Snack: "snack" };
const kindNames: Record<Kind, string> = { Wifi: "Wi-Fi", Power: "Power", Entertainment: "Entertainment", Food: "Food" };
/** In English, for staff. */
export const describeOnboard = ({ items: known, seatPitchInches }: Onboard): string => [
  ...onboardKinds.map((kind) => {
    const item = known.find((each) => each.kind === kind);
    if (!item) return `${kindNames[kind]}: not known`;
    if (!item.isAvailable) return `${kindNames[kind]}: none`;
    return `${kindNames[kind]}: ${[...item.options.map((option) => optionNames[option]), item.isPaid === null ? "cost not known" : item.isPaid ? "for a fee" : "free"].join(", ")}`;
  }), ...(seatPitchInches ? [`Seat pitch: ${seatPitchInches} in`] : []),
].join(" · ");
