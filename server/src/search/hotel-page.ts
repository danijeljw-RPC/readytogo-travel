import type { Words } from "../lib/words.ts";
import { SupplierError } from "../suppliers/http.ts";
import { items, type Json, number, text } from "../suppliers/json.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";
import type { OfferFacts } from "./facts.ts";
import type { SearchContext } from "./flights.ts";
import { fetchHotel, type HotelContent, hotelContent, paragraphs, photosOf, supplierLanguage } from "./hotel-content.ts";
import { findRoomRates, type HotelOffer, type RoomRate } from "./liteapi-hotels.ts";
import type { IssuedOffer } from "./offers.ts";

const mostHotelPhotos = 30;
const mostRoomPhotos = 10;
const mostReviews = 10;

export interface HotelReview { name: string | null; date: string | null; score: number | null; headline: string | null; liked: string | null; disliked: string | null }
export interface HotelRoom {
  name: string;
  description: string[];
  photos: string[];
  beds: string[];
  squareMetres: number | null;
  sleeps: number | null;
  facilities: string[];
  /** Cheapest first. */
  offers: HotelOffer[];
}
export interface HotelPage {
  hotel: HotelContent & { starRating: number | null; guestRating: number | null; reviewCount: number | null; photos: string[] };
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  /** Rooms that are free, cheapest first. */
  rooms: HotelRoom[];
  reviews: HotelReview[];
}

type HotelOfferRecord = IssuedOffer & { hotelId: string; facts: OfferFacts & { product: "Hotel" } };

/** Asks for the rooms again, so the prices are current. The hotel's own words and reviews are extras that may fail. */
export async function readHotelPage(
  client: LiteApiClient, offer: HotelOfferRecord, words: Words, context: SearchContext, onFailure: (error: SupplierError) => void,
): Promise<{ page: HotelPage; issued: IssuedOffer[] }> {
  const { hotelId, facts, party, currency, pointOfSale } = offer;
  const { checkIn, checkOut } = facts;
  const orNothing = async (work: Promise<Json>): Promise<Json> => {
    try {
      return await work;
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      onFailure(error);
      return undefined;
    }
  };
  const [rates, hotel, reviews] = await Promise.all([
    findRoomRates(client, hotelId, {
      destination: facts.property, checkIn, checkOut, adults: party.adults, childAges: party.childAges, rooms: party.rooms, requestedCurrency: currency, pointOfSale,
    }, context),
    orNothing(fetchHotel(client, hotelId, words.locale)),
    orNothing(client.getData(`data/reviews?hotelId=${encodeURIComponent(hotelId)}&limit=30&language=${supplierLanguage(words.locale)}`, "hotel reviews", 10_000)),
  ]);
  const kept = withoutRepeats(rates);
  const content = hotelContent(words, [hotel]);
  const photos = photosOf(hotel, "hotelImages", mostHotelPhotos);
  const [first] = kept;
  return {
    issued: kept.map(({ issued }) => issued),
    page: {
      hotel: {
        ...content, name: content.name ?? facts.property, address: content.address ?? first?.offer.address ?? null,
        starRating: number(hotel, "starRating") ?? first?.offer.starRating ?? null, guestRating: number(hotel, "rating") ?? first?.offer.guestRating ?? null,
        reviewCount: number(hotel, "reviewCount"), photos: photos.length > 0 ? photos : [first?.offer.imageUrl ?? []].flat(),
      },
      checkIn, checkOut, adults: party.adults, children: party.childAges.length,
      rooms: roomsOf(kept, items(hotel, "rooms")), reviews: reviewsOf(items(reviews, "data")),
    },
  };
}

/** Hotels sell one room on the same conditions through several channels. Only the cheapest is worth showing. */
function withoutRepeats(rates: readonly RoomRate[]): RoomRate[] {
  const cheapest = new Map<string, RoomRate>();
  for (const rate of [...rates].sort((a, b) => a.offer.price.minimumTotal - b.offer.price.minimumTotal)) {
    const { roomName, rateName, refundable, freeCancellationUntil } = rate.offer;
    const key = JSON.stringify([rate.roomId ?? roomName, rateName.toLowerCase(), refundable, freeCancellationUntil?.slice(0, 10)]);
    if (!cheapest.has(key)) cheapest.set(key, rate);
  }
  return [...cheapest.values()];
}

function roomsOf(rates: readonly RoomRate[], described: readonly Json[]): HotelRoom[] {
  const groups = new Map<string, RoomRate[]>();
  for (const rate of rates) {
    const key = rate.roomId ?? rate.offer.roomName;
    groups.set(key, [...(groups.get(key) ?? []), rate]);
  }
  return [...groups].map(([key, group]) => {
    const room = described.find((item) => text(item, "id") === key);
    const size = number(room, "roomSizeSquare");
    const inFeet = /f(ee)?t/i.test(text(room, "roomSizeUnit") ?? "");
    return {
      name: text(room, "roomName") ?? group[0]!.offer.roomName, description: paragraphs(text(room, "description")), photos: photosOf(room, "photos", mostRoomPhotos),
      beds: items(room, "bedTypes").flatMap((bed) => {
        const name = text(bed, "bedType");
        return name ? `${number(bed, "quantity") ?? 1} × ${name}` : [];
      }),
      squareMetres: size ? Math.round(inFeet ? size * 0.092903 : size) : null, sleeps: number(room, "maxOccupancy") || null,
      facilities: [...new Set(items(room, "roomAmenities").flatMap((amenity) => text(amenity, "name") ?? []))], offers: group.map(({ offer }) => offer),
    };
  });
}

/** Many guests leave only a score. Those are in the hotel's own already. */
const reviewsOf = (reviews: readonly Json[]): HotelReview[] => {
  const words = (review: Json, name: string) => paragraphs(text(review, name)).join(" ") || null;
  return reviews.map((review) => ({
    name: words(review, "name"), date: /^\d{4}-\d\d-\d\d/.exec(text(review, "date") ?? "")?.[0] ?? null, score: number(review, "averageScore"),
    headline: words(review, "headline"), liked: words(review, "pros"), disliked: words(review, "cons"),
  })).filter(({ headline, liked, disliked }) => headline ?? liked ?? disliked).slice(0, mostReviews);
};
