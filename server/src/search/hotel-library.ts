import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { SupplierError } from "../suppliers/http.ts";
import { at, items, type Json, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import type { Environment } from "./capabilities.ts";
import { fetchHotel, supplierLanguage } from "./hotel-content.ts";

// What does not change with the dates, so that Nuitée is not asked for it in every search. It allows its hotel list to be kept, but not reading the details
// of all hotels one by one, so details are only kept for a hotel that a customer opened. Prices and free rooms are never kept here.

const day = 24 * 60 * 60_000;
/** After this, it is read again. Until that works, what we have is still used. */
const freshMs = { facts: 7 * day, centres: 30 * day, details: day };
/** After this, it is gone. */
const keptMs = 30 * day;

/** Nuitée's numbers for each. What a hotel does not list is not known, so nothing is ever said to be missing. */
const amenityIds = {
  FreeWifi: [107], Parking: [2, 46, 52, 161, 181, 674, 675, 857, 859], Pool: [103, 104, 120, 192, 193, 194, 195, 196, 301], Fitness: [11, 492, 723, 1725], AirConditioning: [109], Restaurant: [3],
  PetsAllowed: [4], FamilyRooms: [28], AirportShuttle: [17, 139, 140], WheelchairAccessible: [185], AccessibleParking: [184, 590, 936],
} as const;
export type Amenity = keyof typeof amenityIds;
export const amenitiesOf = (facilityIds: readonly number[] | null): Amenity[] | null =>
  facilityIds && (Object.keys(amenityIds) as Amenity[]).filter((name) => amenityIds[name].some((id) => facilityIds.includes(id)));

export interface Point { latitude: number; longitude: number }
const pointIn = (source: Json): Point | null => {
  const [latitude, longitude] = [number(source, "latitude"), number(source, "longitude")];
  // Nobody has a hotel at 0, 0. It stands for nothing known.
  return latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0) ? null : { latitude, longitude };
};
/** In a straight line, to a tenth. */
export function kilometresBetween(a: Point, b: Point): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const half = (from: number, to: number) => Math.sin(radians(to - from) / 2) ** 2;
  const share = half(a.latitude, b.latitude) + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * half(a.longitude, b.longitude);
  return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(share))) * 10) / 10;
}

export interface Library { db: Db; client: LiteApiClient; environment: Environment; now: Date; onFailure: (error: SupplierError) => void }
/** All of this is an extra, so a supplier that does not answer never stops a search. */
const orNull = async <T>({ onFailure }: Library, work: Promise<T>): Promise<T | null> => {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    onFailure(error);
    return null;
  }
};
const isFresh = ({ now }: Library, readAt: Date, kind: keyof typeof freshMs): boolean => now.getTime() - readAt.getTime() < freshMs[kind];

export interface HotelFacts { amenities: Amenity[] | null; point: Point | null }
interface KeptFacts { hotelId: string; facilityIds: number[] | null; latitude: number | null; longitude: number | null }
const mostAsked = 200;
/** Facts about the hotels that a search found. One that nobody knows is missing. */
export async function hotelFacts(library: Library, hotelIds: readonly string[]): Promise<Map<string, HotelFacts>> {
  const { db, client, environment, now } = library;
  const ids = [...new Set(hotelIds)].filter((id) => /^[\w-]{1,100}$/.test(id)).slice(0, mostAsked);
  const kept = await db.query<KeptFacts & { readAt: Date }>(
    `select hotel_id as "hotelId", facility_ids as "facilityIds", latitude, longitude, read_at as "readAt" from booking.hotel_facts where environment = $1 and provider = $2 and hotel_id = any($3)`, [environment, LITEAPI, ids]);
  const known = new Map<string, KeptFacts>(kept.map((one) => [one.hotelId, one]));
  const fresh = new Set(kept.filter(({ readAt }) => isFresh(library, readAt, "facts")).map(({ hotelId }) => hotelId));
  const wanted = ids.filter((id) => !fresh.has(id)).sort();
  const reply = wanted.length === 0 ? null : await orNull(library, client.getData(`data/hotels?hotelIds=${wanted.join(",")}&limit=${wanted.length}`, "hotel list", 4_000));
  // Without a list, it says nothing about any of them.
  if (Array.isArray(at(reply ?? undefined, "data"))) {
    const listed = new Map(items(reply ?? undefined, "data").map((hotel) => [text(hotel, "id"), hotel]));
    // One that is not in the list is kept too, so that it is not asked for each time.
    const read = wanted.map((hotelId): KeptFacts => {
      const hotel = listed.get(hotelId);
      const facilityIds = items(hotel, "facilityIds").filter((id): id is number => Number.isInteger(id));
      const point = pointIn(hotel);
      return { hotelId, facilityIds: facilityIds.length > 0 ? facilityIds : null, latitude: point?.latitude ?? null, longitude: point?.longitude ?? null };
    });
    for (const one of read) known.set(one.hotelId, one);
    await db.run(
      `insert into booking.hotel_facts (environment, provider, hotel_id, facility_ids, latitude, longitude, read_at)
       select $1, $2, f."hotelId", f."facilityIds", f.latitude, f.longitude, $4 from jsonb_to_recordset($3::jsonb) f ("hotelId" varchar, "facilityIds" integer[], latitude double precision, longitude double precision) order by 3
       on conflict (environment, provider, hotel_id) do update set facility_ids = excluded.facility_ids, latitude = excluded.latitude, longitude = excluded.longitude, read_at = excluded.read_at`,
      [environment, LITEAPI, JSON.stringify(read), now]);
  }
  return new Map([...known].map(([id, one]) => [id, { amenities: amenitiesOf(one.facilityIds), point: pointIn(one) }]));
}

const areas = /^(country|continent|administrative_area_level_[12]|colloquial_area|natural_feature)$/;
/** The middle of a place. Null when it has no useful one, or nobody says. */
export async function centreOf(library: Library, placeId: string): Promise<Point | null> {
  const { db, client, environment, now } = library;
  const kept = await db.one<{ latitude: number | null; longitude: number | null; readAt: Date }>(
    `select latitude, longitude, read_at as "readAt" from booking.place_centres where environment = $1 and provider = $2 and place_id = $3`, [environment, LITEAPI, placeId]);
  if (kept && isFresh(library, kept.readAt, "centres")) return pointIn(kept);
  // The list of its hotels says where a place is, and unlike the search for places it is free.
  const reply = await orNull(library, client.getData(`data/hotels?placeId=${encodeURIComponent(placeId)}&limit=1`, "place centre", 4_000));
  const place = at(reply ?? undefined, "place");
  if (place === undefined) return kept ? pointIn(kept) : null;
  const centre = items(place, "types").some((type) => typeof type === "string" && areas.test(type)) ? null : pointIn(at(place, "location"));
  await db.run(
    `insert into booking.place_centres (environment, provider, place_id, latitude, longitude, read_at) values ($1, $2, $3, $4, $5, $6)
     on conflict (environment, provider, place_id) do update set latitude = excluded.latitude, longitude = excluded.longitude, read_at = excluded.read_at`,
    [environment, LITEAPI, placeId, centre?.latitude ?? null, centre?.longitude ?? null, now]);
  return centre;
}

/** Everything else that the supplier sends, such as who runs the hotel, is not needed and not kept. */
const keptDetails = [
  "id", "name", "address", "city", "zip", "country", "phone", "email", "hotelDescription", "hotelImportantInformation", "checkinCheckoutTimes", "facilities", "starRating", "rating", "reviewCount", "hotelImages", "rooms",
];
/** The hotel's own words and pictures, in the customer's language where it can. Fails only when we have nothing. */
export async function hotelDetails(library: Library, hotelId: string, locale: string): Promise<Json> {
  const { db, client, environment, now, onFailure } = library;
  const language = supplierLanguage(locale);
  const kept = await db.one<{ details: Json; readAt: Date }>(
    `select details, read_at as "readAt" from booking.hotel_details where environment = $1 and provider = $2 and hotel_id = $3 and language = $4`, [environment, LITEAPI, hotelId, language]);
  if (kept && isFresh(library, kept.readAt, "details")) return kept.details;
  try {
    const hotel = await fetchHotel(client, hotelId, locale);
    if (!text(hotel, "name")) return kept?.details ?? hotel;
    const details = Object.fromEntries(keptDetails.flatMap((name) => (at(hotel, name) === undefined ? [] : [[name, at(hotel, name)]])));
    await db.run(
      `insert into booking.hotel_details (environment, provider, hotel_id, language, details, read_at) values ($1, $2, $3, $4, $5::jsonb, $6)
       on conflict (environment, provider, hotel_id, language) do update set details = excluded.details, read_at = excluded.read_at`, [environment, LITEAPI, hotelId, language, JSON.stringify(details), now]);
    return hotel;
  } catch (error) {
    if (!(error instanceof SupplierError) || !kept) throw error;
    onFailure(error);
    return kept.details;
  }
}

/** Forgets what was not read for a long time. */
export async function sweepHotelLibrary({ db, now }: Pick<Services, "db" | "now">): Promise<void> {
  const cutoff = new Date(now().getTime() - keptMs);
  for (const table of ["hotel_facts", "hotel_details", "place_centres"]) await db.run(`delete from booking.${table} where read_at < $1`, [cutoff]);
}
