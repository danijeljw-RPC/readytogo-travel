import type { OfferFacts } from "../search/facts.ts";
import { type FlightSegment, splitLegs } from "../search/flights.ts";
import { withOnboard } from "../search/onboard.ts";
import type { Checkout } from "./checkout.ts";
import type { BookingSegment } from "./suppliers.ts";
import type { Trip } from "./versions.ts";

/** A booking as the supplier first described it, and as it stands now. Null for a check from before this was kept. */
export interface CheckedTrip { componentId: string; first: Trip | null; latest: Trip | null; /** The supplier booked another hotel than the one accepted, and has never described that one. */ isMoved?: boolean;
  /** The supplier's own references of the booking, now and before. */ references?: (string | null)[] | null }

/** Checks from before the hotel's own number was kept apart have it only as what the booking is confirmed by, in place of the supplier's reference. */
export function withHotelNumber({ references, ...trip }: CheckedTrip): CheckedTrip {
  const { latest } = trip;
  if (!latest?.hotel || latest.hotelConfirmation || !latest.confirmation || !references || references.includes(latest.confirmation)) return trip;
  return { ...trip, latest: { ...latest, hotelConfirmation: latest.confirmation } };
}

const segmentOf = ({ origin, destination, scheduledDeparture, scheduledArrival, marketingCarrier, flightNumber }: BookingSegment): FlightSegment =>
  ({ origin, destination, departure: scheduledDeparture, arrival: scheduledArrival, marketingCarrier, operatingCarrier: marketingCarrier, flightNumber });
const timetable = (ways: readonly (readonly FlightSegment[])[]) => JSON.stringify(ways.map((way) => way.map((segment) =>
  [segment.origin, segment.destination, segment.departure, segment.arrival, segment.marketingCarrier, segment.flightNumber])));

/** What was booked with the supplier's later changes made to it, or null when nothing has changed. The accepted conditions stay. */
export function changedFacts(checkout: Checkout, componentId: string, facts: OfferFacts | null | undefined): OfferFacts | null {
  const { first, latest, isMoved } = checkout.trips.find((trip) => trip.componentId === componentId) ?? {};
  if (!facts || !latest) return null;
  if (facts.product === "Flight") {
    if (latest.flights.length === 0) return null;
    const legs = facts.ways.map((way) => ({ origin: way[0]!.origin, destination: way.at(-1)!.destination, departureDate: way[0]!.departure.slice(0, 10) }));
    const names = new Map(facts.ways.flat().flatMap((segment) => [[segment.origin, segment.originName], [segment.destination, segment.destinationName]] as const));
    const ways = splitLegs(latest.flights.map(segmentOf), legs).map((way) => way.map((segment) =>
      ({ ...segment, originName: names.get(segment.origin) ?? null, destinationName: names.get(segment.destination) ?? null })));
    return timetable(ways) === timetable(facts.ways) ? null : { ...facts, ways: withOnboard(ways, facts.ways) };
  }
  if (facts.product === "Experience") {
    const { experience } = latest;
    if (!experience) return null;
    const { isElsewhere } = experience;
    if (!isElsewhere && experience.startsAt === facts.startsAt) return null;
    return { ...facts, startsAt: experience.startsAt, startsAtZoned: experience.startsAtZoned, meetingPoint: isElsewhere ? experience.meetingPoint : facts.meetingPoint };
  }
  const { hotel } = latest;
  if (!hotel) return null;
  // Suppliers may write names one way in a search and another in a booking, so only a later change of name counts.
  const isRenamed = (isMoved && hotel.propertyName !== facts.property) || (first?.hotel && first.hotel.propertyName !== hotel.propertyName);
  const isOtherRoom = first?.hotel && first.hotel.room !== hotel.room;
  if (!isRenamed && !isOtherRoom && hotel.checkIn === facts.checkIn && hotel.checkOut === facts.checkOut) return null;
  const { stay } = facts;
  // The supplier names the rooms of a booking together, so who sleeps in which of them is not known any more.
  const rooms = stay && isOtherRoom && stay.rooms.length > 0 ? [{
    name: hotel.room, board: [...new Set(stay.rooms.map(({ board }) => board))].join(" + "),
    adults: stay.rooms.reduce((sum, { adults }) => sum + adults, 0), childAges: stay.rooms.flatMap(({ childAges }) => childAges),
  }] : stay?.rooms;
  return {
    ...facts, ...(stay && rooms ? { stay: { ...stay, rooms } } : {}), checkIn: hotel.checkIn, checkOut: hotel.checkOut, property: isRenamed ? hotel.propertyName : facts.property,
    room: isOtherRoom ? hotel.room : facts.room,
  };
}
