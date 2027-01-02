import { formatMoney } from "../lib/money.ts";
import { at, type Json, items, number, text } from "../suppliers/json.ts";

// What a hotel gives with a stay, such as breakfast or a late check-out. It is a benefit and never a discount: its value is in no price or total.

export interface Perk {
  /** As the supplier writes it. */
  name: string;
  /** Not when the hotel only does it if it can. */
  isGuaranteed: boolean;
  /** Which of several rooms it is for, counted from 1. Empty when it is for the whole stay, or when nobody says. */
  rooms: number[];
  /** What the supplier says that it is worth, in its own currency. */
  value: { amount: number; currency: string } | null;
}

const mostPerks = 20;
const conditional = /\b(if|when|where|upon|based on|subject to|depending on) (available|possible|availability)\b|\bsubject to\b|\b(up)?on request\b|\bspace[- ]available\b/i;
/** Scopes that the supplier documents for one room. Its pages disagree on the names. */
const roomLevels = new Set(["ROOM", "RATE", "ROOM_RATE"]);

/** The perks of a list of rates, one rate for each room. The supplier repeats with each room what is for the whole stay. */
export function perksOf(rates: readonly Json[], numbers = rates.map((_, index) => index + 1)): Perk[] {
  const found = new Map<string, Perk>();
  for (const [index, rate] of rates.entries()) {
    for (const perk of items(rate, "perks")) {
      // Full stops and semicolons part the conditions that a customer accepts.
      const name = (text(perk, "name") ?? "").replace(/[\s;]+/g, " ").replace(/\.(?=\s|$)/g, "").trim().slice(0, 150);
      if (!name) continue;
      const [amount, currency] = [number(perk, "amount"), text(perk, "currency")];
      const value = amount !== null && amount > 0 && currency && /^[A-Z]{3}$/.test(currency) ? { amount, currency } : null;
      const isForRoom = rates.length > 1 && roomLevels.has(text(perk, "level")?.toUpperCase() ?? "");
      const key = JSON.stringify([name, value, isForRoom]);
      const known = found.get(key);
      if (!known) found.set(key, { name, isGuaranteed: !conditional.test(name), rooms: isForRoom ? [numbers[index]!] : [], value });
      else if (isForRoom && !known.rooms.includes(numbers[index]!)) known.rooms.push(numbers[index]!);
    }
  }
  return [...found.values()].slice(0, mostPerks);
}

const perksStart = "Hotel perks: ";
/** The sentence that the customer accepts with the other conditions, so that a perk which is lost or changed asks them again. In a fixed order. */
export const perksSentence = (perks: readonly Perk[]): string => `${perksStart}${perks.map(({ name, rooms, value }) => {
  const details = [...(value ? [`${value.currency} ${formatMoney(value.amount)}`] : []), ...rooms.map((room) => `room ${room}`)];
  return details.length > 0 ? `${name} (${details.join(", ")})` : name;
}).sort().join("; ")}.`;
export const isPerksSentence = (sentence: string): boolean => sentence.startsWith(perksStart);

/** A perk of a booking, and the rooms that it is for as in `Perk`. */
export type BookedPerk = Pick<Perk, "name" | "rooms">;
/** The perks of a booking's rooms, each name once. Null unless every room has a list, since only a list says that there are none. */
export function bookedPerks(rooms: readonly Json[]): BookedPerk[] | null {
  const rates = rooms.map((room) => at(room, "rate") ?? room);
  if (rates.length === 0 || !rates.every((rate) => Array.isArray(at(rate, "perks")))) return null;
  // The rooms may come in another order than they were booked in.
  const numbers = rooms.map((room) => number(room, "occupancy_number"));
  const perks = perksOf(rates, new Set(numbers).size === rooms.length && !numbers.includes(null) ? numbers as number[] : undefined);
  return [...new Set(perks.map(({ name }) => name))].map((name) => {
    const same = perks.filter((perk) => perk.name === name);
    return { name, rooms: same.some(({ rooms }) => rooms.length === 0) ? [] : [...new Set(same.flatMap(({ rooms }) => rooms))].sort((a, b) => a - b) };
  });
}

/** The accepted perks that a booking does not have, for each room that misses them, so that two answers can be compared. Empty when the supplier says nothing about perks. */
export const missingPerks = (accepted: readonly Perk[], booked: readonly BookedPerk[] | null | undefined, roomCount: number): string[] => {
  if (!booked) return [];
  return accepted.flatMap(({ name, rooms }) => {
    const found = booked.find((perk) => perk.name === name);
    if (found?.rooms.length === 0) return [];
    // What was accepted for the whole stay is for each of its rooms.
    const wanted = rooms.length > 0 ? rooms : Array.from({ length: roomCount }, (_, index) => index + 1);
    return wanted.filter((room) => !found?.rooms.includes(room)).map((room) => `${name}, room ${room}`);
  });
};
