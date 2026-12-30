import type { Words } from "../lib/words.ts";
import { at, items, type Json, text } from "../suppliers/json.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";

/** How to find and reach a hotel, and what it says about itself. Any part may be missing. */
export interface HotelContent {
  name: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  /** On a 24-hour clock at the hotel. */
  checkInFrom: string | null;
  checkInUntil: string | null;
  checkOutBy: string | null;
  overview: string[];
  /** Deposits, fees and rules. */
  notes: string[];
  facilities: string[];
}

/** The languages Nuitee writes hotel details in. It refuses requests for any other. */
const supplierLanguages = new Set(["en", "ar", "de", "es", "it", "pt", "zh"]);

export const supplierLanguage = (locale: string): string => {
  const language = locale.split("-")[0]!;
  return supplierLanguages.has(language) ? language : "en";
};

/** Everything the supplier holds about a hotel, in the customer's language where it can. */
export const fetchHotel = async (client: LiteApiClient, hotelId: string, locale: string): Promise<Json> =>
  at(await client.getData(`data/hotel?hotelId=${encodeURIComponent(hotelId)}&language=${supplierLanguage(locale)}`, "hotel details", 10_000), "data");

const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", bull: "•" };
const character = (whole: string, code: string): string => {
  if (!code.startsWith("#")) return named[code.toLowerCase()] ?? whole;
  const point = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
  return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
};

/** The supplier writes in HTML. This keeps only its words, one paragraph to an entry. */
export const paragraphs = (written: string | null): string[] =>
  (written ?? "")
    .replace(/<(?:br|\/p|\/div|\/li|\/ul|\/h\d)\b[^>]*>/gi, "\n").replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, character)
    .split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);

/** "02:00 PM" as "14:00". */
export function clockTime(written: string | null): string | null {
  const [, hour, minute, half] = /^(\d{1,2}):(\d\d)(?::\d\d)?\s*([ap]m)?$/i.exec(written ?? "") ?? [];
  if (!hour || !minute || Number(hour) > (half ? 12 : 23) || Number(minute) > 59) return null;
  const onClock = half ? (Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0) : Number(hour);
  return `${String(onClock).padStart(2, "0")}:${minute}`;
}

function addressOf(hotel: Json, locale: string): string | null {
  const street = text(hotel, "address");
  const city = [text(hotel, "city"), text(hotel, "zip")].filter(Boolean).join(" ");
  const code = text(hotel, "country")?.toUpperCase() ?? "";
  const country = /^[A-Z]{2}$/.test(code) ? new Intl.DisplayNames([locale], { type: "region" }).of(code)! : code;
  return street && [street, city, country].filter(Boolean).join(", ");
}

/** Hotels and rooms list their pictures alike. The best one comes first. */
export const photosOf = (source: Json, name: string, most: number): string[] => {
  const all = items(source, name);
  const isMain = (photo: Json) => at(photo, "defaultImage") === true || at(photo, "mainPhoto") === true;
  return [...new Set([...all.filter(isMain), ...all.filter((photo) => !isMain(photo))].flatMap((photo) => text(photo, "url") ?? []))].slice(0, most);
};

/** Reads each detail from the first source that has it. */
export function hotelContent(words: Words, sources: readonly Json[], remarks: readonly (string | null)[] = []): HotelContent {
  const first = <T>(read: (source: Json) => T | null): T | null => {
    for (const source of sources) {
      const found = read(source);
      if (found !== null) return found;
    }
    return null;
  };
  const time = (name: string) => first((source) => clockTime(text(source, "checkinCheckoutTimes", name)));
  const instructions = (source: Json) => items(source, "checkinCheckoutTimes", "instructions").map((item) => (typeof item === "string" ? item : text(item, "instruction")));
  const facilities = sources.flatMap((source) => items(source, "facilities").flatMap((facility) => text(facility, "name") ?? []));
  return {
    name: first((source) => text(source, "name")),
    address: first((source) => addressOf(source, words.locale)),
    phone: first((source) => text(source, "phone")), email: first((source) => text(source, "email")),
    checkInFrom: time("checkin_start"), checkInUntil: time("checkin_end"), checkOutBy: time("checkout"),
    overview: paragraphs(first((source) => text(source, "hotelDescription"))),
    notes: [...new Set([
      ...remarks,
      ...sources.flatMap((source) => [
        ...instructions(source), text(source, "checkinCheckoutTimes", "special_instructions"), text(source, "hotelImportantInformation"),
      ]),
    ].flatMap(paragraphs))],
    facilities: [...new Set(facilities)],
  };
}
