import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { locales } from "../src/consumer/rules.ts";
import { bookingConfirmedEmail, bookingPendingEmail, refundNoneEmail } from "../src/email/bookings.ts";
import { renderHtml, renderText } from "../src/email/layout.ts";
import { supportEmail } from "../src/email/messages.ts";
import { languages, translations } from "../src/lib/translations.ts";
import { keyOf, localDetail, wordsFor, wordsIn } from "../src/lib/words.ts";
import { describeFlight, splitLegs } from "../src/search/flights.ts";
import { fareOf, type FlightFare, flightTerms, type HotelConditions, hotelTerms } from "../src/search/terms.ts";

const sources = readdirSync(`${import.meta.dirname}/../src`, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".ts"));
const used = new Set(sources.flatMap((path) =>
  [...readFileSync(`${import.meta.dirname}/../src/${path}`, "utf8").matchAll(/(?<![\w`])t`([^`]+)`/g)]
    .map(([, text]) => keyOf(text!.split(/\$\{[^}]+\}/)))));

const terms = (name: string, bags: FlightFare["bags"], refund: boolean | null, change: boolean | null) =>
  flightTerms({ name, bags, refund: { allowed: refund, isFree: false, fee: null }, change: { allowed: change, isFree: false, fee: null } });
const stayTerms = (given: Partial<HotelConditions>): HotelConditions => ({ refundable: true, freeUntil: null, steps: [], board: "Room Only", payAtProperty: 0, deposit: 0, ...given });
const [checked, cabin] = [{ kind: "checked" as const, pieces: 1, weightKg: null }, { kind: "cabin" as const, pieces: 2, weightKg: null }];
const booked = {
  product: "Flight" as const, amount: 1284.6, currency: "AUD", paymentStatus: "Captured", isCollected: true, travellers: ["Sam Taylor"], refundPaid: null, hasArrivalNotes: false, trip: null,
  detail: `ZZ437 SYD to MEL, 11 Feb 2027 14:00. ${terms("Saver", [checked, cabin], true, false)}`,
};

describe("customers' languages", () => {
  it("have every sentence we use, and none we do not", () => {
    const keys = Object.keys(translations);
    expect([...used].filter((key) => !keys.includes(key))).toEqual([]);
    expect(keys.filter((key) => !used.has(key))).toEqual([]);
    expect(languages).toEqual(locales.slice(1).map(({ code }) => code));
    for (const [key, texts] of Object.entries(translations)) {
      expect(texts, key).toHaveLength(languages.length);
      for (const text of texts) expect(text.match(/\{\d\}/g)?.toSorted() ?? [], text).toEqual(key.match(/\{\d\}/g)?.toSorted() ?? []);
    }
  });

  it("name a payout in emails as the app does, and never as cash or as something redeemed", () => {
    const texts = Object.entries(translations).filter(([key]) => /payout|paid out/.test(key));
    expect(texts).toHaveLength(9);
    for (const [key, all] of texts) expect(all.join("\n"), key).not.toMatch(/现金|兑现|兑换|نقد|chi trả|cobr|resgat|riscatt|efectivo|dinheiro|contanti|tiền mặt/i);
    // "Not yet" would promise one.
    expect(translations["No money was paid out, and your points are back in your balance."]![languages.indexOf("vi")]).toMatch(/^Không có khoản tiền nào /);
  });

  it("are used in emails, with their own dates and amounts", () => {
    const email = bookingConfirmedEmail("a@b.co", booked, wordsIn("de"));
    const text = renderText(email);
    expect(email.subject).toBe("Deine Buchung ist bestätigt");
    expect(text).toContain("Die Fluglinie hat deine Buchung bestätigt.");
    expect(text).toContain("AUD 1.284,60");
    expect(text).toContain("SYD – MEL, 11. Feb. 2027 14:00");
    expect(renderHtml(email)).toContain('<html lang="de" dir="ltr">');
    expect(renderHtml(bookingPendingEmail("a@b.co", booked, wordsIn("ar")))).toContain('<html lang="ar" dir="rtl">');
    const reply = { dedupeKey: "k", recipientEmail: "a@b.co", template: "SupportTicketMessageAdded" as const,
      payload: { contactName: "Sam", ticketId: "t", category: "General", isFromSupport: true } };
    expect(supportEmail({ ...reply, locale: "it" }, "https://api.example.com").subject).toBe("Abbiamo risposto alla tua richiesta");
  });

  it("say in every language that nothing comes back, neither money nor points", () => {
    for (const language of languages) {
      const [money, both] = [false, true].map((arePointsKept) => refundNoneEmail("a@b.co", booked, { arePointsKept }, wordsIn(language)));
      expect([money!.paragraphs!.length, both!.paragraphs!.length], language).toEqual([1, 2]);
      expect([both!.subject, ...both!.paragraphs!].join(" "), language).not.toMatch(/You will|We have|The points/);
    }
  });

  it("explain the conditions, and leave English as it was accepted", () => {
    const stay = `Harbour Hotel, Queen Room, 7 Feb 2027 to 9 Feb 2027. ${
      hotelTerms(stayTerms({ freeUntil: new Date("2027-02-05T10:00:00Z"), payAtProperty: 20.09 }), "Australia/Sydney", "AUD")}`;
    expect(localDetail(wordsIn("en-AU"), stay)).toBe(stay);
    expect(localDetail(wordsIn("es"), stay)).toBe(
      "Harbour Hotel, Queen Room, 7 feb 2027 – 9 feb 2027. Solo alojamiento. "
      + "Cancelación gratuita hasta el 5 feb 2027 21:00, hora local del hotel. AUD 20,09 se pagan en el alojamiento.");
    expect(localDetail(wordsIn("de"), booked.detail)).toBe(
      "ZZ437 SYD – MEL, 11. Feb. 2027 14:00. Tarif Saver. Enthält 1 × Aufgabegepäck, 2 × Handgepäck. Erstattbar, Gebühr legt die Fluglinie fest. Keine Umbuchung.");
    // Without the marks around it, the day would be drawn as part of the hotel's Latin name.
    expect(localDetail(wordsIn("ar"), stay)).toContain("Queen Room, \u20687 فبراير 2027\u2069 – \u20689 فبراير 2027\u2069.");
    // Emails list the conditions on their own.
    expect(localDetail(wordsIn("it"), "Basic fare. No changes.")).toBe("Tariffa Basic. Nessuna modifica.");
    expect(localDetail(wordsIn("it"), "Room Only. Non-refundable.")).toBe("Solo pernottamento. Non rimborsabile.");
    // Every phrase we can write is known, so none is left in English.
    for (const conditions of [
      hotelTerms(stayTerms({ refundable: false, board: "Breakfast Included" }), null, "AUD"), hotelTerms(stayTerms({}), null, "AUD"),
      ...[null, "Australia/Sydney"].map((timeZone) => hotelTerms(stayTerms({ freeUntil: new Date("2027-02-05T10:00:00Z"), steps: [{ from: new Date("2027-02-05T10:00:00Z"), amount: 120 }, { from: new Date("2027-02-06T10:00:00Z"), amount: 1240.5 }], deposit: 50 }), timeZone, "AUD")),
      terms("X", [], null, null), terms("X", [{ ...checked, weightKg: 23.5 }, { ...cabin, weightKg: 7 }], false, true), terms("X", [], true, true),
      flightTerms({ ...fareOf(terms("X", [{ ...checked, kind: "personal" }, { ...checked, kind: "other" }], true, true))!,
        refund: { allowed: true, isFree: false, fee: { amount: 50, currency: "AUD" } }, change: { allowed: true, isFree: true, fee: null } }),
      flightTerms({ name: "X", bags: [], refund: { allowed: true, isFree: true, fee: null }, change: { allowed: true, isFree: false, fee: { amount: 50, currency: "AUD" } } }),
      "X fare. No baggage included. Refundable, fees may apply. Changes allowed, fees may apply.",
    ]) {
      expect(localDetail(wordsIn("zh-Hans"), `A, 7 Feb 2027 14:00. ${conditions}`).replace(/\b(kg|UTC|X|A|Feb|AUD)\b/g, "")).not.toMatch(/[a-z]{2}/i);
    }
  });

  it("describe both ways of a return flight", () => {
    const hop = (origin: string, destination: string, departure: string, arrival: string) =>
      ({ origin, destination, departure, arrival, marketingCarrier: "ZZ", operatingCarrier: "ZZ", flightNumber: "12" });
    const out = [hop("SYD", "MEL", "2027-02-07T20:00:00+11:00", "2027-02-07T21:30:00+11:00"), hop("MEL", "HBA", "2027-02-08T06:00:00+11:00", "2027-02-08T07:15:00+11:00")];
    const back = hop("HBA", "SYD", "2027-02-09T18:00:00+11:00", "2027-02-09T19:50:00+11:00");
    const basic = terms("Basic", [], false, false);
    expect(describeFlight([out], basic)).toBe(`ZZ12 SYD to HBA, 7 Feb 2027 20:00. ${basic}`);
    const both = describeFlight([out, [back]], basic);
    expect(both).toBe(`ZZ12 SYD to HBA, 7 Feb 2027 20:00; ZZ12 HBA to SYD, 9 Feb 2027 18:00. ${basic}`);
    expect(localDetail(wordsIn("de"), both)).toBe(
      "ZZ12 SYD – HBA, 7. Feb. 2027 20:00; ZZ12 HBA – SYD, 9. Feb. 2027 18:00. Tarif Basic. Kein Gepäck enthalten. Nicht erstattbar. Keine Umbuchung.");
    expect(bookingPendingEmail("a@b.co", { ...booked, detail: both }).facts![0]!.value).toEqual(["ZZ12 SYD to HBA, 7 Feb 2027 20:00; ZZ12 HBA to SYD, 9 Feb 2027 18:00"]);
  });

  it("find where each leg of a flight ends", () => {
    const hop = (route: string, departure: string, arrival: string) => ({
      origin: route.slice(0, 3), destination: route.slice(4), departure: `${departure}:00Z`, arrival: `${arrival}:00Z`, marketingCarrier: "ZZ", operatingCarrier: "ZZ", flightNumber: "1" });
    const legs = (...asked: string[]) => asked.map((leg) => ({ origin: leg.slice(0, 3), destination: leg.slice(4, 7), departureDate: leg.slice(8) }));
    const split = (segments: ReturnType<typeof hop>[], asked: ReturnType<typeof legs>) => splitLegs(segments, asked).map((way) => way.map(({ origin, destination }) => `${origin}-${destination}`));
    const [a, b, c] = [hop("SYD-SIN", "2027-02-11T08:00", "2027-02-11T14:00"), hop("SIN-BKK", "2027-02-12T12:00", "2027-02-12T14:00"), hop("BKK-SYD", "2027-02-13T06:00", "2027-02-13T15:00")];
    expect(split([a, b, c], legs("SYD-BKK 2027-02-11", "BKK-SYD 2027-02-13"))).toEqual([["SYD-SIN", "SIN-BKK"], ["BKK-SYD"]]);
    // Another airport in the same city, so only the date tells.
    expect(split([a, b, hop("DMK-SYD", "2027-02-13T06:00", "2027-02-13T15:00")], legs("SYD-XXX 2027-02-11", "XXX-SYD 2027-02-13"))).toEqual([["SYD-SIN", "SIN-BKK"], ["DMK-SYD"]]);
    expect(split([a, b], legs("SYD-BKK 2027-02-11"))).toEqual([["SYD-SIN", "SIN-BKK"]]);
    expect(split([a, b, c], legs("SYD-SIN 2027-02-11", "SIN-BKK 2027-02-12", "BKK-SYD 2027-02-13"))).toEqual([["SYD-SIN"], ["SIN-BKK"], ["BKK-SYD"]]);
    expect(split([a], legs("SYD-SIN 2027-02-11", "SIN-SYD 2027-02-12"))).toEqual([["SYD-SIN"]]);
  });

  it("follow what a browser asks for", () => {
    const localeOf = (value?: string) => wordsFor(new Headers(value ? { "accept-language": value } : {})).locale;
    expect(localeOf("fr-FR, de-CH;q=0.8, en;q=0.5")).toBe("de");
    expect(localeOf("zh-TW, vi;q=0.8")).toBe("vi");
    expect(localeOf("zh-CN")).toBe("zh-Hans");
    expect(localeOf("fr")).toBe("en-AU");
    expect(localeOf()).toBe("en-AU");
  });
});
