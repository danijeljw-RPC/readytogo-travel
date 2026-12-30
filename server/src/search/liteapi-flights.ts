import { withOffset } from "../lib/dates.ts";
import { at, flag, instant, items, type Json, localTime, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import { type FlightSegment, type IssuedFlight, issueFlight, type SearchContext, splitLegs } from "./flights.ts";
import { type AirportCache, getAirport } from "./places.ts";
import { supplierPrice } from "./price.ts";
import type { FlightSearch } from "./requests.ts";

const maximumFlights = 40;
const defaultOfferLifeMs = 10 * 60_000;
const cabinCodes = { Economy: "ECONOMY", PremiumEconomy: "PREMIUM_ECONOMY", Business: "BUSINESS", First: "FIRST" };

export async function searchLiteApiFlights(
  client: LiteApiClient, airports: AirportCache, search: FlightSearch, context: SearchContext,
): Promise<IssuedFlight[]> {
  const [out, back] = search.legs;
  const isReturn = search.legs.length === 2 && out!.origin === back!.destination && out!.destination === back!.origin;
  const reply = await client.postData("flights/rates", {
    legs: search.legs.map((leg, index) => ({
      origin: leg.origin, destination: leg.destination, date: leg.departureDate,
      direction: isReturn && index === 1 ? "INBOUND" : "OUTBOUND",
    })),
    adults: search.adults, children: search.children, infants: search.infants,
    cabinClass: cabinCodes[search.cabinClass], currency: search.requestedCurrency, country: search.pointOfSale,
  }, "flight search");
  const journeys = items(reply, "data").flatMap((group) => items(group, "journeys")).slice(0, maximumFlights);
  const zones = await timeZones(client, airports, journeys.flatMap((journey) => items(journey, "segments")));
  return journeys.flatMap((journey) => mapJourney(search, context, journey, zones) ?? []);
}

export async function timeZones(client: LiteApiClient, airports: AirportCache, segments: readonly Json[]) {
  const codes = [...new Set(segments.flatMap((segment) => [text(segment, "originCode"), text(segment, "destinationCode")]))];
  return new Map(await Promise.all(codes.filter((code) => code !== null).map(async (code) =>
    [code, (await getAirport(client, airports, code))?.timeZoneId ?? null] as const)));
}

function mapJourney(search: FlightSearch, context: SearchContext, journey: Json, zones: Map<string, string | null>): IssuedFlight | null {
  const supplierOffer = at(journey, "cheapestOffer");
  const display = at(supplierOffer, "pricing", "display");
  const supplierOfferId = text(supplierOffer, "offerId");
  const total = number(display, "total");
  const currency = text(display, "currency");
  if (!supplierOfferId || total === null || !currency) return null;

  const found = items(journey, "segments");
  const segments = found.flatMap((segment) => liteApiSegment(segment, zones) ?? []);
  if (segments.length === 0 || segments.length !== found.length
    // The supplier sometimes returns flights on other days than the one asked for.
    || segments[0]!.departure.slice(0, 10) !== search.legs[0]!.departureDate) {
    return null;
  }
  const taxes = number(display, "taxes") ?? 0;
  const fees = number(display, "fees") ?? 0;
  const price = supplierPrice({
    total, currency, requestedCurrency: search.requestedCurrency, taxes, fees,
    base: Math.min(Math.max(number(display, "base") ?? 0, 0), Math.max(0, total - taxes - fees)),
  });
  if (!price) return null;
  return issueFlight(search, context, {
    provider: LITEAPI, supplierOfferId, price, ways: splitLegs(segments, search.legs),
    baggage: baggageSummary(supplierOffer),
    carrierName: text(found[0], "carrier", "marketingName"),
    fareName: text(supplierOffer, "fare", "family") ?? "Standard",
    refundable: flag(supplierOffer, "terms", "refundable"),
    changeable: flag(supplierOffer, "terms", "changeable"),
    expiresAt: instant(supplierOffer, "expiration") ?? new Date(context.searchedAt.getTime() + defaultOfferLifeMs),
  });
}

export function liteApiSegment(segment: Json, zones: Map<string, string | null>): FlightSegment | null {
  const origin = text(segment, "originCode");
  const destination = text(segment, "destinationCode");
  const carrier = text(segment, "carrier", "marketingCode");
  const departs = localTime(segment, "departureTime");
  const arrives = localTime(segment, "arrivalTime");
  if (!origin || !destination || !carrier || !departs || !arrives) return null;
  const departure = withOffset(departs, zones.get(origin) ?? null);
  const arrival = withOffset(arrives, zones.get(destination) ?? null);
  if (!departure || !arrival) return null;
  return {
    origin, destination, departure, arrival, marketingCarrier: carrier,
    operatingCarrier: text(segment, "carrier", "operatingCode") ?? carrier,
    flightNumber: text(segment, "flight", "marketingNumber") ?? "",
  };
}

const baggageSummary = (offer: Json): string => {
  const bags = new Set(items(offer, "baggage", "included").map((bag) => {
    const weight = number(bag, "weightKg");
    const name = (text(bag, "description") ?? "Bag").toLowerCase();
    return `${number(bag, "pieces") ?? 1} x ${name}${weight === null ? "" : ` (${Number(weight.toFixed(1))} kg)`}`;
  }));
  return bags.size ? `Includes ${[...bags].join(", ")}` : "No baggage included";
};
