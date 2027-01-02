import { withOffset } from "../lib/dates.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { SupplierError } from "../suppliers/http.ts";
import { at, firstItem, flag, instant, items, type Json, localTime, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import { type FlightSegment, type IssuedFlight, issueFlight, otherName, type SearchContext, splitLegs } from "./flights.ts";
import type { Margins } from "../margin/margins.ts";
import type { PassengerRules } from "./facts.ts";
import { cabinOf, compare, familyOf, perksOf, segmentFareOf } from "./fares.ts";
import type { IssuedOffer } from "./offers.ts";
import { onboardOf, withOnboard } from "./onboard.ts";
import { type AirportCache, getAirport } from "./places.ts";
import { type Breakdown, breakdownOf, type StatedCharges, supplierPrice } from "./price.ts";
import type { FlightSearch } from "./requests.ts";
import { type Bag, fareRule, type FlightFare, flightTerms, listBags } from "./terms.ts";

const maximumFlights = 40;
const defaultOfferLifeMs = 10 * 60_000;
const cabinCodes = { Economy: "ECONOMY", PremiumEconomy: "PREMIUM_ECONOMY", Business: "BUSINESS", First: "FIRST" };

/** The seats, bags and airline fees of an offer keep what its search asked for. */
const marginOf = ({ Fares, Seats, Bags, Penalties }: Margins) => {
  const margin = Object.fromEntries(Object.entries({ rateSearch: Fares, seats: Seats, bags: Bags, penalties: Penalties }).filter(([, percentage]) => percentage !== undefined));
  return Object.keys(margin).length === 0 ? {} : { margin };
};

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
    // Better cabins come along, to compare. It is one search all the same.
    cabinClass: cabinCodes[search.cabinClass], filters: { cabinClass: cabinCodes[search.cabinClass], cabinClassMatch: "at_least" }, currency: search.requestedCurrency, country: search.pointOfSale,
    ...marginOf(context.margins ?? {}),
  }, "flight search");
  const journeys = items(reply, "data").flatMap((group) => items(group, "journeys"))
    // The supplier sometimes returns flights on other days than the one asked for, and before the right ones.
    .filter((journey) => localTime(firstItem(journey, "segments"), "departureTime")?.startsWith(search.legs[0]!.departureDate))
    .filter((journey) => faresOf(journey).some((offer) => cabinsOf(offer, journey).every((cabin) => cabin === null || cabin === search.cabinClass))).slice(0, maximumFlights);
  const zones = await timeZones(client, airports, journeys.flatMap((journey) => items(journey, "segments")));
  return journeys.flatMap((journey) => mapJourney(search, context, journey, zones) ?? []);
}

export async function timeZones(client: LiteApiClient, airports: AirportCache, segments: readonly Json[]) {
  const codes = [...new Set(segments.flatMap((segment) => [text(segment, "originCode"), text(segment, "destinationCode")]))];
  return new Map(await Promise.all(codes.filter((code) => code !== null).map(async (code) =>
    [code, (await getAirport(client, airports, code))?.timeZoneId ?? null] as const)));
}

/** The list has the cheapest one too. */
const faresOf = (journey: Json): Json[] => {
  const all = items(journey, "offers");
  return all.length > 0 ? all : [at(journey, "cheapestOffer")];
};
const cabinsOf = (offer: Json, journey: Json) => items(journey, "segments").map((segment) => cabinOf(text(segmentFareOf(offer, text(segment, "segmentKey")), "cabin")));

function mapJourney(search: FlightSearch, context: SearchContext, journey: Json, zones: Map<string, string | null>): IssuedFlight | null {
  const found = items(journey, "segments");
  const flights = found.flatMap((segment) => liteApiSegment(segment, zones) ?? []);
  if (flights.length === 0 || flights.length !== found.length) return null;
  const fares = faresOf(journey).flatMap((offer) => mapFare(search, offer, journey, flights) ?? []);
  // Amounts in two currencies cannot be compared.
  const currencies = fares.map(({ price }) => price.returnedCurrency);
  const currency = currencies.find((each) => each === search.requestedCurrency) ?? currencies[0];
  const compared = compare(fares.filter(({ price }) => price.returnedCurrency === currency), search.cabinClass);
  if (!compared) return null;
  const issue = ({ offer, supplierOfferId, price, segments, fare }: (typeof fares)[number]) => issueFlight(search, context, {
    provider: LITEAPI, supplierOfferId, price, stated: flightCharges(offer, price.returnedCurrency), ways: splitLegs(segments, search.legs),
    carrierName: text(found[0], "carrier", "marketingName"), fare, perks: perksOf(offer), seatsLeft: number(offer, "fare", "seatsRemaining"),
    expiresAt: instant(offer, "expiration") ?? new Date(context.searchedAt.getTime() + defaultOfferLifeMs),
  });
  const main = issue(compared.main);
  const others = compared.others.map(issue);
  return {
    offer: {
      ...main.offer,
      otherFares: others.map(({ offer: { offerId, price, expiresAt, fare, perks, seatsLeft, segments } }) => ({ offerId, price, expiresAt, fare, perks, seatsLeft, cabins: segments.map(({ cabin }) => cabin ?? null) })),
    },
    issued: main.issued, others: others.map(({ issued }) => issued),
  };
}

function mapFare(search: FlightSearch, offer: Json, journey: Json, flights: readonly FlightSegment[]) {
  const display = at(offer, "pricing", "display");
  const supplierOfferId = text(offer, "offerId");
  const total = number(display, "total");
  const currency = text(display, "currency");
  if (!supplierOfferId || total === null || !currency) return null;
  const taxes = number(display, "taxes") ?? 0;
  const fees = number(display, "fees") ?? 0;
  const price = supplierPrice({
    total, currency, requestedCurrency: search.requestedCurrency, taxes, fees,
    base: Math.min(Math.max(number(display, "base") ?? 0, 0), Math.max(0, total - taxes - fees)),
  });
  if (!price) return null;
  const cabins = cabinsOf(offer, journey);
  const fare = fareOf(offer);
  const segments = flights.map((flight, index) => ({ ...flight, cabin: cabins[index] ?? null, onboard: onboardOf(offer, text(items(journey, "segments")[index], "segmentKey")) }));
  return { offer, supplierOfferId, price, segments, fare, total: price.minimumTotal, name: fare.name };
}

const fareOf = (priced: Json): FlightFare => ({
  name: familyOf(priced), bags: bagsOf(priced),
  refund: ruleOf(priced, "refundable", "refundFee"), change: ruleOf(priced, "changeable", "changeFee"),
});

/** A flight as its supplier describes it when asked about it again. */
export interface VerifiedFlight {
  total: number;
  currency: string;
  breakdown: Breakdown | null;
  terms: string;
  carrier: string;
  ways: FlightSegment[][];
  passengers: PassengerRules;
  /** Null when the supplier does not say. */
  expiresAt: Date | null;
}

/** Asks for the price, flights and conditions of an offer as they are now. Nothing is held. An offer that is gone is a supplier's "NotFound". */
export async function verifyLiteApiFlight(client: LiteApiClient, airports: AirportCache, { supplierOfferId, facts, party }: IssuedOffer): Promise<VerifiedFlight> {
  const operation = "flight check";
  const incomplete = () => new SupplierError(LITEAPI, operation, "Unavailable", 200, "incomplete_response");
  const journey = at(firstItem(await client.postData("flights/verify", { offerId: supplierOfferId }, operation, 30_000), "data"), "journey");
  const currency = text(journey, "pricing", "display", "currency");
  const total = number(journey, "pricing", "display", "total");
  const found = items(journey, "segments");
  const zones = await timeZones(client, airports, found);
  const cabins = cabinsOf(journey, journey);
  const segments = found.flatMap((segment, index) => { const read = liteApiSegment(segment, zones); return read ? [{ ...read, cabin: cabins[index] ?? null }] : []; });
  if (total === null || total <= 0 || !currency || !/^[A-Z]{3}$/.test(currency) || segments.length === 0 || segments.length !== found.length) throw incomplete();
  const counted = at(journey, "passengers");
  if (counted && ([["adults", party.adults], ["children", party.childAges.length], ["infants", party.infants]] as const).some(([kind, count]) => (number(counted, kind) ?? 0) !== count)) throw incomplete();

  const searched = facts?.product === "Flight" ? facts.ways : null;
  const ways = searched ? splitLegs(segments, searched.map((way) => ({ origin: way[0]!.origin, destination: way.at(-1)!.destination, departureDate: way[0]!.departure.slice(0, 10) }))) : [segments];
  // Other times or flight numbers are for the customer to accept. Another route or day is not what they chose.
  const isSameJourney = !searched || (ways.length === searched.length && ways.every((way, index) => {
    const before = searched[index]!;
    return way[0]!.origin === before[0]!.origin && way.at(-1)!.destination === before.at(-1)!.destination && way[0]!.departure.slice(0, 10) === before[0]!.departure.slice(0, 10);
  }));
  if (!isSameJourney) throw new SupplierError(LITEAPI, operation, "NotFound", 200, "other_journey");
  // Nobody is moved to another cabin without choosing it.
  const isOtherCabin = searched && ways.flat().some(({ cabin }, index) => { const before = searched.flat()[index]?.cabin; return cabin && before && cabin !== before; });
  if (isOtherCabin) throw new SupplierError(LITEAPI, operation, "NotFound", 200, "other_cabin");
  return {
    total: fromCents(toCents(total)), currency, breakdown: breakdownOf(total, flightCharges(journey, currency)), terms: flightTerms(fareOf(journey)),
    carrier: text(found[0], "carrier", "marketingName") ?? segments[0]!.marketingCarrier, ways: withOnboard(ways, searched ?? []), passengers: { ...rulesOf(journey), loyalty: loyaltyOf(journey) }, expiresAt: instant(journey, "expiration"),
  };
}

const strings = (value: Json, name: string): string[] => {
  const found = at(value, name);
  return Array.isArray(found) ? found.filter((item) => typeof item === "string") : [];
};

/** Who sells and who flies each flight, and on which fare. */
function loyaltyOf(journey: Json): PassengerRules["loyalty"] {
  const forwarded = at(journey, "loyaltyProgramsSupported");
  const fares = items(journey, "segmentFares");
  const shared = at(journey, "fare", "mixedFareFamily") === false ? text(journey, "fare", "family") : null;
  return {
    isForwarded: typeof forwarded === "boolean" ? forwarded : null,
    flights: items(journey, "segments").map((segment) => {
      const key = text(segment, "segmentKey");
      const fare = key === null ? undefined : fares.find((each) => text(each, "segmentKey") === key);
      return {
        marketing: text(segment, "carrier", "marketingCode") ?? "", operating: text(segment, "carrier", "operatingCode"),
        bookingCode: text(fare, "bookingCode"), fareFamily: text(fare, "fareFamily") ?? shared,
      };
    }),
  };
}

/** What the airline asks for. Nuitée calls a document that is not needed "optional", and one that it knows nothing about "unknown". */
function rulesOf(journey: Json): PassengerRules {
  const found = at(journey, "bookingRequirements");
  const need = text(found, "document");
  const named = strings(found, "documentTypes").map((type) => type.toLowerCase());
  const documentTypes = (["passport", "id"] as const).filter((type) => named.length === 0 || named.includes(type) || (type === "id" && named.includes("id_card")));
  // A document that cannot be sent would be refused, so the flight cannot be booked here.
  if (need === "required" && documentTypes.length === 0) throw new SupplierError(LITEAPI, "flight check", "NotFound", 200, "unsupported_document");
  const nationalities = strings(found, "nationalities").map((code) => code.toUpperCase());
  return { document: need === "required" ? "Required" : need === "optional" ? "NotNeeded" : "Optional", documentTypes, nationalities: nationalities.length > 0 ? nationalities : null };
}

/** What an offer, or the journey of a final price check, lists as part of its price. Null when that is in another currency than the one charged. */
export const flightCharges = (priced: Json, currency: string): StatedCharges | null => {
  const display = at(priced, "pricing", "display");
  return text(display, "currency") !== currency ? null : { taxes: number(display, "taxes"), fees: number(display, "fees") };
};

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
    flightNumber: text(segment, "flight", "marketingNumber") ?? "", originName: text(segment, "originName"), destinationName: text(segment, "destinationName"),
    operatedBy: otherName(text(segment, "carrier", "operatingName"), text(segment, "carrier", "marketingName")), onboard: null,
    // An answer without a list says nothing, which is not the same as no stops.
    ...(Array.isArray(at(segment, "stops")) ? { stopsAt: items(segment, "stops").flatMap((stop) => text(stop, "airportCode") ?? []) } : {}),
  };
}

const ruleOf = (offer: Json, allowed: string, fee: string) => {
  // A fee for not turning up, or for after departure, says nothing about what most people ask: what it costs before.
  const isBefore = ["anytime", "beforeDeparture"].includes(text(offer, "terms", fee, "applicability") ?? "anytime");
  const display = at(offer, "terms", fee, "pricing", "display");
  return fareRule(flag(offer, "terms", allowed), isBefore ? number(display, "amount") : null, text(display, "currency"));
};

/** Its own names for bags, such as "Extra Bag For Pc", mean nothing to customers. Their types do. */
const bagsOf = (offer: Json): Bag[] => listBags(items(offer, "baggage", "included").map((bag) => {
  const type = text(bag, "bagType");
  const weight = number(bag, "weightKg") ?? /(\d+(?:[.,]\d+)?) ?kg\b/i.exec(text(bag, "description") ?? "")?.[1]?.replace(",", ".");
  return {
    kind: type === "checked" || type === "cabin" || type === "personal" ? type : "other",
    pieces: number(bag, "pieces") ?? 1, weightKg: weight === undefined ? null : Number(weight),
  };
}));
