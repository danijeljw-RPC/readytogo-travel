import { sha256Hex } from "../lib/ids.ts";
import type { BookedExperience } from "./experience-trip.ts";
import { type AirlineReference, byAirline } from "./tickets.ts";
import type { BookingSegment, RetrievedState } from "./suppliers.ts";

// Each time a supplier's description of a booking changes, we keep a new version of it. To compare
// two versions, a booking is first written in one fixed form, so mere reordering is not a change.

export const canonicalVersion = "booking-v1";
export type Severity = "Informational" | "Minor" | "Material" | "TravelBlocking";
export interface Difference { path: string; changeType: "added" | "removed" | "replaced"; oldValue: unknown; newValue: unknown }
export interface Change { diff: Difference[]; flags: string[]; severity: Severity; tellCustomer: boolean }

const optional = (value: string | null): string | null => value?.trim() || null;
const utc = (value: string): string => new Date(value).toISOString();
const ascending = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A booking as we describe it to the customer, with each airport's own local times. */
export interface Trip { confirmation: string | null; hotelConfirmation?: string | null; hotel: RetrievedState["hotel"]; flights: BookingSegment[]; /** Missing for anything else. */ experience?: BookedExperience; airlineReferences?: AirlineReference[]; ticketedAt?: string }
/** Left out when there is none, as in the versions before they were read. */
const ticketOf = ({ airlineReferences, ticketedAt }: RetrievedState) => ({ ...(airlineReferences?.length ? { airlineReferences } : {}), ...(ticketedAt ? { ticketedAt } : {}) });
export const tripOf = (state: RetrievedState, experience?: BookedExperience): Trip => ({
  confirmation: optional(state.customerConfirmation), ...(state.hotelConfirmation ? { hotelConfirmation: state.hotelConfirmation } : {}), hotel: state.hotel,
  flights: state.flightSegments.toSorted((a, b) => Date.parse(a.scheduledDeparture) - Date.parse(b.scheduledDeparture)), ...(experience ? { experience } : {}), ...ticketOf(state),
});

/** What a supplier said once about the perks of a hotel and now leaves out is not taken back. Only a list says that there are none. */
export const withEarlierPerks = (state: RetrievedState, before: Trip | null): RetrievedState =>
  state.hotel && !state.hotel.perks && before?.hotel?.perks && before.hotel.propertyName === state.hotel.propertyName ? { ...state, hotel: { ...state.hotel, perks: before.hotel.perks } } : state;

/** The booking as JSON in its fixed form. */
export const canonicalSnapshot = (state: RetrievedState, experience?: BookedExperience): string => JSON.stringify({
  product: state.product,
  status: state.status,
  customerConfirmation: optional(state.customerConfirmation),
  hotel: state.hotel && {
    propertyName: state.hotel.propertyName.trim(),
    checkIn: state.hotel.checkIn,
    checkOut: state.hotel.checkOut,
    room: state.hotel.room.trim(),
    inclusions: state.hotel.inclusions.map((item) => item.trim()).filter(Boolean).sort(ascending),
    cancellationPolicy: state.hotel.cancellationPolicy.trim(),
    // Left out when there are none, as in the versions before perks were read.
    ...(state.hotel.perks?.length ? { perks: state.hotel.perks.toSorted((a, b) => ascending(a.name, b.name)) } : {}),
  },
  flightSegments: state.flightSegments.toSorted((a, b) => ascending(a.identity, b.identity)).map((segment) => ({
    identity: segment.identity.trim(),
    marketingCarrier: segment.marketingCarrier.trim().toUpperCase(),
    ...(segment.operatingCarrier ? { operatingCarrier: segment.operatingCarrier } : {}),
    flightNumber: segment.flightNumber.trim().toUpperCase(),
    origin: segment.origin.trim().toUpperCase(),
    destination: segment.destination.trim().toUpperCase(),
    scheduledDeparture: utc(segment.scheduledDeparture),
    scheduledArrival: utc(segment.scheduledArrival),
  })),
  ...(experience ? { experience: { startsAt: experience.startsAt, ...(experience.saidMeetingPoint ? { meetingPoint: experience.saidMeetingPoint } : {}), hasVoucher: experience.hasVoucher } } : {}),
  ...ticketOf(state),
  total: state.total,
  currency: optional(state.currency)?.toUpperCase() ?? null,
});
export const snapshotHash = (snapshot: string): string => sha256Hex(snapshot).toUpperCase();

/** Each airline keeps its reference until it gets another, or flies no part of the trip any more. */
function withEarlierReferences(now: readonly AirlineReference[], flights: readonly BookingSegment[], earlier: readonly AirlineReference[], flightsBefore: readonly BookingSegment[]): AirlineReference[] {
  const flies = (segments: readonly BookingSegment[], airline: string) => segments.some(({ marketingCarrier }) => marketingCarrier.trim().toUpperCase() === airline);
  const kept = earlier.filter(({ airline }) => !now.some((each) => each.airline === airline) && (flights.length === 0 || flies(flights, airline) || !flies(flightsBefore, airline)));
  return [...now, ...kept].sort(byAirline);
}
/** What a supplier said once and now leaves out is not taken back. */
export const withEarlierTicket = (state: RetrievedState, before: Trip | null): RetrievedState => ({
  ...state, ...(state.airlineReferences && before?.airlineReferences ? { airlineReferences: withEarlierReferences(state.airlineReferences, state.flightSegments, before.airlineReferences, before.flights) } : {}),
  ...(state.ticketedAt === null && before?.ticketedAt ? { ticketedAt: before.ticketedAt } : {}),
});

/** What changed since the previous version, how much it matters and whether the customer should hear about it. */
export function describeChange(previous: string | null, current: string): Change {
  if (previous === null) return { diff: [], flags: ["initial"], severity: "Informational", tellCustomer: false };
  const diff = compare(JSON.parse(previous), JSON.parse(current), "");
  const severity = severityOf(diff);
  return { diff, flags: [...new Set(diff.map((entry) => flagFor(entry)))].sort(ascending), severity, tellCustomer: severity !== "Informational" };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function compare(before: unknown, after: unknown, path: string): Difference[] {
  if (isRecord(before) && isRecord(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(ascending).flatMap((name): Difference[] => {
      const child = path ? `${path}.${name}` : name;
      if (!(name in before)) return [{ path: child, changeType: "added", oldValue: null, newValue: after[name] }];
      if (!(name in after)) return [{ path: child, changeType: "removed", oldValue: before[name], newValue: null }];
      return compare(before[name], after[name], child);
    });
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((item, index) => compare(item, after[index], `${path}[${index}]`));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, changeType: "replaced", oldValue: before, newValue: after }];
}

/** The first match wins. */
const flags: [pattern: RegExp, flag: string][] = [
  [/scheduled(Departure|Arrival)/, "schedule"], [/^flightSegments$/, "itinerary"], [/origin|destination/, "airport"],
  [/flightNumber/, "flight-number"], [/inclusions|perks/, "inclusion"], [/room/, "room"], [/cancellationPolicy/, "policy"],
  [/^experience\.startsAt/, "start-time"], [/^experience\.meetingPoint/, "meeting-point"], [/^experience\.hasVoucher/, "voucher"], [/propertyName/, "relocation"], [/status/, "status"],
];
/** The first time that a booking names its meeting point, nothing has moved. */
const flagFor = ({ path, changeType }: Difference): string =>
  path === "experience.meetingPoint" && changeType === "added" ? "details" : flags.find(([pattern]) => pattern.test(path))?.[1] ?? "details";

const material = new Set(["itinerary", "airport", "flight-number", "room", "inclusion", "policy", "start-time", "meeting-point"]);
const materialDelayMs = 30 * 60_000;

function severityOf(diff: readonly Difference[]): Severity {
  const withFlag = (flag: string) => diff.filter((entry) => flagFor(entry) === flag);
  const stopped = withFlag("status").some((entry) => entry.newValue === "Cancelled" || entry.newValue === "Failed");
  if (stopped || withFlag("relocation").length > 0) return "TravelBlocking";
  if (diff.some((entry) => material.has(flagFor(entry)))) return "Material";
  const moved = withFlag("schedule").map((entry) => Math.abs(Date.parse(String(entry.newValue)) - Date.parse(String(entry.oldValue))));
  if (moved.length === 0) return "Informational";
  return Math.max(...moved) >= materialDelayMs ? "Material" : "Minor";
}
