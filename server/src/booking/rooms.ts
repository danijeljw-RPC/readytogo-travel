import { type Occupancy, occupanciesOf } from "../search/occupancy.ts";
import type { OfferParty } from "../search/offers.ts";
import type { TravellerSnapshot } from "./checkout.ts";

// Who sleeps in which room. The hotel gets one name for each room, and it is never guessed while there is more than one room.

type Guest = Pick<TravellerSnapshot, "travellerId" | "isMinor" | "ageAtTravel" | "roomNumber" | "isLead">;
export type RoomProblem = "room_allocation_required" | "room_allocation_invalid" | "room_lead_required" | "traveller_party_mismatch";

/** Whether the children fit the ages that the room was priced for. An age that was not given fits any of them. */
function fit(children: readonly Guest[], { childAges }: Occupancy): boolean {
  const left = [...childAges];
  for (const { ageAtTravel } of children) {
    if (ageAtTravel === null) continue;
    const found = left.indexOf(ageAtTravel);
    if (found < 0) return false;
    left.splice(found, 1);
  }
  return children.length <= childAges.length;
}

/** Puts every guest in a room that was priced for them, with one adult whose name the hotel gets. Not everybody has to be named, but each room has to have that adult. */
export function allocateRooms<G extends Guest>(party: OfferParty, guests: readonly G[]): { ok: true; guests: G[] } | { ok: false; code: RoomProblem } {
  const rooms = occupanciesOf(party);
  if (rooms.length > 1 && guests.some(({ roomNumber }) => roomNumber === null)) return { ok: false, code: "room_allocation_required" };
  const placed = guests.map((guest) => ({ ...guest, roomNumber: guest.roomNumber ?? 1 }));
  if (placed.some(({ roomNumber }) => roomNumber < 1 || roomNumber > rooms.length)) return { ok: false, code: "room_allocation_invalid" };
  const leads = new Set<string>();
  for (const [index, room] of rooms.entries()) {
    const inside = placed.filter(({ roomNumber }) => roomNumber === index + 1);
    const adults = inside.filter(({ isMinor }) => !isMinor);
    if (adults.length > room.adults || !fit(inside.filter(({ isMinor }) => isMinor), room)) return { ok: false, code: "traveller_party_mismatch" };
    const chosen = inside.filter(({ isLead }) => isLead);
    if (chosen.length > 1 || chosen.some(({ isMinor }) => isMinor)) return { ok: false, code: "room_lead_required" };
    // Nobody has to be asked about the only adult, or about the only room.
    const lead = chosen[0] ?? (adults.length === 1 || rooms.length === 1 ? adults[0] : undefined);
    if (!lead) return { ok: false, code: "room_lead_required" };
    leads.add(lead.travellerId);
  }
  return { ok: true, guests: placed.map((guest) => ({ ...guest, isLead: leads.has(guest.travellerId) })) };
}
