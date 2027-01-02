import type { Perk } from "./fares.ts";
import type { Onboard } from "./onboard.ts";
import type { Margins } from "../margin/margins.ts";
import { formatDateTime, wholeSecond } from "../lib/dates.ts";
import { type Environment } from "./capabilities.ts";
import { type IssuedOffer, limitDetail, newOfferId, type OfferParty } from "./offers.ts";
import { breakdownOf, type OfferPrice, type StatedCharges } from "./price.ts";
import type { CabinClass, FlightSearch } from "./requests.ts";
import { type FlightFare, flightTerms } from "./terms.ts";

export interface FlightSegment {
  origin: string;
  destination: string;
  departure: string;
  arrival: string;
  marketingCarrier: string;
  operatingCarrier: string;
  flightNumber: string;
  /** Missing on flights kept before we stored them. */
  originName?: string | null;
  destinationName?: string | null;
  /** The airline that flies it, when the supplier says that it is another one than the one that sells it. */
  operatedBy?: string | null;
  /** Null when the supplier says nothing about it. */
  onboard?: Onboard | null;
  /** Each flight has its own. Null when the supplier does not say. */
  cabin?: CabinClass | null;
  /** Airports where it lands on the way, under the same flight number. */
  stopsAt?: string[];
}

export interface FlightOffer {
  offerId: string;
  marketingCarrier: string;
  cabinClass: string;
  stops: number;
  segments: FlightSegment[];
  /** How many of the segments belong to each leg, in order. */
  segmentsPerLeg: number[];
  price: OfferPrice;
  expiresAt: string;
  requiresRevalidation: boolean;
  carrierName: string | null;
  fare: FlightFare;
  /** What comes with the fare beside bags. One that is not listed is unknown. */
  perks: Perk[];
  /** How many can be had for this price. Suppliers never say more than 9. */
  seatsLeft: number | null;
  /** Other fares for the same flights and people, the cheapest first. Each is an offer of its own. */
  otherFares: OtherFare[];
}
export interface OtherFare extends Pick<FlightOffer, "offerId" | "price" | "expiresAt" | "fare" | "perks" | "seatsLeft"> {
  /** Of each flight, in order. */
  cabins: (CabinClass | null)[];
}

export interface SearchContext {
  environment: Environment;
  searchedAt: Date;
  /** For hotels: whether the customer may see prices that are not for the public, and savings. */
  showsPrivateRates?: boolean;
  showsSavings?: boolean;
  showsPerks?: boolean;
  /** In percent, for the supplier to add. Without one, it uses what our account is set to. */
  margins?: Margins;
}

/** Child ages are not asked for in a flight search, so the youngest child age is assumed. */
export const flightParty = (search: FlightSearch): OfferParty => ({
  adults: search.adults, childAges: Array<number>(search.children).fill(2), infants: search.infants, rooms: 0,
});

/**
 * Where one leg ends and the next begins, for a supplier that lists the flights without saying. The next leg starts from the
 * airport, or else on the day, that was asked for. Only when neither helps is the longest wait on the ground taken for the stay.
 */
export function splitLegs(segments: readonly FlightSegment[], legs: FlightSearch["legs"]): FlightSegment[][] {
  const ways: FlightSegment[][] = [];
  let start = 0;
  for (const next of legs.slice(1)) {
    const likely = segments.flatMap((segment, index) => index <= start ? [] : [{
      index,
      matches: Number(segment.origin === next.origin) * 2 + Number(segment.departure.slice(0, 10) === next.departureDate),
      wait: Date.parse(segment.departure) - Date.parse(segments[index - 1]!.arrival),
    }]).sort((left, right) => right.matches - left.matches || right.wait - left.wait)[0];
    if (!likely) break;
    ways.push(segments.slice(start, likely.index));
    start = likely.index;
  }
  return [...ways, segments.slice(start)];
}

/** Nothing to tell when it is the same airline. */
export const otherName = (operating: string | null, marketing: string | null): string | null => operating?.trim().toLowerCase() === marketing?.trim().toLowerCase() ? null : operating;

export const describeFlight = (ways: readonly (readonly FlightSegment[])[], terms: string): string => {
  const flights = ways.map((way) => {
    const { marketingCarrier, flightNumber, origin, departure } = way[0]!;
    return `${marketingCarrier}${flightNumber} ${origin} to ${way.at(-1)!.destination}, ${formatDateTime(departure)}`;
  });
  return limitDetail(`${flights.join("; ")}. ${terms}`);
};

/** Pairs what the customer sees with the private record needed to book it. */
export function issueFlight(search: FlightSearch, context: SearchContext, found: {
  provider: string; supplierOfferId: string; supplierSearchId?: string | null; price: OfferPrice; stated: StatedCharges | null; ways: FlightSegment[][]; carrierName: string | null; fare: FlightFare; perks?: Perk[]; seatsLeft?: number | null; expiresAt: Date;
}): { offer: FlightOffer; issued: IssuedOffer; others?: IssuedOffer[] } {
  const offerId = newOfferId();
  const expiresAt = wholeSecond(found.expiresAt).toISOString();
  const terms = flightTerms(found.fare);
  const segments = found.ways.flat();
  const marketingCarrier = segments[0]!.marketingCarrier;
  return {
    offer: {
      offerId, marketingCarrier, cabinClass: search.cabinClass,
      stops: segments.length - found.ways.length + segments.reduce((sum, { stopsAt = [] }) => sum + stopsAt.length, 0),
      segments: segments.map((segment) => ({ ...segment, stopsAt: segment.stopsAt ?? [] })), segmentsPerLeg: found.ways.map((way) => way.length), price: found.price, expiresAt, requiresRevalidation: true,
      carrierName: found.carrierName, fare: found.fare, perks: found.perks ?? [], seatsLeft: found.seatsLeft ?? null, otherFares: [],
    },
    issued: {
      facts: { product: "Flight", carrier: found.carrierName ?? marketingCarrier, ways: found.ways, terms },
      offerId, provider: found.provider, environment: context.environment, pointOfSale: search.pointOfSale,
      product: "Flight", supplierOfferId: found.supplierOfferId, supplierSearchId: found.supplierSearchId ?? null,
      productDetail: describeFlight(found.ways, terms),
      total: found.price.minimumTotal, currency: found.price.returnedCurrency,
      breakdown: breakdownOf(found.price.minimumTotal, found.stated), terms, carrierCode: marketingCarrier,
      party: flightParty(search), travelDate: search.legs.at(-1)!.departureDate,
      issuedAt: context.searchedAt.toISOString(), expiresAt,
    },
  };
}
export type IssuedFlight = ReturnType<typeof issueFlight>;
