import type { HotelSearch } from "./requests.ts";

/** Who one room was priced for. */
export interface Occupancy { adults: number; childAges: number[] }

/** Each room of a stay, in the order in which the hotel is asked and booked. Every room has an adult, so there are never more rooms than adults. */
export function occupanciesOf({ adults, childAges, rooms: asked }: Pick<HotelSearch, "adults" | "childAges" | "rooms">): Occupancy[] {
  const rooms = Math.max(1, Math.min(asked, adults));
  return Array.from({ length: rooms }, (_, room) => ({
    adults: Math.floor(adults / rooms) + (room < adults % rooms ? 1 : 0),
    childAges: childAges.filter((_, index) => index % rooms === room),
  }));
}
