import { type Json, at, items, text } from "../suppliers/json.ts";
import type { FlightSegment } from "./flights.ts";
import type { CabinClass } from "./requests.ts";

// The fares that a supplier sells for the same flights and people. Nothing here is made up: a fare is one of its offers, and what it does not say is unknown.

const cabinNames: Record<string, CabinClass> = { economy: "Economy", premiumeconomy: "PremiumEconomy", business: "Business", first: "First" };
export const cabinOf = (written: string | null): CabinClass | null => cabinNames[written?.toLowerCase().replace(/[^a-z]/g, "") ?? ""] ?? null;

/** What its supplier says about the fare of one flight. */
export const segmentFareOf = (offer: Json, segmentKey: string | null): Json => segmentKey === null ? undefined : items(offer, "segmentFares").find((each) => text(each, "segmentKey") === segmentKey);

/** One name, or both when the way back is sold under another one. */
export function familyOf(offer: Json): string {
  const first = text(offer, "fare", "family");
  const all = at(offer, "fare", "mixedFareFamily") === true ? [...new Set(items(offer, "segmentFares").flatMap((each) => text(each, "fareFamily") ?? []))] : [];
  return all.length > 1 ? all.join(" / ").slice(0, 120) : first ?? "Standard";
}

type Status = "Included" | "Paid" | "NotOffered";
export interface Perk { kind: (typeof features)[number][1] | "SeatChoice"; status: Status }
const features = [["lounge", "Lounge"], ["priority_check_in", "PriorityCheckIn"], ["priority_security", "PrioritySecurity"], ["priority_boarding", "PriorityBoarding"], ["priority_baggage", "PriorityBaggage"], ["chauffeur", "Chauffeur"]] as const;
const statuses: Record<string, Status> = { included: "Included", chargeable: "Paid", "not-offered": "NotOffered" };
/** One that is not listed is unknown. Points of airlines are left out, since nobody can promise them. */
export const perksOf = (offer: Json): Perk[] => {
  const said = (kind: Perk["kind"], written: string | null): Perk[] => { const status = statuses[written ?? ""]; return status ? [{ kind, status }] : []; };
  return [
    ...said("SeatChoice", text(offer, "seats", "seatReservation", "status")),
    ...features.flatMap(([type, kind]) => said(kind, text(items(offer, "fare", "features").find((each) => text(each, "type") === type), "status"))),
  ];
};

const mostOthers = 7;
interface Comparable { total: number; name: string; segments: readonly FlightSegment[] }
const cabinsOf = ({ segments }: Comparable) => segments.map(({ cabin }) => cabin ?? "").join(" ");

/** The cheapest fare that is wholly in the cabin asked for, and those to compare it with. Null when there is none: then these flights are no answer. */
export function compare<T extends Comparable>(offers: readonly T[], cabin: CabinClass): { main: T; others: T[] } | null {
  const sorted = offers.toSorted((a, b) => a.total - b.total);
  const main = sorted.find(({ segments }) => segments.every((segment) => !segment.cabin || segment.cabin === cabin));
  if (!main) return null;
  // The same fare from another source, or in another booking class, is of no use to anyone for more money.
  const nameOf = (fare: T) => `${cabinsOf(fare)} ${fare.name.toLowerCase()}`;
  const different = [...new Map(sorted.toReversed().map((fare) => [nameOf(fare), fare])).values()].filter((fare) => nameOf(fare) !== nameOf(main)).sort((a, b) => a.total - b.total);
  // Every cabin gets a place before one cabin fills them all.
  const firsts = different.filter((fare, index) => different.findIndex((other) => cabinsOf(other) === cabinsOf(fare)) === index && cabinsOf(fare) !== cabinsOf(main));
  return { main, others: [...new Set([...firsts, ...different])].slice(0, mostOthers).sort((a, b) => a.total - b.total) };
}
