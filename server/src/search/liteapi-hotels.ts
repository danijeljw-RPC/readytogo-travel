import findTimeZone from "@photostructure/tz-lookup";
import { formatDate, localTime, wholeSecond } from "../lib/dates.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { at, flag, instant, items, type Json, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import type { SearchContext } from "./flights.ts";
import { type IssuedOffer, limitDetail, newOfferId } from "./offers.ts";
import { findDestinations } from "./places.ts";
import { breakdownOf, type OfferPrice, type StatedCharges, supplierPrice } from "./price.ts";
import type { HotelSearch } from "./requests.ts";
import { hotelTerms } from "./terms.ts";

const maximumHotels = 30;
const maximumOfferLifeSeconds = 30 * 60;

export interface HotelOffer {
  offerId: string;
  propertyName: string;
  destination: string;
  roomName: string;
  rateName: string;
  breakfastIncluded: boolean;
  refundable: boolean;
  price: OfferPrice;
  expiresAt: string;
  requiresRevalidation: boolean;
  address: string | null;
  imageUrl: string | null;
  starRating: number | null;
  guestRating: number | null;
  freeCancellationUntil: string | null;
  /** The same deadline on the hotel's clock, without an offset, so no device converts it. */
  freeCancellationUntilLocal: string | null;
  /** The part of the total the property collects on arrival, not charged at checkout. */
  payAtProperty: number;
}
export interface IssuedHotel { offer: HotelOffer; issued: IssuedOffer }

export async function searchLiteApiHotels(client: LiteApiClient, search: HotelSearch, context: SearchContext): Promise<IssuedHotel[]> {
  const placeId = search.destinationId ?? await resolvePlace(client, search);
  if (!placeId) return [];
  return (await askRates(client, search, context, { placeId, limit: maximumHotels, maxRatesPerHotel: 3 })).map(({ offer, issued }) => ({ offer, issued }));
}

/** An offer, and every room it is for, in order. Two of the same are listed twice. No rooms when the supplier does not link them all. */
export interface RoomRate extends IssuedHotel { roomIds: string[] }

/** Every rate of one hotel. The search shows only its cheapest few. */
export const findRoomRates = (client: LiteApiClient, hotelId: string, search: HotelSearch, context: SearchContext): Promise<RoomRate[]> =>
  askRates(client, search, context, { hotelIds: [hotelId], roomMapping: true });

async function askRates(client: LiteApiClient, search: HotelSearch, context: SearchContext, which: Record<string, unknown>): Promise<RoomRate[]> {
  const reply = await client.postData("hotels/rates", {
    ...which, checkin: search.checkIn, checkout: search.checkOut, currency: search.requestedCurrency,
    guestNationality: search.pointOfSale, occupancies: occupancies(search), includeHotelData: true, timeout: 10,
  }, "hotel search");
  const hotels = new Map(items(reply, "hotels").map((hotel) => [text(hotel, "id"), hotel]));
  return items(reply, "data").flatMap((availability) => {
    const hotel = hotels.get(text(availability, "hotelId"));
    // A price without a property name cannot be shown honestly, so it is dropped.
    if (!text(hotel, "name")) return [];
    const seconds = number(availability, "et") ?? 0;
    const life = seconds > 0 ? Math.min(seconds, maximumOfferLifeSeconds) : maximumOfferLifeSeconds;
    const expiresAt = wholeSecond(new Date(context.searchedAt.getTime() + life * 1000));
    return items(availability, "roomTypes").flatMap((room) => {
      const found = mapRoom(search, context, hotel, room, expiresAt);
      const roomIds = items(room, "rates").map((rate) => text(rate, "mappedRoomId"));
      return found ? { ...found, roomIds: roomIds.includes(null) ? [] : (roomIds as string[]).sort() } : [];
    });
  });
}

/**
 * The names of charges that are not taxes, from the supplier's examples and its list of categories. A name that says neither, or
 * nothing, is a tax, and so are the fees of cities and tourism boards, and a name that speaks of taxes too.
 */
const feeName = /\bservice (charge|fee)|\bextra (person|child) charge|^(total )?surcharges?$|\b(resort|property|facility|facilities|destination|amenity|maintenance|crib|rollaway|cleaning|booking|processing) fee/i;
const isFeeName = (name: string): boolean => feeName.test(name) && !/\btax(es)?\b/i.test(name);

/** What the rates list as part of their price. Null when any of them has no list, or one that cannot be added up. */
function listedCharges(rates: readonly Json[], currency: string): StatedCharges | null {
  const lists = rates.map((rate) => at(rate, "retailRate", "taxesAndFees"));
  if (lists.length === 0 || !lists.every(Array.isArray)) return null;
  const charges = lists.flat().filter((charge) => flag(charge, "included") !== false);
  if (charges.some((charge) => number(charge, "amount") === null || text(charge, "currency") !== currency)) return null;
  const sum = (isFee: boolean) => fromCents(charges.filter((charge) => isFeeName(text(charge, "description") ?? "") === isFee)
    .reduce<number>((cents, charge) => cents + toCents(number(charge, "amount")!), 0));
  return { taxes: sum(false), fees: sum(true) };
}

/** What a set of room rates costs and promises. Shared with the final price check. */
export function readRates(rates: readonly Json[], currency: string) {
  const charges = rates.flatMap((rate) => items(rate, "retailRate", "taxesAndFees"));
  const cents = (included: boolean) => charges
    .filter((charge) => (flag(charge, "included") !== false) === included)
    .reduce<number>((sum, charge) => sum + toCents(number(charge, "amount") ?? 0), 0);
  const refundable = rates.every((rate) => text(rate, "cancellationPolicies", "refundableTag") === "RFN");
  const deadlines = refundable
    ? rates.flatMap((rate) => items(rate, "cancellationPolicies", "cancelPolicyInfos").flatMap((policy) => instant(policy, "cancelTime") ?? []))
    : [];
  return {
    /** Charges collected on arrival in another currency cannot be added to the total. */
    mixedCurrency: charges.some((charge) => flag(charge, "included") === false && text(charge, "currency") !== currency),
    includedCents: cents(true),
    stated: listedCharges(rates, currency),
    payAtProperty: fromCents(cents(false)),
    refundable,
    freeUntil: deadlines.length ? new Date(Math.min(...deadlines.map(Number))) : null,
    board: text(rates[0], "boardName") ?? "Room only",
  };
}

/** The supplier's meal codes that cover breakfast. Some rates give only a name. */
const breakfastBoards = new Set(["BB", "BI", "HB", "FB", "AI"]);
const hasBreakfast = (rate: Json): boolean => {
  const name = text(rate, "boardName") ?? "";
  return breakfastBoards.has(text(rate, "boardType") ?? "")
    || (/breakfast|half board|full board|all.inclusive/i.test(name) && !/\b(no|not|without|excluded|excluding)\b/i.test(name));
};

function timeZoneOf(hotel: Json): string | null {
  const [latitude, longitude] = [number(hotel, "latitude"), number(hotel, "longitude")];
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const found = findTimeZone(latitude, longitude);
  // Open sea has only a nominal zone, so the position is wrong.
  return found.startsWith("Etc/") ? null : found;
}

function mapRoom(search: HotelSearch, context: SearchContext, hotel: Json, room: Json, expiresAt: Date): IssuedHotel | null {
  const rates = items(room, "rates");
  const supplierOfferId = text(room, "offerId");
  const charged = number(room, "offerRetailRate", "amount");
  const currency = text(room, "offerRetailRate", "currency");
  if (rates.length === 0 || !supplierOfferId || charged === null || !currency) return null;
  const { mixedCurrency, includedCents, stated, payAtProperty, refundable, freeUntil, board } = readRates(rates, currency);
  if (mixedCurrency) return null;
  // Charges the property collects on arrival are part of what the customer really pays.
  const taxes = Math.min(fromCents(includedCents), charged);
  const price = supplierPrice({
    total: charged + payAtProperty, currency, requestedCurrency: search.requestedCurrency,
    base: charged - taxes, taxes, fees: payAtProperty,
  });
  if (!price) return null;

  const propertyName = text(hotel, "name")!;
  // Some hotels leave a comma at the end of a room's name.
  const roomName = [...new Set(rates.flatMap((rate) => text(rate, "name")?.replace(/[\s,;]+$/, "") || []))].join(" + ") || "Room";
  const timeZone = timeZoneOf(hotel);
  const terms = hotelTerms(refundable, freeUntil, timeZone, board, payAtProperty, currency);
  const offerId = newOfferId();
  return {
    offer: {
      offerId, propertyName, destination: text(hotel, "city_name") ?? search.destination, roomName, rateName: board,
      breakfastIncluded: rates.every(hasBreakfast),
      refundable, price, expiresAt: expiresAt.toISOString(), requiresRevalidation: true,
      address: text(hotel, "address"), imageUrl: text(hotel, "main_photo"),
      starRating: number(hotel, "stars"), guestRating: number(hotel, "rating"),
      freeCancellationUntil: freeUntil?.toISOString() ?? null,
      freeCancellationUntilLocal: freeUntil && (localTime(freeUntil, timeZone)?.slice(0, 16) ?? null), payAtProperty,
    },
    issued: {
      facts: { product: "Hotel", property: propertyName, room: roomName, checkIn: search.checkIn, checkOut: search.checkOut, terms, timeZone },
      offerId, provider: LITEAPI, environment: context.environment, pointOfSale: search.pointOfSale,
      product: "Hotel", supplierOfferId, hotelId: text(hotel, "id"),
      productDetail: limitDetail(`${propertyName}, ${roomName}, ${formatDate(search.checkIn)} to ${formatDate(search.checkOut)}. ${terms}`),
      // Only the amount charged at checkout; the rest is paid at the property.
      total: fromCents(toCents(charged)), currency, breakdown: breakdownOf(charged, stated), terms, carrierCode: null,
      party: { adults: search.adults, childAges: search.childAges, infants: 0, rooms: search.rooms },
      timeZone, travelDate: search.checkIn, issuedAt: context.searchedAt.toISOString(), expiresAt: expiresAt.toISOString(),
    },
  };
}

async function resolvePlace(client: LiteApiClient, search: HotelSearch): Promise<string | null> {
  const places = await findDestinations(client, search.destination);
  // "Melbourne" is also a city in Florida: prefer the customer's own market when it matches.
  const country = new Intl.DisplayNames(["en"], { type: "region" }).of(search.pointOfSale)!.toLowerCase();
  return (places.find((place) => place.region.toLowerCase().endsWith(country)) ?? places[0])?.destinationId ?? null;
}

function occupancies(search: HotelSearch) {
  const rooms = Math.min(search.rooms, search.adults);
  return Array.from({ length: rooms }, (_, room) => ({
    adults: Math.floor(search.adults / rooms) + (room < search.adults % rooms ? 1 : 0),
    children: search.childAges.filter((_, index) => index % rooms === room),
  }));
}
