import { SupplierError } from "../suppliers/http.ts";
import { at, firstItem, items, type Json, text } from "../suppliers/json.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";

export interface Destination { destinationId: string; name: string; region: string }
export interface Airport { iataCode: string; name: string; city: string; countryCode: string; timeZoneId: string | null }

/** Airport reference data barely changes, so one instance may be shared between requests. */
export type AirportCache = Map<string, Airport>;

export async function findDestinations(client: LiteApiClient, query: string): Promise<Destination[]> {
  const reply = await client.getData(`data/places?textQuery=${encodeURIComponent(query)}&language=en`, "place search");
  return items(reply, "data")
    .map((place) => ({
      destinationId: text(place, "placeId") ?? "",
      name: text(place, "displayName") ?? "",
      region: text(place, "formattedAddress") ?? "",
    }))
    .filter((place) => place.destinationId && place.name);
}

export async function findAirports(client: LiteApiClient, query: string): Promise<Airport[]> {
  const reply = await client.getData(`data/flights/airports/?q=${encodeURIComponent(query)}`, "airport search");
  const airports = items(reply, "data")
    .flatMap((group) => (at(group, "airports") === undefined ? [group] : items(group, "airports")))
    .flatMap((item) => mapAirport(item) ?? []);
  return airports.filter((airport, index) => airports.findIndex((other) => other.iataCode === airport.iataCode) === index).slice(0, 20);
}

export async function getAirport(client: LiteApiClient, cache: AirportCache, iataCode: string): Promise<Airport | null> {
  const known = cache.get(iataCode);
  if (known) return known;
  try {
    const airport = mapAirport(firstItem(
      await client.getData(`data/flights/airports/iatas/${encodeURIComponent(iataCode)}`, "airport lookup"), "data"));
    if (airport) cache.set(iataCode, airport);
    return airport;
  } catch (error) {
    if (error instanceof SupplierError) return null;
    throw error;
  }
}

function mapAirport(item: Json): Airport | null {
  const airport = at(item, "airport") ?? item;
  const code = text(airport, "iata") ?? text(airport, "iataCode") ?? text(airport, "code");
  return code ? {
    iataCode: code,
    name: text(airport, "name") ?? code,
    city: text(airport, "city") ?? "",
    countryCode: text(airport, "country") ?? text(airport, "countryCode") ?? "",
    timeZoneId: text(airport, "tz"),
  } : null;
}
