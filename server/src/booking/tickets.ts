import { shownAirlineLinks } from "./airline-links.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { type Json, items, text } from "../suppliers/json.ts";
import type { Checkout, Component } from "./checkout.ts";
import { enqueueItinerary, isBooked } from "./customer-messages.ts";
import type { BookingSegment } from "./suppliers.ts";
import type { Trip } from "./versions.ts";

// What a traveller needs at the airport: each airline's own reference, and proof that the ticket was issued.
// Nuitée gives no ticket numbers with a booking, so none are shown, and ours is never called a ticket.

/** The reference that one airline knows a booking by. Whoever has it and a surname can open the booking, so it is never logged. */
export interface AirlineReference { airline: string; reference: string }

export const byAirline = (a: AirlineReference, b: AirlineReference) => (`${a.airline} ${a.reference}` < `${b.airline} ${b.reference}` ? -1 : 1);

/** Empty while the airlines have given none. */
export function airlineReferencesOf(booking: Json): AirlineReference[] {
  const found = items(booking, "airlineLocators").flatMap((each) => {
    const [airline, reference] = [text(each, "airlineCode")?.trim().toUpperCase(), text(each, "airlinePnr")?.trim().toUpperCase()];
    return airline && reference ? [{ airline, reference }] : [];
  });
  return [...new Map(found.map((each) => [`${each.airline} ${each.reference}`, each])).values()].sort(byAirline);
}

interface Version { observed_at: Date; metadata: string }
const shown = ({ marketingCarrier, flightNumber, origin, destination, scheduledDeparture, scheduledArrival }: BookingSegment) =>
  ({ flight: `${marketingCarrier}${flightNumber}`, origin, destination, departure: scheduledDeparture, arrival: scheduledArrival });
const keyOf = (segment: BookingSegment) => JSON.stringify(shown(segment));

/** Each time that flights were replaced, moved, added or dropped since the first description of a booking: what was, and what is instead. The latest comes first. */
async function changesOf(db: Db, componentId: string) {
  const versions = await db.query<Version>(
    "select observed_at, metadata_json as metadata from booking.booking_versions where component_booking_id = $1 order by version_number", [componentId]);
  const trips = versions.flatMap(({ observed_at: observedAt, metadata }) => { const { trip } = JSON.parse(metadata) as { trip?: Trip }; return trip?.flights.length ? [{ observedAt, flights: trip.flights }] : []; });
  return trips.slice(1).flatMap(({ observedAt, flights }, index) => {
    const before = trips[index]!.flights;
    const [old, current] = [new Set(before.map(keyOf)), new Set(flights.map(keyOf))];
    const [gone, added] = [before.filter((segment) => !current.has(keyOf(segment))), flights.filter((segment) => !old.has(keyOf(segment)))];
    return gone.length + added.length === 0 ? [] : [{ observedAt: observedAt.toISOString(), before: gone.map(shown), after: added.map(shown) }];
  }).reverse();
}

export const hasAirlineChange = async (db: Db, { id, product }: Pick<Component, "id" | "product">): Promise<boolean> => product === "Flight" && (await changesOf(db, id)).length > 0;

const latestOf = (checkout: Checkout, { id }: Component): Trip | null => checkout.trips.find(({ componentId }) => componentId === id)?.latest ?? null;

/** Nothing but the changes is given for a booking that does not stand, since its references open nothing any more. */
export async function ticketOf({ db, now }: Pick<Services, "db" | "now">, checkout: Checkout, component: Component) {
  const latest = component.product === "Flight" && isBooked(component.status) ? latestOf(checkout, component) : null;
  const references = latest?.airlineReferences ?? [];
  const ahead = (latest?.flights ?? []).filter(({ scheduledDeparture }) => Date.parse(scheduledDeparture) > now().getTime());
  const links = await shownAirlineLinks(db, [...new Set([...references.map(({ airline }) => airline), ...ahead.flatMap(({ operatingCarrier }) => operatingCarrier ?? [])])]);
  return {
    bookingReference: latest?.confirmation ?? null,
    airlineReferences: references.map(({ airline, reference }) => ({
      airline, reference, flights: latest!.flights.filter(({ marketingCarrier }) => marketingCarrier === airline).map(({ marketingCarrier, flightNumber }) => `${marketingCarrier}${flightNumber}`),
      // The page asks for this reference, so it is the page of the airline that gave it.
      airlineName: links.get(airline)?.name ?? null, manageUrl: ahead.length > 0 ? links.get(airline)?.manageUrl ?? null : null,
    })),
    // Travellers check in with the airline that flies, which need not be the one that sold the ticket.
    checkIns: ahead.map((segment) => {
      const { flight, origin, destination, departure } = shown(segment);
      const own = segment.operatingCarrier ? links.get(segment.operatingCarrier) : undefined;
      return { flight, origin, destination, departure, airline: segment.operatingCarrier ?? null, airlineName: own?.name ?? null, url: own?.checkInUrl ?? null };
    }),
    ticketedAt: latest?.ticketedAt ?? null,
    changes: component.product === "Flight" ? await changesOf(db, component.id) : [],
  };
}

/** Sends the itinerary as it stands now to the customer's own address. False when there is none. */
export async function emailItinerary({ db, now }: Pick<Services, "db" | "now">, checkout: Checkout, component: Component): Promise<boolean> {
  if (component.product !== "Flight" || !isBooked(component.status) || !latestOf(checkout, component)?.flights.length) return false;
  await enqueueItinerary(db, now(), checkout, component.id, component.currentVersionNumber);
  return true;
}
