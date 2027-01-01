import { withOffset } from "../lib/dates.ts";
import { DUFFEL, type DuffelClient } from "../suppliers/duffel.ts";
import { at, flag, instant, items, type Json, localTime, number, text } from "../suppliers/json.ts";
import { cabinOf } from "./fares.ts";
import { type FlightSegment, type IssuedFlight, issueFlight, otherName, type SearchContext } from "./flights.ts";
import { type StatedCharges, supplierPrice } from "./price.ts";
import type { FlightSearch } from "./requests.ts";
import { type Bag, type FlightFare, fareRule, listBags } from "./terms.ts";

const maximumFlights = 40;
const cabinCodes = { Economy: "economy", PremiumEconomy: "premium_economy", Business: "business", First: "first" };

export async function searchDuffelFlights(client: DuffelClient, search: FlightSearch, context: SearchContext): Promise<IssuedFlight[]> {
  const people = (type: string, count: number) => Array.from({ length: count }, () => ({ type }));
  const reply = await client.post("air/offer_requests?return_offers=true&supplier_timeout=15000", {
    slices: search.legs.map((leg) => ({ origin: leg.origin, destination: leg.destination, departure_date: leg.departureDate })),
    passengers: [...people("adult", search.adults), ...people("child", search.children), ...people("infant_without_seat", search.infants)],
    cabin_class: cabinCodes[search.cabinClass],
  }, "flight search");
  return items(reply, "offers")
    .sort((left, right) => (number(left, "total_amount") ?? Infinity) - (number(right, "total_amount") ?? Infinity))
    .slice(0, maximumFlights)
    .flatMap((offer) => mapOffer(search, context, offer, text(reply, "id")) ?? []);
}

function mapOffer(search: FlightSearch, context: SearchContext, offer: Json, supplierSearchId: string | null): IssuedFlight | null {
  const supplierOfferId = text(offer, "id");
  const total = number(offer, "total_amount");
  const currency = text(offer, "total_currency");
  const expiresAt = instant(offer, "expires_at");
  // Duffel cannot convert currency, so offers in another currency are left out. Passport details are
  // not collected yet, so offers that need them could never be booked.
  if (!supplierOfferId || total === null || currency !== search.requestedCurrency || !expiresAt
    || flag(offer, "passenger_identity_documents_required")) {
    return null;
  }
  const found = items(offer, "slices").map((slice) => items(slice, "segments"));
  const ways = found.map((slice) => slice.flatMap((segment) => duffelSegment(segment) ?? []));
  if (ways.length === 0 || ways.some((way, index) => way.length === 0 || way.length !== found[index]!.length)) return null;
  const taxes = Math.min(number(offer, "tax_amount") ?? 0, total);
  const price = supplierPrice({ total, currency, requestedCurrency: search.requestedCurrency, base: total - taxes, taxes, fees: 0 });
  if (!price) return null;
  return issueFlight(search, context, {
    provider: DUFFEL, supplierOfferId, supplierSearchId, price, stated: duffelCharges(offer), ways, expiresAt, fare: duffelFare(offer),
    carrierName: text(found[0]![0], "marketing_carrier", "name"),
  });
}

/** Duffel names no fees apart from taxes. */
export const duffelCharges = (offer: Json): StatedCharges => ({ taxes: number(offer, "tax_amount"), fees: null });

const ruleOf = (offer: Json, name: string) => {
  const rule = at(offer, "conditions", name);
  return fareRule(flag(rule, "allowed"), number(rule, "penalty_amount"), text(rule, "penalty_currency"));
};
const duffelFare = (offer: Json): FlightFare => ({
  name: text(items(offer, "slices")[0], "fare_brand_name") ?? "Standard",
  bags: bagsOf(items(items(offer, "slices")[0], "segments")[0]),
  refund: ruleOf(offer, "refund_before_departure"),
  change: ruleOf(offer, "change_before_departure"),
});

export function duffelSegment(segment: Json): FlightSegment | null {
  const origin = text(segment, "origin", "iata_code");
  const destination = text(segment, "destination", "iata_code");
  const carrier = text(segment, "marketing_carrier", "iata_code");
  const departs = localTime(segment, "departing_at");
  const arrives = localTime(segment, "arriving_at");
  if (!origin || !destination || !carrier || !departs || !arrives) return null;
  const departure = withOffset(departs, text(segment, "origin", "time_zone"));
  const arrival = withOffset(arrives, text(segment, "destination", "time_zone"));
  if (!departure || !arrival) return null;
  return {
    origin, destination, departure, arrival, marketingCarrier: carrier,
    operatingCarrier: text(segment, "operating_carrier", "iata_code") ?? carrier,
    flightNumber: text(segment, "marketing_carrier_flight_number") ?? "", originName: text(segment, "origin", "name"), destinationName: text(segment, "destination", "name"),
    operatedBy: otherName(text(segment, "operating_carrier", "name"), text(segment, "marketing_carrier", "name")), onboard: null, cabin: cabinOf(text(items(segment, "passengers")[0], "cabin_class")),
  };
}

const bagsOf = (segment: Json): Bag[] => listBags(items(items(segment, "passengers")[0], "baggages")
  .filter((bag) => (number(bag, "quantity") ?? 0) > 0)
  .map((bag) => ({ kind: text(bag, "type") === "checked" ? "checked" : "cabin", pieces: number(bag, "quantity")!, weightKg: null })));
