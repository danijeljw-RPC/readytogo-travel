import { type Checkout, type Component, currentRevision } from "../booking/checkout.ts";
import { bookedCountry, stayOf } from "../booking/hotel-details.ts";
import { changedFacts } from "../booking/itinerary.ts";
import { loadCheckouts } from "../booking/store.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import type { OfferFacts } from "../search/facts.ts";
import { getAirport } from "../search/places.ts";
import { SupplierError } from "../suppliers/http.ts";
import { type Point, type Stay, type Stop, stopsOf } from "./itinerary.ts";
import { listPlaces } from "./places.ts";
import { mostDays } from "./trip-search.ts";

// What to look for when a customer wants eSIMs for a trip that they have booked. It only reads, and the customer can change all of it.

const booked = new Set<Component["status"]>(["BookingPending", "Confirmed", "Completed", "RequiresSupport"]);
/** What stands of a booking, as the airline or hotel last described it. */
const factsOf = (checkout: Checkout): { component: Component; facts: OfferFacts | null }[] => checkout.components
  .filter(({ id, status }) => booked.has(status) && !checkout.cancellations.some(({ componentId, request }) => componentId === id && request.acceptedAt !== null))
  .map((component) => {
    const facts = currentRevision(checkout).components.find(({ product }) => product === component.product)?.facts ?? null;
    return { component, facts: changedFacts(checkout, component.id, facts) ?? facts };
  });

export interface TripPlan {
  tripId: string;
  from: string | null; to: string | null;
  /** How many people are on the bookings, and at least one. */
  travellers: number;
  stops: { place: string; from: string | null; to: string | null; isOptional: boolean }[];
  /** Hotels and airports whose country is not known. The customer has to add it. */
  unplaced: string[];
}

/** Null when this customer has no such trip. */
export async function planForTrip({ db, now, suppliers }: Pick<Services, "db" | "now" | "suppliers">, customerId: string, tripId: string): Promise<TripPlan | null> {
  const trip = await db.one<{ start: string | null; end: string | null }>(`select start_date as start, end_date as "end" from consumer.trips where id = $1 and customer_id = $2`, [tripId, customerId]);
  if (!trip) return null;
  const checkouts = await loadCheckouts(db, "where s.trip_id = $1 and s.customer_id = $2 order by s.created_at, s.id", [tripId, customerId]);
  const standing = checkouts.flatMap((checkout) => factsOf(checkout).map((one) => ({ ...one, checkout })));
  const known = new Set((await listPlaces(db)).map(({ code }) => code));
  const placeOf = (code: string | null | undefined) => (code && known.has(code.toUpperCase()) ? code.toUpperCase() : null);
  // The earliest date that it is anywhere. The app leaves out what is over where the customer is.
  const today = new Date(now().getTime() - 12 * 3_600_000).toISOString().slice(0, 10);
  const unplaced = new Set<string>();

  const flights = standing.flatMap(({ facts }) => (facts?.product === "Flight" ? facts.ways : [])).filter((way) => way.length > 0)
    .sort(([one], [other]) => Date.parse(one!.departure) - Date.parse(other!.departure));
  const home = flights[0]?.[0]!.origin;
  const codes = [...new Set(flights.flat().flatMap(({ origin, destination }) => [origin, destination]))];
  const countries = new Map(await Promise.all(codes.map(async (code) => [code, suppliers.liteApi ? placeOf((await getAirport(suppliers.liteApi, suppliers.airports, code))?.countryCode) : null] as const)));
  const ways = flights.map((way) => [
    { code: way[0]!.origin, name: way[0]!.originName, arrival: null, departure: way[0]!.departure },
    ...way.map(({ destination, destinationName, arrival }, index) => ({ code: destination, name: destinationName, arrival, departure: way[index + 1]?.departure ?? null })),
  ].map(({ code, name, arrival, departure }): Point => {
    const country = countries.get(code) ?? null;
    // Nobody needs one where they set out from.
    if (!country && code !== home && (arrival ?? departure!).slice(0, 10) >= today) unplaced.add(name ? `${name} (${code})` : code);
    return { country, arrival, departure };
  }));

  const stays = (await Promise.all(standing.map(async ({ component, facts }): Promise<Stay | null> => {
    if (facts?.product !== "Hotel") return null;
    const country = placeOf(await bookedCountry(suppliers, stayOf(component)).catch((error: unknown) => {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      return null;
    }));
    if (!country && facts.checkOut >= today) unplaced.add(facts.property);
    return country === null ? null : { country, from: facts.checkIn, to: facts.checkOut };
  }))).filter((stay) => stay !== null);

  const stops: Stop[] = stopsOf(ways, stays, trip.end).filter(({ to }) => to >= today).map((stop) => ({ ...stop, from: stop.from < today ? today : stop.from }));
  const [from, to] = stops.length > 0 ? [stops[0]!.from, stops.reduce((last, stop) => (stop.to > last ? stop.to : last), "")]
    : trip.start && trip.end && trip.end >= today ? [trip.start < today ? today : trip.start, trip.end] : [null, null];
  // Nothing can be looked for over a longer time, so the customer says which days.
  const isTooLong = from !== null && (Date.parse(to!) - Date.parse(from)) / 86_400_000 >= mostDays;
  const people = new Set(standing.flatMap(({ checkout, component }) => checkout.travellers.filter(({ offerId }) => offerId === component.offerId).map(({ travellerId }) => travellerId)));
  return {
    tripId, from: isTooLong ? null : from, to: isTooLong ? null : to, travellers: Math.min(20, Math.max(1, people.size)),
    stops: stops.map((stop) => (isTooLong ? { ...stop, from: null, to: null } : stop)),
    unplaced: [...unplaced],
  };
}
