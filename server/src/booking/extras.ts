import { z } from "zod";
import type { SelectedService } from "../search/facts.ts";
import { sha256Hex } from "../lib/ids.ts";
import { type PassengerType, passengerTypeOn } from "./party.ts";

// What can be added to a flight that is held: seats and bags. Suppliers list more, such as meals, lounges and help at the airport, but nothing says that those can really be bought,
// so they are only ever shown as something to ask for. We add no fee of our own, and nothing here is ever paid for by us.

export const extraCategories = ["seat", "bag", "meal", "lounge", "pet", "assistance", "other"] as const;
export type ExtraCategory = (typeof extraCategories)[number];
export interface ExtraSegment { key: string; origin: string; destination: string; /** With the airline's code. */ number: string; /** The local time there. */ departure: string }
export interface Seat { number: string; row: number; column: string; type: "Standard" | "ExtraLegroom" | "ExitRow"; position: "Window" | "Middle" | "Aisle" | null }
/** Without a weight, the airline does not say one. */
export interface Bag { type: "Checked" | "Cabin" | "Other"; pieces: number; weightKg: number | null; /** For one traveller on one flight, over all bags of this type. */ most: number | null }

/** One thing for one traveller on one flight. */
export interface Extra {
  /** Ours, and the same every time the supplier is asked. The supplier's own ID is another one each time, and customers never see it. */
  id: string;
  serviceId: string;
  category: ExtraCategory;
  /** What the supplier calls it. */
  name: string;
  segmentKey: string;
  kind: "Free" | "Prepaid" | "OnRequest";
  /** For one. Null on request. */
  amount: number | null;
  isAvailable: boolean;
  /** How many of it one traveller may have. */
  most: number;
  passengerTypes: PassengerType[];
  /** Nobody under 18, such as next to an emergency exit. */
  isAdultsOnly: boolean;
  seat: Seat | null;
  bag: Bag | null;
}
export interface OfferedExtras { segments: ExtraSegment[]; extras: Extra[] }

export const extraId = ({ segmentKey, category, name, seat, bag, passengerTypes }: Omit<Extra, "id">): string =>
  sha256Hex(JSON.stringify([segmentKey, category, seat?.number ?? [name, bag?.type, bag?.weightKg], passengerTypes])).slice(0, 20);

export const isSold = (category: ExtraCategory): category is "seat" | "bag" => category === "seat" || category === "bag";

export interface ChosenExtra { travellerId: string; extraId: string; quantity: number }
const mostChosen = 60;
export const extrasBody = z.strictObject({
  /** The price that the customer was looking at. */
  revisionNumber: z.int().positive(),
  /** All that should be on the booking, also what is on it already. */
  extras: z.array(z.strictObject({ travellerId: z.guid().toLowerCase(), extraId: z.string().min(1).max(64), quantity: z.int().min(1).max(20) })).max(mostChosen)
    .refine((extras) => new Set(extras.map(({ travellerId, extraId: id }) => `${travellerId} ${id}`)).size === extras.length),
});

/** Somebody who flies. */
export interface Flyer { travellerId: string; type: PassengerType; isMinor: boolean }
export const flyersOf = (passengers: readonly { travellerId?: string; dateOfBirth: string }[], travellers: readonly { travellerId: string; isMinor: boolean }[], travelDate: string): Flyer[] =>
  passengers.flatMap(({ travellerId, dateOfBirth }) => travellerId === undefined ? [] : [{
    travellerId, type: passengerTypeOn(dateOfBirth, travelDate), isMinor: travellers.find((traveller) => traveller.travellerId === travellerId)?.isMinor ?? true,
  }]);
export const mayHave = (extra: Pick<Extra, "passengerTypes" | "isAdultsOnly">, { type, isMinor }: Flyer): boolean => extra.passengerTypes.includes(type) && !(extra.isAdultsOnly && isMinor);

/** Finds what was chosen among what the supplier offers now, or says what is wrong with it. Prices are always the supplier's own of this moment. */
export function choose({ segments, extras }: OfferedExtras, flyers: readonly Flyer[], chosen: readonly ChosenExtra[], sold: ReadonlySet<ExtraCategory>):
  { ok: true; services: SelectedService[] } | { ok: false; code: "flight_services_invalid" | "flight_services_unavailable" } {
  const found: { extra: Extra; flyer: Flyer; quantity: number }[] = [];
  for (const { travellerId, extraId: id, quantity } of chosen) {
    const extra = extras.find((each) => each.id === id);
    const flyer = flyers.find((each) => each.travellerId === travellerId);
    if (!flyer) return { ok: false, code: "flight_services_invalid" };
    if (!extra || !extra.isAvailable || extra.amount === null || !sold.has(extra.category)) return { ok: false, code: "flight_services_unavailable" };
    if (!mayHave(extra, flyer) || quantity > extra.most) return { ok: false, code: "flight_services_invalid" };
    found.push({ extra, flyer, quantity });
  }
  const seats = found.flatMap(({ extra, flyer }) => extra.seat ? [{ place: `${extra.segmentKey} ${extra.seat.number}`, sitter: `${extra.segmentKey} ${flyer.travellerId}` }] : []);
  // Nobody has two seats on one flight, and no seat has two people.
  if (new Set(seats.map(({ place }) => place)).size < seats.length || new Set(seats.map(({ sitter }) => sitter)).size < seats.length) return { ok: false, code: "flight_services_invalid" };
  const isTooMany = found.some(({ extra: { bag, segmentKey }, flyer }) => bag?.most != null && found
    .filter((other) => other.flyer === flyer && other.extra.segmentKey === segmentKey && other.extra.bag?.type === bag.type)
    .reduce((sum, { extra, quantity }) => sum + quantity * extra.bag!.pieces, 0) > bag.most);
  if (isTooMany) return { ok: false, code: "flight_services_invalid" };
  return { ok: true, services: found.map(({ extra, flyer, quantity }) => selected(extra, segments, flyer.travellerId, quantity)) };
}

/** What is kept of an extra once it is part of the price. */
export const selected = (extra: Extra, segments: readonly ExtraSegment[], travellerId: string, quantity: number): SelectedService => {
  const segment = segments.find(({ key }) => key === extra.segmentKey);
  return {
    travellerId, extraId: extra.id, serviceId: extra.serviceId, quantity, category: extra.category, name: extra.name, seat: extra.seat?.number ?? null,
    amount: extra.amount ?? 0, origin: segment?.origin ?? null, destination: segment?.destination ?? null,
  };
};
