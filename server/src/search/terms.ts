import { formatDateTime, localTime } from "../lib/dates.ts";
import { formatMoney } from "../lib/money.ts";

// Search and the final price check share this wording, so an unchanged offer keeps its hash.

const deadline = (moment: Date, timeZone: string | null): string => {
  const local = localTime(moment, timeZone);
  return local ? `${formatDateTime(local)} local time at the hotel` : `${formatDateTime(moment.toISOString())} UTC`;
};

export function hotelTerms(
  refundable: boolean, freeUntil: Date | null, timeZone: string | null, board: string, payAtProperty: number, currency: string,
): string {
  const cancellation = !refundable ? "Non-refundable."
    : freeUntil ? `Free cancellation until ${deadline(freeUntil, timeZone)}.`
    : "Refundable under the property's cancellation policy.";
  const atProperty = payAtProperty > 0 ? ` ${currency} ${formatMoney(payAtProperty)} is payable at the property.` : "";
  return `${board}. ${cancellation}${atProperty}`;
}

const bagKinds = ["checked", "cabin", "personal", "other"] as const;
export interface Bag { kind: (typeof bagKinds)[number]; pieces: number; weightKg: number | null }
/** Whether a fare can be refunded or changed: null when the supplier does not say, and a null fee when it does not say what that costs. */
export interface FareRule { allowed: boolean | null; isFree: boolean; fee: { amount: number; currency: string } | null }
export interface FlightFare { name: string; bags: Bag[]; refund: FareRule; change: FareRule }

/** The most it can cost, as the supplier gives it. */
export const fareRule = (allowed: boolean | null, amount: number | null, currency: string | null): FareRule => ({
  allowed, isFree: allowed === true && amount === 0, fee: allowed && amount !== null && amount > 0 && currency ? { amount, currency } : null,
});

/** The same bags once each, with the checked ones first. */
export const listBags = (bags: Bag[]): Bag[] => [...new Map(bags.map((bag) => [JSON.stringify([bag.kind, bag.pieces, bag.weightKg]), bag])).values()]
  .sort((left, right) => bagKinds.indexOf(left.kind) - bagKinds.indexOf(right.kind));

const bagNames = { checked: "checked bag", cabin: "cabin bag", personal: "personal item", other: "bag" };
const bagText = ({ kind, pieces, weightKg }: Bag) => `${pieces} x ${bagNames[kind]}${weightKg === null ? "" : ` (${Number(weightKg.toFixed(1))} kg)`}`;
const feeText = ({ isFree, fee }: FareRule) =>
  isFree ? " with no fee" : fee ? `, fee up to ${fee.currency} ${formatMoney(fee.amount)}` : ", the airline sets any fee";

export function flightTerms({ name, bags, refund, change }: FlightFare): string {
  return [
    `${name} fare.`,
    bags.length > 0 ? `Includes ${bags.map(bagText).join(", ")}.` : "No baggage included.",
    refund.allowed === null ? "Refund rules set by the airline." : refund.allowed ? `Refundable${feeText(refund)}.` : "Non-refundable.",
    change.allowed === null ? "Change rules set by the airline." : change.allowed ? `Changes allowed${feeText(change)}.` : "No changes.",
  ].join(" ");
}

const termsSentence = new RegExp([
  String.raw`^(?<name>.+?) fare\.`, String.raw`(?:No baggage included|Includes (?<bags>.+?))\.`,
  String.raw`(?<refund>Refund rules set by the airline|Refundable.*?|Non-refundable)\.`, String.raw`(?<change>Change rules set by the airline|Changes allowed.*?|No changes)\.$`,
].join(" "));
const readRule = (sentence: string): FareRule => {
  const fee = /fee up to ([A-Z]{3}) ([\d.]+)$/.exec(sentence);
  return fareRule(sentence.includes("rules") ? null : !sentence.startsWith("No"), fee ? Number(fee[2]) : sentence.endsWith("with no fee") ? 0 : null, fee?.[1] ?? null);
};
/** What a supplier calls a bag, for bookings made while its own words were still kept. */
const kindOf = (name: string): Bag["kind"] => /personal|handbag|backpack/.test(name) ? "personal" : /cabin|carry/.test(name) ? "cabin" : /check|extra/.test(name) ? "checked" : "other";

/** The fare that a customer was shown, read from the terms they accept, so the two can never differ. Null when they are not a flight's. */
export function fareOf(terms: string): FlightFare | null {
  const found = termsSentence.exec(terms)?.groups;
  if (!found) return null;
  const bags = (found["bags"]?.split(", ") ?? []).flatMap((text): Bag[] => {
    const bag = /^(\d+) x (?:\d+ )?(.+?)(?: \(([\d.]+) kg\))?$/.exec(text);
    return bag ? [{ kind: kindOf(bag[2]!), pieces: Number(bag[1]), weightKg: bag[3] === undefined ? null : Number(bag[3]) }] : [];
  });
  return { name: found["name"]!, bags, refund: readRule(found["refund"]!), change: readRule(found["change"]!) };
}
