import { z } from "zod";
import { fromCents, toCents } from "../lib/money.ts";
import { Problem } from "../lib/problem.ts";
import { at, flag, items, type Json, localTime, number, text } from "../suppliers/json.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";
import { earliestToday, momentsOf, zonedStart } from "./experience-times.ts";
import { paragraphs } from "./hotel-content.ts";
import type { Point } from "./hotel-library.ts";
import { isCountry, isCurrency } from "./requests.ts";

// Tours and activities from Nuitée Experiences, up to the price of a time slot. Nothing is held or booked here.

const mostFound = 30;
const radiusKm = 25;
const mostPeople = 20;

const invalid = (code: string) => new Problem(400, code, "The search request is invalid.");
const market = { requestedCurrency: z.string(), pointOfSale: z.string() };
const checkMarket = ({ requestedCurrency, pointOfSale }: { requestedCurrency: string; pointOfSale: string }) => {
  if (!isCurrency(requestedCurrency)) throw invalid("invalid_currency");
  if (!isCountry(pointOfSale)) throw invalid("invalid_point_of_sale");
};

export const experienceSearchBody = z.strictObject({ destination: z.string(), destinationId: z.string().nullish(), from: z.iso.date(), to: z.iso.date(), ...market });
export type ExperienceSearch = z.output<typeof experienceSearchBody>;
export function checkExperienceSearch(search: ExperienceSearch, now: Date): ExperienceSearch {
  const destination = search.destination.trim();
  if (destination.length < 1 || destination.length > 120 || (search.destinationId != null && (search.destinationId.length < 1 || search.destinationId.length > 512))) throw invalid("invalid_destination");
  if (search.to < search.from || search.from < earliestToday(now)) throw invalid("invalid_experience_dates");
  checkMarket(search);
  return { ...search, destination };
}

export const experienceTimesBody = z.strictObject({
  date: z.iso.date(), participants: z.array(z.strictObject({ category: z.string().min(1).max(100), count: z.int().min(1).max(mostPeople) })).min(1).max(20), ...market,
});
export type ExperienceTimesRequest = z.output<typeof experienceTimesBody>;
export function checkTimesRequest(asked: ExperienceTimesRequest, now: Date): ExperienceTimesRequest {
  if (asked.date < earliestToday(now)) throw invalid("invalid_experience_dates");
  if (new Set(asked.participants.map(({ category }) => category)).size !== asked.participants.length) throw invalid("invalid_participants");
  checkMarket(asked);
  return asked;
}
export const checkExperienceId = (id: string): string => {
  if (!/^[1-9]\d{0,14}$/.test(id)) throw new Problem(404, "experience_not_found", "This experience is not available.");
  return id;
};

/** Nuitée writes in all of our languages but Vietnamese, for which it has English. */
const contentLanguage = (locale: string): string => {
  const language = locale.split("-")[0]!;
  return ["en", "zh", "ar", "es", "pt", "it", "de"].includes(language) ? language : "en";
};

export interface ExperiencePrice { amount: number; currency: string }
export interface ExperienceCard {
  experienceId: string; title: string; summary: string | null; photoUrl: string | null;
  /** Out of five. Null without ratings. */
  rating: number | null; ratingCount: number | null;
  /** In minutes, from the shortest to the longest. Null when the supplier does not say. */
  duration: { min: number; max: number } | null;
  /** The lowest, for one of its tickets. The price of a time is only known once people and a day are chosen. */
  fromPrice: ExperiencePrice | null;
}

const minutesIn: Record<string, number> = { minute: 1, minutes: 1, hour: 60, hours: 60, day: 1440, days: 1440 };
const minutes = (length: Json, value = "value", unit = "unit"): number | null => {
  const [size, each] = [number(length, value), minutesIn[text(length, unit)?.toLowerCase() ?? ""]];
  return size !== null && size > 0 && each ? Math.round(size * each) : null;
};
const priceOf = (amount: number | null, written: string | null, wanted: string): ExperiencePrice | null =>
  amount !== null && amount > 0 && written === wanted ? { amount: fromCents(toCents(amount)), currency: wanted } : null;
const secure = (address: string | null): string | null => (address && /^https:\/\//i.test(address) ? address : null);
const lines = (value: Json, name: string): string[] => items(value, name).flatMap((line) => (typeof line === "string" ? paragraphs(line) : []));

function cardOf(tour: Json, currency: string): ExperienceCard | null {
  const [id, title] = [text(tour, "id"), text(tour, "title")];
  if (!id || !title) return null;
  const lengths = items(tour, "durations").flatMap((length) => minutes(length) ?? []);
  const [rating, ratingCount] = [number(tour, "overallRating"), number(tour, "numberOfRatings")];
  const isRated = rating !== null && rating > 0 && rating <= 5 && ratingCount !== null && ratingCount > 0;
  return {
    experienceId: id, title, summary: paragraphs(text(tour, "description"))[0] ?? null, photoUrl: items(tour, "pictures").map((picture) => secure(text(picture, "url"))).find(Boolean) ?? null,
    rating: isRated ? rating : null, ratingCount: isRated ? ratingCount : null, duration: lengths.length > 0 ? { min: Math.min(...lengths), max: Math.max(...lengths) } : null,
    fromPrice: priceOf(number(tour, "price", "amount"), text(tour, "price", "currency"), currency),
  };
}

/** What can be done around a place on these days, in the supplier's own order. */
export async function searchExperiences(client: LiteApiClient, search: ExperienceSearch, centre: Point | null, locale: string): Promise<ExperienceCard[]> {
  const query = new URLSearchParams({
    language: contentLanguage(locale), currency: search.requestedCurrency,
    ...(centre ? { "location[latitude]": String(centre.latitude), "location[longitude]": String(centre.longitude), "location[radiusKm]": String(radiusKm) } : { textSearch: search.destination }),
    "dateRange[from]": search.from, "dateRange[to]": search.to, "sort[field]": "popularity", "pagination[limit]": String(mostFound),
  });
  return items(await client.getData(`experiences/tours?${query}`, "experience search"), "data", "tours").flatMap((tour) => cardOf(tour, search.requestedCurrency) ?? []);
}

/** A kind of ticket, such as for adults. */
export interface TicketCategory { category: string; name: string; minAge: number | null; maxAge: number | null; /** Somebody has to come along who can come alone. */ needsCompany: boolean }
export interface ExperiencePage extends Omit<ExperienceCard, "summary"> {
  description: string[]; photoUrls: string[]; highlights: string[]; included: string[]; excluded: string[]; itemsToBring: string[]; notAllowed: string[]; notSuitableFor: string[];
  goodToKnow: string[]; meetingPoint: string[];
  /** In the supplier's words. Null when it says nothing, and then it cannot be booked. */
  cancellation: string | null;
  minPeople: number; maxPeople: number; categories: TicketCategory[];
  dates: string[];
}
/** What of an experience matters for its times and price, and never leaves the server as it is. */
export interface ExperienceFile { page: ExperiencePage; country: string | null }

const inHtml = (tour: Json, name: string): string[] => paragraphs(text(tour, name));
const ageOf = (age: number | null): number | null => (age !== null && Number.isInteger(age) && age >= 0 && age <= 150 ? age : null);

/** Nothing here is a promise of ours, so what the supplier leaves open stays open. */
function cancellationOf(tour: Json): string | null {
  const policy = at(tour, "cancellationPolicy");
  const written = paragraphs(text(policy, "description")).join(" ");
  if (written) return /[.!?。؟]$/.test(written) ? written : `${written}.`;
  return flag(policy, "cancellable") === false ? "Non-refundable." : null;
}

/** An experience with the days on which it can be booked. */
export async function readExperience(client: LiteApiClient, id: string, currency: string, locale: string, now: Date): Promise<ExperienceFile> {
  const language = contentLanguage(locale);
  const [detail, availability] = await Promise.all([
    client.getData(`experiences/tours/${id}?${new URLSearchParams({ language, currency })}`, "experience details", 20_000),
    client.getData(`experiences/tours/${id}/availability?${new URLSearchParams({ language })}`, "experience dates", 20_000),
  ]);
  const [tour, open] = [at(detail, "data"), at(availability, "data")];
  const card = cardOf(tour, currency);
  if (!card) throw new Problem(404, "experience_not_found", "This experience is not available.");
  const { summary: _, ...shown } = card;
  const countries = [...new Set(items(tour, "locations").flatMap((place) => /^[A-Z]{2}$/.exec(text(place, "country")?.toUpperCase() ?? "")?.[0] ?? []))];
  const today = earliestToday(now);
  const [least, most] = [number(open, "participantsRange", "min"), number(open, "participantsRange", "max")];
  return {
    // A tour through several countries has no time that one of them would tell.
    country: countries.length === 1 ? countries[0]! : null,
    page: {
      ...shown, description: inHtml(tour, "description"), photoUrls: items(tour, "pictures").flatMap((picture) => secure(text(picture, "url")) ?? []).slice(0, 20),
      highlights: lines(tour, "highlights"), included: inHtml(tour, "included"), excluded: inHtml(tour, "excluded"), itemsToBring: lines(tour, "itemsToBring"), notAllowed: lines(tour, "notAllowedItems"),
      notSuitableFor: lines(tour, "notSuitableFor"), goodToKnow: inHtml(tour, "additionalInfo"), meetingPoint: inHtml(tour, "placeDetails"), cancellation: cancellationOf(tour),
      minPeople: Math.max(1, least ?? 1), maxPeople: Math.min(mostPeople, most ?? mostPeople),
      categories: items(open, "categories").flatMap((one) => {
        const category = text(one, "ticketCategory");
        return category ? [{ category, name: text(one, "name") ?? category, minAge: ageOf(number(one, "ageRange", "min")), maxAge: ageOf(number(one, "ageRange", "max")), needsCompany: flag(one, "independentlyBookable") === false }] : [];
      }),
      dates: [...new Set(items(open, "availableDates").flatMap((one) => /^\d{4}-\d\d-\d\d/.exec(text(one, "date") ?? "")?.[0] ?? []))].filter((date) => date >= today).sort(),
    },
  };
}

/** Whether these people may go together, as far as the supplier says. Otherwise the code of what is wrong. */
export function checkParticipants({ categories, minPeople, maxPeople }: ExperiencePage, asked: ExperienceTimesRequest["participants"]): string | null {
  const chosen = asked.map(({ category }) => categories.find((one) => one.category === category));
  if (chosen.some((one) => !one)) return "invalid_participants";
  const people = asked.reduce((sum, { count }) => sum + count, 0);
  if (people < minPeople) return "too_few_participants";
  if (people > maxPeople) return "too_many_participants";
  return chosen.every((one) => one!.needsCompany) ? "participants_need_company" : null;
}

/** Something that the supplier wants to know before it books. */
export interface BookingQuestion {
  questionId: string; /** Once for the booking, or for each person. */ scope: "booking" | "participant"; kind: "text" | "date" | "select"; label: string; isRequired: boolean;
  maxLength: number | null; choices: { label: string; value: string }[];
}
export interface ExperienceSlot {
  /** On a clock there. */
  startsAt: string;
  /** The same with the offset from UTC. Null when it is not certain which time zone that is. */
  startsAtZoned: string | null;
  isAvailable: boolean;
  /** For everybody together. Null when it is sold out. */
  price: ExperiencePrice | null;
}
export interface ExperienceOption { optionId: string; title: string; description: string[]; meetingPoint: string | null; duration: number | null; languages: string[]; questions: BookingQuestion[]; slots: ExperienceSlot[] }

/** Null when something has to be answered that we cannot ask for, such as a place to be picked up. */
function questionsOf(option: Json): BookingQuestion[] | null {
  const found: BookingQuestion[] = [];
  for (const field of items(option, "bookingQuestionSchema")) {
    const [questionId, scope, kind, label] = [text(field, "fieldId"), text(field, "scope"), text(field, "type"), text(field, "label")];
    const choices = items(field, "options").flatMap((choice) => {
      const [name, value] = [text(choice, "label"), text(choice, "value")];
      return name && value ? [{ label: name, value }] : [];
    });
    const isKnown = questionId && label && (scope === "booking" || scope === "participant") && (kind === "text" || kind === "date" || (kind === "select" && choices.length > 0));
    if (isKnown) found.push({ questionId, scope, kind, label, isRequired: flag(field, "required") !== false, maxLength: number(field, "maxLength"), choices });
    else if (flag(field, "required") !== false) return null;
  }
  return found;
}

/** When it starts and what it costs for these people on one day. Times that have passed are left out, and those that are sold out are marked. */
export async function findTimes(client: LiteApiClient, id: string, { country }: ExperienceFile, asked: ExperienceTimesRequest, locale: string, now: Date): Promise<ExperienceOption[]> {
  const currency = asked.requestedCurrency;
  const reply = await client.postData(`experiences/tours/${id}/booking-options`, {
    language: contentLanguage(locale), currency, date: asked.date, participants: Object.fromEntries(asked.participants.map(({ category, count }) => [category, count])),
  }, "experience times");
  return items(reply, "data", "options").flatMap((option): ExperienceOption[] => {
    const [optionId, questions] = [text(option, "optionId"), questionsOf(option)];
    if (!optionId || !questions) return [];
    const slots = items(option, "slots").flatMap((slot): ExperienceSlot[] => {
      const startsAt = localTime(slot, "dateTime");
      if (!startsAt || startsAt.slice(0, 10) !== asked.date || momentsOf(startsAt, country).latest <= now) return [];
      const totals = at(slot, "pricing", "totals");
      const price = flag(slot, "isAvailable") === true ? priceOf(number(totals, "net"), text(totals, "currency"), currency) : null;
      return [{ startsAt, startsAtZoned: zonedStart(startsAt, country), isAvailable: price !== null, price }];
    }).sort((a, b) => (a.startsAt < b.startsAt ? -1 : 1));
    return slots.length === 0 ? [] : [{
      optionId, title: text(option, "title") ?? "", description: inHtml(option, "description"), meetingPoint: paragraphs(text(option, "meetingPoint")).join(" ") || null,
      duration: minutes(option, "duration", "durationUnit"), languages: items(option, "language", "tourLanguage").flatMap((one) => (typeof one === "string" ? one : [])), questions, slots,
    }];
  });
}
