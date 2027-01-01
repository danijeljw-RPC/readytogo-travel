import { formatMoney } from "../lib/money.ts";
import { type Json, items, number, text } from "../suppliers/json.ts";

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
export function perksOf(rates: readonly Json[]): Perk[] {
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
      if (!known) found.set(key, { name, isGuaranteed: !conditional.test(name), rooms: isForRoom ? [index + 1] : [], value });
      else if (isForRoom && !known.rooms.includes(index + 1)) known.rooms.push(index + 1);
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

/** The names of accepted perks that a booking does not have. Empty when the supplier lists none of any kind, since it then says nothing. */
export const missingPerks = (accepted: readonly Perk[], booked: readonly string[] | null | undefined): string[] =>
  booked ? accepted.filter(({ name }) => !booked.includes(name)).map(({ name }) => name) : [];
