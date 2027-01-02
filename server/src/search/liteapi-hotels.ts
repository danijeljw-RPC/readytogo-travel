import findTimeZone from "@photostructure/tz-lookup";
import { formatDate, localTime, wholeSecond } from "../lib/dates.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { at, flag, instant, items, type Json, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import { isPrivatePrice, savingOf, suggestedPrice } from "./distribution.ts";
import type { Charge, StayDetails } from "./facts.ts";
import type { SearchContext } from "./flights.ts";
import { paragraphs } from "./hotel-content.ts";
import type { Amenity } from "./hotel-library.ts";
import { type IssuedOffer, limitDetail, newOfferId } from "./offers.ts";
import { occupanciesOf } from "./occupancy.ts";
import { type Perk, perksOf } from "./perks.ts";
import { findDestinations } from "./places.ts";
import { breakdownOf, type OfferPrice, type StatedCharges, supplierPrice } from "./price.ts";
import type { HotelSearch } from "./requests.ts";
import { type CancellationStep, hotelTerms } from "./terms.ts";

const maximumHotels = 30;
const maximumOfferLifeSeconds = 30 * 60;
const mostNotes = 40;
const mostRatesShown = 3;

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
  /** From when cancelling costs how much at the most. Empty when it always costs everything, or the supplier does not say clearly. */
  cancellationSteps: { from: string; fromLocal: string | null; amount: number }[];
  /** What the property collects, one by one. A deposit is no part of any total. */
  propertyCharges: { name: string | null; amount: number; isDeposit: boolean }[];
  /** What the hotel usually asks for the same stay. Null unless that is more than the price. */
  usualPrice: number | null;
  promotions: string[];
  perks: Perk[];
  /** What the hotel lists. Null when that is not known. One that is missing may still be there. */
  amenities: Amenity[] | null;
  /** From the middle of the place that was searched for, in a straight line. */
  distanceKm: number | null;
}
export interface IssuedHotel { offer: HotelOffer; issued: IssuedOffer }

export async function searchLiteApiHotels(client: LiteApiClient, search: HotelSearch, placeId: string, context: SearchContext): Promise<IssuedHotel[]> {
  // The cheapest may all be private, so whoever may not see those needs more to choose from.
  const found = forCustomer(await askRates(client, search, context, { placeId, limit: maximumHotels, maxRatesPerHotel: context.showsPrivateRates ? mostRatesShown : 10 }), context);
  const shown = new Map<string, number>();
  const isShown = ({ issued: { hotelId } }: RoomRate): boolean => {
    const before = shown.get(hotelId ?? "") ?? 0;
    shown.set(hotelId ?? "", before + 1);
    return before < mostRatesShown;
  };
  return found.sort((a, b) => a.offer.price.minimumTotal - b.offer.price.minimumTotal).filter(isShown).map(({ offer, issued }) => ({ offer, issued }));
}

/** The prices that this customer may see. */
const forCustomer = (rates: RoomRate[], { showsPrivateRates }: SearchContext): RoomRate[] => (showsPrivateRates ? rates : rates.filter(({ issued }) => !issued.isPrivate));

/** An offer, and every room it is for, in order. Two of the same are listed twice. No rooms when the supplier does not link them all. */
export interface RoomRate extends IssuedHotel { roomIds: string[] }

/** Every rate of one hotel. The search shows only its cheapest few. */
export const findRoomRates = async (client: LiteApiClient, hotelId: string, search: HotelSearch, context: SearchContext): Promise<RoomRate[]> =>
  forCustomer(await askRates(client, search, context, { hotelIds: [hotelId], roomMapping: true }), context);

async function askRates(client: LiteApiClient, search: HotelSearch, context: SearchContext, which: Record<string, unknown>): Promise<RoomRate[]> {
  const reply = await client.postData("hotels/rates", {
    ...which, checkin: search.checkIn, checkout: search.checkOut, currency: search.requestedCurrency,
    guestNationality: search.pointOfSale, occupancies: occupanciesOf(search).map(({ adults, childAges }) => ({ adults, children: childAges })), includeHotelData: true, timeout: 10,
    ...(context.margins?.Hotels === undefined ? {} : { margin: context.margins.Hotels }),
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

/** Some hotels leave a comma at the end of a room's name. */
const roomNameOf = (rate: Json): string | null => text(rate, "name")?.replace(/[\s,;]+$/, "") || null;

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

const isDeposit = (charge: Json): boolean => /\bdeposit\b/i.test(text(charge, "description") ?? "");
const isOnArrival = (charge: Json): boolean => flag(charge, "included") === false;

/** Charges of the same name once, with what they come to for all rooms. */
function sumsOf(charges: readonly Json[]): Charge[] {
  const cents = new Map<string, number>();
  for (const charge of charges) {
    const name = paragraphs(text(charge, "description")).join(" ").slice(0, 200);
    cents.set(name, (cents.get(name) ?? 0) + toCents(number(charge, "amount") ?? 0));
  }
  return [...cents].filter(([, sum]) => sum > 0).map(([name, sum]) => ({ name: name || null, amount: fromCents(sum) }));
}

/** Who and what each room is for, and everything that the hotel says about its price. */
function stayDetails(rates: readonly Json[], currency: string): Omit<StayDetails, "freeUntil"> {
  const charges = rates.flatMap((rate) => items(rate, "retailRate", "taxesAndFees"));
  const written = rates.flatMap((rate) => [text(rate, "remarks"), ...items(rate, "cancellationPolicies", "hotelRemarks").map((remark) => (typeof remark === "string" ? remark : null))]);
  return {
    rooms: rates.map((rate) => ({
      name: roomNameOf(rate) ?? "Room", board: text(rate, "boardName") ?? "Room only", adults: number(rate, "adultCount") ?? 0,
      childAges: items(rate, "childrenAges").flatMap((age) => (typeof age === "number" ? age : [])),
    })),
    currency,
    included: sumsOf(charges.filter((charge) => !isOnArrival(charge) && text(charge, "currency") === currency)),
    atProperty: sumsOf(charges.filter((charge) => isOnArrival(charge) && !isDeposit(charge))), deposits: sumsOf(charges.filter((charge) => isOnArrival(charge) && isDeposit(charge))),
    notes: [...new Set(written.flatMap(paragraphs))].filter((line) => /[\p{L}\d]/u.test(line)).slice(0, mostNotes).map((line) => line.slice(0, 1000)),
  };
}

/** From when cancelling one room costs something, and how much if that is readable. Null when it cannot be told from when. Amounts of nothing are only placeholders. */
function penaltiesOf(rate: Json, currency: string): { from: Date; amount: number | null }[] | null {
  const penalties: { from: Date; amount: number | null }[] = [];
  for (const policy of items(rate, "cancellationPolicies", "cancelPolicyInfos")) {
    const amount = number(policy, "amount");
    if (amount === 0) continue;
    const from = instant(policy, "cancelTime");
    if (!from) return null;
    penalties.push({ from, amount: amount !== null && amount > 0 && text(policy, "currency") === currency && (text(policy, "type") ?? "amount") === "amount" ? amount : null });
  }
  return penalties.length > 0 ? penalties.sort((a, b) => Number(a.from) - Number(b.from)) : null;
}

/**
 * When cancelling all rooms together starts to cost something, and what it costs from when. Suppliers list some penalties for the whole offer with each of
 * its rooms, so the sum is the most that it can be. It is rounded up, because the final price check may differ from the search by a cent.
 */
function penaltiesFor(rates: readonly Json[], currency: string, charged: number): { from: Date | null; steps: CancellationStep[] } {
  const rooms = rates.flatMap((rate) => { const penalties = penaltiesOf(rate, currency); return penalties ? [penalties] : []; });
  if (rooms.length === 0 || rooms.length < rates.length) return { from: null, steps: [] };
  const moments = [...new Set(rooms.flat().map(({ from }) => Number(from)))].sort((a, b) => a - b);
  const from = new Date(moments[0]!);
  if (rooms.flat().some(({ amount }) => amount === null)) return { from, steps: [] };
  const steps = moments.map((moment) => {
    const cents = rooms.reduce((sum, room) => sum + toCents(room.findLast((penalty) => Number(penalty.from) <= moment)?.amount ?? 0), 0);
    return { from: new Date(moment), amount: Math.min(fromCents(Math.ceil(cents / 100) * 100), charged) };
  });
  return { from, steps: steps.filter(({ amount }, index) => amount !== steps[index - 1]?.amount) };
}

/** What a set of room rates costs and promises. Shared with the final price check. */
export function readRates(rates: readonly Json[], currency: string, charged: number, now: Date) {
  const charges = rates.flatMap((rate) => items(rate, "retailRate", "taxesAndFees"));
  const cents = (chosen: (charge: Json) => boolean) => charges.filter(chosen).reduce<number>((sum, charge) => sum + toCents(number(charge, "amount") ?? 0), 0);
  const isRefundable = rates.length > 0 && rates.every((rate) => text(rate, "cancellationPolicies", "refundableTag") === "RFN");
  const { from, steps } = penaltiesFor(rates, currency, charged);
  const isOver = from !== null && from <= now;
  const freeUntil = isRefundable && !isOver ? from : null;
  // Once everything is lost, or while a rate that is called non-refundable has no penalty yet, there is nothing to promise.
  const isLost = (steps.findLast(({ from }) => from <= now)?.amount ?? 0) >= charged || (!isRefundable && !isOver);
  return {
    /** Charges collected on arrival in another currency cannot be added to the total. */
    mixedCurrency: charges.some((charge) => isOnArrival(charge) && text(charge, "currency") !== currency),
    includedCents: cents((charge) => !isOnArrival(charge)),
    stated: listedCharges(rates, currency),
    payAtProperty: fromCents(cents((charge) => isOnArrival(charge) && !isDeposit(charge))), deposit: fromCents(cents((charge) => isOnArrival(charge) && isDeposit(charge))),
    refundable: isRefundable && !isOver,
    freeUntil,
    steps: isLost ? [] : steps,
    board: [...new Set(rates.map((rate) => text(rate, "boardName") ?? "Room only"))].join(" + ") || "Room only",
    stay: { freeUntil: freeUntil?.toISOString() ?? null, ...stayDetails(rates, currency) } satisfies StayDetails,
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
  const read = readRates(rates, currency, charged, context.searchedAt);
  const { mixedCurrency, includedCents, stated, payAtProperty, refundable, freeUntil, steps, board, stay } = read;
  // Only members of the hotel's own programme may book such a room, and we send no membership number for hotels.
  if (rates.some((rate) => at(rate, "loyaltyMembershipIdRequired") === true)) return null;
  // A room that is too small for its guests is a mistake of the supplier.
  const isTooSmall = rates.some((rate) => { const most = number(rate, "maxOccupancy") ?? 0; return most > 0 && most < (number(rate, "adultCount") ?? 0) + (number(rate, "childCount") ?? 0); });
  if (mixedCurrency || isTooSmall) return null;
  // Charges the property collects on arrival are part of what the customer really pays.
  const taxes = Math.min(fromCents(includedCents), charged);
  const price = supplierPrice({
    total: charged + payAtProperty, currency, requestedCurrency: search.requestedCurrency,
    base: charged - taxes, taxes, fees: payAtProperty,
  });
  if (!price) return null;

  const propertyName = text(hotel, "name")!;
  const roomName = [...new Set(rates.flatMap((rate) => roomNameOf(rate) ?? []))].join(" + ") || "Room";
  const timeZone = timeZoneOf(hotel);
  const isPrivate = isPrivatePrice(charged, suggestedPrice(at(room, "suggestedSellingPrice"), rates, currency), text(room, "rateType") !== "standard" || rates.some((rate) => text(rate, "rateType") === "package"));
  const saving = context.showsSavings ? savingOf(at(room, "offerInitialPrice"), rates, charged, currency, context.searchedAt) : null;
  const perks = context.showsPerks ? perksOf(rates) : undefined;
  const terms = hotelTerms({ ...read, perks, saved: saving ? fromCents(toCents(saving.usual) - toCents(charged)) : 0 }, timeZone, currency);
  const localOf = (moment: Date) => localTime(moment, timeZone)?.slice(0, 16) ?? null;
  const offerId = newOfferId();
  return {
    offer: {
      offerId, propertyName, destination: text(hotel, "city_name") ?? search.destination, roomName, rateName: board,
      breakfastIncluded: rates.every(hasBreakfast),
      refundable, price, expiresAt: expiresAt.toISOString(), requiresRevalidation: true,
      address: text(hotel, "address"), imageUrl: text(hotel, "main_photo"),
      starRating: number(hotel, "stars"), guestRating: number(hotel, "rating"),
      freeCancellationUntil: freeUntil?.toISOString() ?? null,
      freeCancellationUntilLocal: freeUntil && localOf(freeUntil), payAtProperty,
      cancellationSteps: steps.map(({ from, amount }) => ({ from: from.toISOString(), fromLocal: localOf(from), amount })),
      propertyCharges: [...stay.atProperty.map((charge) => ({ ...charge, isDeposit: false })), ...stay.deposits.map((charge) => ({ ...charge, isDeposit: true }))],
      // With the same charges on arrival as the price itself.
      usualPrice: saving && fromCents(toCents(saving.usual) + toCents(payAtProperty)), promotions: saving?.promotions ?? [], perks: perks ?? [],
      amenities: null, distanceKm: null,
    },
    issued: {
      facts: { product: "Hotel", property: propertyName, room: roomName, checkIn: search.checkIn, checkOut: search.checkOut, terms, timeZone, stay: { ...stay, saving, ...(perks ? { perks } : {}) } },
      offerId, provider: LITEAPI, environment: context.environment, pointOfSale: search.pointOfSale,
      product: "Hotel", supplierOfferId, hotelId: text(hotel, "id"),
      productDetail: limitDetail(`${propertyName}, ${roomName}, ${formatDate(search.checkIn)} to ${formatDate(search.checkOut)}. ${terms}`),
      // Only the amount charged at checkout; the rest is paid at the property.
      total: fromCents(toCents(charged)), currency, breakdown: breakdownOf(charged, stated), terms, isPrivate, carrierCode: null,
      party: { adults: search.adults, childAges: search.childAges, infants: 0, rooms: search.rooms },
      timeZone, travelDate: search.checkIn, issuedAt: context.searchedAt.toISOString(), expiresAt: expiresAt.toISOString(),
    },
  };
}

/** The place that somebody typed without choosing one. Each look costs something, also when nothing is found. */
export async function resolvePlace(client: LiteApiClient, search: HotelSearch): Promise<string | null> {
  const places = await findDestinations(client, search.destination);
  // "Melbourne" is also a city in Florida: prefer the customer's own market when it matches.
  const country = new Intl.DisplayNames(["en"], { type: "region" }).of(search.pointOfSale)!.toLowerCase();
  return (places.find((place) => place.region.toLowerCase().endsWith(country)) ?? places[0])?.destinationId ?? null;
}
