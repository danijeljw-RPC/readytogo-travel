import type { PersonName } from "./names.ts";
import type { AirlineReference } from "./tickets.ts";
import type { Extra, OfferedExtras } from "./extras.ts";
import type { FlightSegment } from "../search/flights.ts";
import type { VerifiedFlight } from "../search/liteapi-flights.ts";
import type { IssuedOffer } from "../search/offers.ts";
import type { HotelAddOn, StayDetails } from "../search/facts.ts";
import type { BookedPerk } from "../search/perks.ts";
import type { Breakdown } from "../search/price.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { Suppliers } from "../suppliers/index.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import type { BookingReport, Product, RetrievedStatus } from "./checkout.ts";
import { duffelCheckout } from "./duffel.ts";
import { liteApiCheckout } from "./liteapi.ts";
import type { SupplierAmounts } from "../margin/amounts.ts";
import type { BookedService } from "./extra-sales.ts";
import type { BookedAddOn, EsimPackage } from "./liteapi-addons.ts";
import type { ExperienceVoucher } from "./liteapi-experiences.ts";
import type { HotelEvents } from "./hotel-events.ts";
import type { KeptParty, PassengerType, Party } from "./party.ts";
import type { Prebook } from "./prebooks.ts";

/** What a supplier returned when it held the offer for payment. */
export interface Hold {
  prebookId: string | null;
  transactionId: string | null;
  /** Null when the supplier has no payment form of its own. */
  paymentSecret: string | null;
  /** The supplier's price, before any voucher and without add-ons. */
  total: number;
  /** Of the total. Null when the final price check gave none that can be used. */
  breakdown: Breakdown | null;
  /** What the customer's card is charged. */
  charged: number;
  currency: string;
  terms: string;
  /** Not for the public. Missing for flights, and when the supplier does not say. */
  isPrivate?: boolean;
  /** What the hotel says now. Only for stays. */
  stay?: StayDetails;
  /** When the supplier lets go of it, if that is sooner than our own time to pay. */
  expiresAt?: Date;
  /** What is sold with a stay, with its price now. */
  addOns?: HotelAddOn[];
}

export interface BookingSegment {
  identity: string;
  marketingCarrier: string;
  /** Who flies it. Left out when the supplier does not say, and in versions from before it was read. */
  operatingCarrier?: string;
  flightNumber: string;
  origin: string;
  destination: string;
  scheduledDeparture: string;
  scheduledArrival: string;
}

/** An experience in the supplier's words. */
export interface SaidExperience {
  title: string | null; option: string | null;
  /** When it starts, as the supplier writes it. That may be there or in UTC, so it only tells whether something moved. */
  said: string | null;
  meetingPoint: string | null;
  /** Whether the tickets are there. What is on them is only read when the customer asks. */
  hasVoucher: boolean;
}

/** A booking as the supplier describes it, for noticing later changes. */
export interface RetrievedState {
  product: Product;
  status: RetrievedStatus;
  customerConfirmation: string | null;
  /** The hotel's own number, once it has given one. Never for flights, and missing in versions kept before it was read apart. */
  hotelConfirmation?: string | null;
  /** Each airline's own. Missing when the supplier never gives them, and empty while it has none yet. */
  airlineReferences?: AirlineReference[];
  /** When the ticket was issued, as the supplier says. */
  ticketedAt?: string | null;
  hotel: {
    propertyName: string; checkIn: string; checkOut: string; room: string; inclusions: string[]; cancellationPolicy: string; /** Null when the supplier does not say, and missing in versions kept before they were read. */ perks?: BookedPerk[] | null;
  } | null;
  flightSegments: BookingSegment[];
  /** Missing for anything else. */
  experience?: SaidExperience;
  total: number | null;
  currency: string | null;
  supplierObservedAt: Date | null;
}
export type Execution = BookingReport & {
  state: RetrievedState | null;
  /** It was cancelled with charges, so it was made before. */
  isCharged?: boolean;
  /** What the supplier held for it, when it says so. */
  prebookId?: string;
  /** Our own reference, when the supplier repeats it. */
  clientReference?: string;
  /** Only for stays. */
  hotel?: HotelEvents;
  /** Its seats and bags. Missing when the supplier says nothing of them. */
  services?: BookedService[];
  /** What was sold with a stay. Missing when the supplier says nothing of it. Never logged. */
  addOns?: BookedAddOn[];
  /** Not for stays. When the supplier took a request to cancel, which it keeps afterwards. */
  cancelIntentAt?: Date | null;
  /** What a cancellation came to. Never for stays. Null while that is not decided, and missing for a booking that was not cancelled. */
  cancelled?: FinalRefund | null;
  /** For our accounts. Missing when the supplier says nothing of it. */
  amounts?: SupplierAmounts;
  /** Only from a supplier that does not repeat our reference. Never stored or logged. */
  travellers?: { givenName: string; familyName: string }[];
};

export interface FinalRefund { refundAmount: number; cancellationFee: number; currency: string }
/** Whether a cancellation is over, and where the supplier says the money goes, if it says so. */
export interface CancelOutcome { isFinished: boolean; destination: string | null }

/** Who booked, and the guest whose name each room is in. */
export interface StayNames { holder: PersonName | null; rooms: ReadonlyMap<number, PersonName> }
export interface CancellationQuote {
  canCancel: boolean;
  isEstimate: boolean;
  refundAmount: number | null;
  cancellationFee: number | null;
  currency: string | null;
  reasonCode: string | null;
  /** How many of the points used for the booking come back. Only for a booking with some. */
  pointsReturned?: number | null;
}

export interface BookingRequest {
  prebook: Prebook;
  offer: IssuedOffer;
  party: KeptParty;
  /** Our own reference, the same on every attempt at one booking. */
  reference: string;
  /** What the guests ask of the hotel, by room. */
  remarks?: ReadonlyMap<number, string>;
}

/** Its offer is null once erased. */
export interface LostOrder { product: Product; offer: IssuedOffer | null; reference: string }

/** A held flight with its seats and bags, and the payment that goes with exactly those. */
export interface HeldPrice {
  transactionId: string;
  paymentSecret: string;
  total: number;
  currency: string;
  breakdown: Breakdown | null;
  /** What is on the flight. Null when the supplier does not say. */
  services: { extra: Extra; passengerIndex: number; quantity: number }[] | null;
  offered: OfferedExtras;
}
/** The passenger is counted from 0, in the order in which they were sent. */
export interface HeldService { passengerIndex: number; serviceId: string; quantity: number }

/** What can be added to a booking whose tickets are issued, and who is on it. */
export interface LaterCatalogue {
  currency: string;
  expiresAt: Date;
  passengers: { givenName: string; familyName: string; type: PassengerType | null }[];
  booked: BookedService[];
  offered: OfferedExtras;
}
/** A selection that is ready to be paid for. The total has the fee in it. */
export interface LaterSelection { batchId: string; paymentSecret: string; total: number; fee: number; currency: string }
export interface LaterSale {
  /** In the supplier's words: pending, confirming, requested, sold, partially_sold, failed or cancelled. */
  status: string;
  /** Null when the supplier does not say. */
  sold: { serviceId: string; passengerIndex: number }[] | null;
  charged: number | null;
}
export interface LaterCheckout {
  /** Null when nothing can be added to it. */
  catalogue(reference: string, isFresh: boolean): Promise<LaterCatalogue | null>;
  /** Replaces the selection that nobody has paid for. Sells nothing. */
  select(reference: string, services: HeldService[]): Promise<LaterSelection>;
  select(reference: string, services: null): Promise<null>;
  /** Sells the selection, once at most. */
  confirm(reference: string, batchId: string): Promise<LaterSale>;
  /** Null when the booking does not list it. */
  look(reference: string, batchId: string): Promise<LaterSale | null>;
}
export interface AddOnShop {
  /** The eSIMs for a country, by its two letters. None when it has none. */
  packages(country: string): Promise<EsimPackage[]>;
  /** What a stay costs with these. Reserves nothing, and may be asked again and again. */
  price(offer: IssuedOffer, addOns: readonly HotelAddOn[], now: Date): Promise<Hold | "add_ons_refused">;
}
export interface SupplierCheckout {
  /** What can be sold with a stay. */
  addOns?: AddOnShop;
  /** Seats and bags after ticketing. */
  later?: LaterCheckout;
  /** Replaces all seats and bags of a held flight, and with them its payment. Safe to repeat. */
  changeServices?(prebookId: string, services: HeldService[]): Promise<HeldPrice>;
  /** What is held now. Changes nothing. Every supplier that can change services has this. */
  heldPrice?(prebookId: string): Promise<HeldPrice>;
  /** An offer of an experience as it is now. Holds nothing. */
  verifyExperience?(offer: IssuedOffer, now: Date): Promise<IssuedOffer>;
  /** The tickets of an experience. Null until they are there. */
  voucher?(reference: string): Promise<ExperienceVoucher | null>;
  /** The price, flights and conditions as they are now, for a supplier whose hold does not show them all. Holds nothing. */
  verify?(offer: IssuedOffer): Promise<VerifiedFlight>;
  /** The voucher, if any, pays for part of the price. A supplier that will not take it, or not sell the add-ons, holds nothing. */
  hold(offer: IssuedOffer, party: Party, voucherCode: string | null, now: Date, addOns: readonly HotelAddOn[]): Promise<Hold | "voucher_refused" | "add_ons_refused">;
  /** Only for a booking that has certainly not been sent before. */
  book(request: BookingRequest): Promise<Execution>;
  /** Looks for the order of a booking whose answer never arrived. Null when the supplier does not show one, or cannot be asked. */
  findOrder(lost: LostOrder): Promise<Execution | null>;
  retrieve(product: Product, reference: string): Promise<Execution>;
  quote(product: Product, reference: string, now: Date): Promise<CancellationQuote>;
  /** What the booking of a stay says for each room, and all names on it as one text, to compare. */
  stayRemarks?(reference: string): Promise<{ rooms: ReadonlyMap<number, string | null>; names: string }>;
  /** Replaces the remarks of these rooms and nothing else. Every supplier that can read them has this. */
  changeRemarks?(reference: string, remarks: ReadonlyMap<number, string>): Promise<void>;
  /** The names that the booking of a stay has now. */
  stayNames?(reference: string): Promise<StayNames>;
  /** Changes these names and nothing else. Every supplier that can read them has this. */
  changeNames?(reference: string, names: StayNames): Promise<void>;
  /** Returns whether the supplier has finished cancelling. */
  cancel(product: Product, reference: string): Promise<CancelOutcome>;
}

export function supplierCheckout(suppliers: Suppliers, provider: string): SupplierCheckout {
  if (provider === LITEAPI && suppliers.liteApi) return liteApiCheckout(suppliers.liteApi, suppliers.airports);
  if (provider === DUFFEL && suppliers.duffel) return duffelCheckout(suppliers.duffel);
  throw new SupplierError(provider, "booking", "Unavailable", null, "supplier_disabled");
}

export const notBooked = (status: "Failed" | "Unknown", errorCode: string): Execution =>
  ({ status, reference: null, errorCode, state: null });

export const notCancellable = (reasonCode: string): CancellationQuote =>
  ({ canCancel: false, isEstimate: false, refundAmount: null, cancellationFee: null, currency: null, reasonCode });

/** A booking that was cancelled with charges is kept as pending at first. The check that follows ends it as one that was made. */
export const executionOf = (reference: string, status: RetrievedStatus | "charged", state: RetrievedState | null): Execution => ({
  status: status === "Confirmed" || status === "Completed" ? "Confirmed" : status === "Pending" || status === "charged" ? "Pending" : "Failed",
  reference, state, ...(status === "charged" ? { isCharged: true } : {}),
  errorCode: status === "Cancelled" || status === "Failed" ? "supplier_booking_not_active" : null,
});

/** `operatingCarrier` is as the supplier names it. A segment itself has the airline that sells it where the supplier names none. */
export const toBookingSegment = (segment: FlightSegment, operatingCarrier: string | null): BookingSegment => ({
  identity: `${segment.marketingCarrier}${segment.flightNumber}-${segment.origin}-${segment.destination}-${segment.departure.slice(0, 10).replaceAll("-", "")}`,
  marketingCarrier: segment.marketingCarrier, flightNumber: segment.flightNumber, origin: segment.origin,
  destination: segment.destination, scheduledDeparture: segment.departure, scheduledArrival: segment.arrival,
  ...(operatingCarrier ? { operatingCarrier: operatingCarrier.trim().toUpperCase() } : {}),
});

export const incomplete = (provider: string, operation: string): SupplierError =>
  new SupplierError(provider, operation, "Unavailable", 200, "incomplete_response");

/** What a lookup found, or null when the supplier gave no answer. */
export const foundNow = (lookup: Promise<Execution | null>): Promise<Execution | null> => lookup.catch((error: unknown) => {
  if (!(error instanceof SupplierError)) throw error;
  logSupplierFailure(error);
  return null;
});

export const flightPrebook = "flight prebook";
/** These send names, documents or what guests asked for, and a refusal may repeat some of it, such as the day a passport expires. Only its code is logged. */
const personal: ReadonlySet<string> = new Set([
  flightPrebook,
  "hotel booking",
  "stay requests",
  "guest names",
]);

/** Supplier errors never hold credentials or customer details, so the message is safe to log. */
export const logSupplierFailure = (error: SupplierError): void => console.warn(JSON.stringify({
  // A supplier may repeat the voucher code it was sent.
  message: "supplier request failed", error: error.message, description: personal.has(error.operation) ? null : error.supplierDescription?.replace(/\bRTG[TP]-\w+/gi, "[voucher]") ?? null,
}));
