import { formatDateTime, wholeSecond } from "../lib/dates.ts";
import { type Environment } from "./capabilities.ts";
import { type IssuedOffer, limitDetail, newOfferId, type OfferParty } from "./offers.ts";
import type { OfferPrice } from "./price.ts";
import type { FlightSearch } from "./requests.ts";
import { flightTerms } from "./terms.ts";

export interface FlightSegment {
  origin: string;
  destination: string;
  departure: string;
  arrival: string;
  marketingCarrier: string;
  operatingCarrier: string;
  flightNumber: string;
}

export interface FlightOffer {
  offerId: string;
  marketingCarrier: string;
  cabinClass: string;
  stops: number;
  baggageSummary: string;
  segments: FlightSegment[];
  price: OfferPrice;
  expiresAt: string;
  requiresRevalidation: boolean;
  carrierName: string | null;
  fareName: string;
  refundable: boolean | null;
  changeable: boolean | null;
}

export interface SearchContext {
  environment: Environment;
  searchedAt: Date;
}

/** Child ages are not asked for in a flight search, so the youngest child age is assumed. */
export const flightParty = (search: FlightSearch): OfferParty => ({
  adults: search.adults, childAges: Array<number>(search.children).fill(2), infants: search.infants, rooms: 0,
});

/** The way there, and the way back when the trip ends where it began. The longest wait on the ground is the stay between them. */
const waysOf = (segments: readonly FlightSegment[]): (readonly FlightSegment[])[] => {
  if (segments.length < 2 || segments.at(-1)!.destination !== segments[0]!.origin) return [segments];
  const waits = segments.slice(1).map((segment, index) => Date.parse(segment.departure) - Date.parse(segments[index]!.arrival));
  const turn = waits.indexOf(Math.max(...waits)) + 1;
  return [segments.slice(0, turn), segments.slice(turn)];
};
export const describeFlight = (segments: readonly FlightSegment[], terms: string): string => {
  const ways = waysOf(segments).map((way) => {
    const { marketingCarrier, flightNumber, origin, departure } = way[0]!;
    return `${marketingCarrier}${flightNumber} ${origin} to ${way.at(-1)!.destination}, ${formatDateTime(departure)}`;
  });
  return limitDetail(`${ways.join("; ")}. ${terms}`);
};

/** Pairs what the customer sees with the private record needed to book it. */
export function issueFlight(search: FlightSearch, context: SearchContext, found: {
  provider: string; supplierOfferId: string; price: OfferPrice; segments: FlightSegment[]; baggage: string;
  carrierName: string | null; fareName: string; refundable: boolean | null; changeable: boolean | null; expiresAt: Date;
}): { offer: FlightOffer; issued: IssuedOffer } {
  const offerId = newOfferId();
  const expiresAt = wholeSecond(found.expiresAt).toISOString();
  const terms = flightTerms(found.fareName, found.baggage, found.refundable, found.changeable);
  const marketingCarrier = found.segments[0]!.marketingCarrier;
  return {
    offer: {
      offerId, marketingCarrier, cabinClass: search.cabinClass,
      stops: Math.max(0, found.segments.length - search.legs.length),
      baggageSummary: found.baggage, segments: found.segments, price: found.price, expiresAt, requiresRevalidation: true,
      carrierName: found.carrierName, fareName: found.fareName, refundable: found.refundable, changeable: found.changeable,
    },
    issued: {
      facts: { product: "Flight", carrier: found.carrierName ?? marketingCarrier, ways: waysOf(found.segments).map((way) => [...way]), terms },
      offerId, provider: found.provider, environment: context.environment, pointOfSale: search.pointOfSale,
      product: "Flight", supplierOfferId: found.supplierOfferId, productDetail: describeFlight(found.segments, terms),
      total: found.price.minimumTotal, currency: found.price.returnedCurrency, terms, carrierCode: marketingCarrier,
      party: flightParty(search), travelDate: search.legs.at(-1)!.departureDate,
      issuedAt: context.searchedAt.toISOString(), expiresAt,
    },
  };
}
export type IssuedFlight = ReturnType<typeof issueFlight>;
