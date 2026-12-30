import { describe as group, expect, it } from "vitest";
import { english, wordsIn } from "../src/lib/words.ts";
import { describe } from "../src/search/facts.ts";
import { fareOf, type FlightFare, flightTerms } from "../src/search/terms.ts";

group("bookings saved before their details were kept apart", () => {
  const read = (detail: string, words = english) => {
    const { title, lines } = describe(words, null, detail);
    return [title, ...lines.map(({ label, values }) => `${label}: ${values.join(" | ")}`)];
  };

  it("shows a stay line by line", () => {
    expect(read("Harbour Hotel by IHG, Room, 1 Queen Bed, 1 Jan 2027 to 13 Jan 2027. Breakfast Included. Free cancellation until 30 Dec 2026 21:00 local time at the hotel. AUD 12.50 is payable at the property.")).toEqual([
      "Harbour Hotel by IHG", "Room: Room, 1 Queen Bed", "Check-in: 1 Jan 2027", "Check-out: 13 Jan 2027", "Meals: Breakfast Included",
      "Cancellation: Free cancellation until 30 Dec 2026 21:00 local time at the hotel", "At the property: AUD 12.50 is payable at the property"]);
  });

  it("shows flights line by line, there and back", () => {
    const terms = "Comfort fare. Includes 1 x checked bag, 1 x cabin bag. Refundable, fees may apply. No changes.";
    const ending = ["Fare: Comfort fare", "Baggage: 1 x checked bag | 1 x cabin bag", "Conditions: Refundable, fees may apply | No changes"];
    expect(read(`ZZ4742 ADL to MEL, 1 Jan 2027 00:00; ZZ4742 MEL to ADL, 13 Jan 2027 09:17. ${terms}`)).toEqual([
      "ADL – MEL", "Outbound flight: ADL – MEL | 1 Jan 2027 00:00 | ZZ4742", "Return flight: MEL – ADL | 13 Jan 2027 09:17 | ZZ4742", ...ending]);
    expect(read(`ZZ1 ADL to SYD, 1 Jan 2027 08:00; ZZ2 SYD to HBA, 1 Jan 2027 11:00. ${terms}`)).toEqual([
      "ADL – HBA", "Flight: ADL – SYD | 1 Jan 2027 08:00 | ZZ1 | SYD – HBA | 1 Jan 2027 11:00 | ZZ2", ...ending]);
  });

  it("uses the customer's language", () => {
    const [title, room, start] = read("Harbour Hotel, Queen, 1 Jan 2027 to 13 Jan 2027. Room Only. Non-refundable.", wordsIn("de"));
    expect([title, room]).toEqual(["Harbour Hotel", "Zimmer: Queen"]);
    expect(start).not.toContain("Jan 2027");
  });

  it("keeps the sentence when it is not one of ours", () => {
    for (const detail of ["Harbour Hotel, Queen room", "", "ZZ1 ADL to SYD, 1 Jan 2027 08:00. Cut sh"]) expect(describe(english, null, detail)).toEqual({ title: null, lines: [] });
  });
});

group("the fare of a flight", () => {
  const [unknown, no] = [{ allowed: null, isFree: false, fee: null }, { allowed: false, isFree: false, fee: null }];
  const fares: [string, FlightFare][] = [
    ["Saver fare. Includes 1 x checked bag (23.5 kg), 2 x cabin bag, 1 x personal item, 1 x bag. Refundable, fee up to AUD 1250.50. Changes allowed with no fee.", {
      name: "Saver", refund: { allowed: true, isFree: false, fee: { amount: 1250.5, currency: "AUD" } }, change: { allowed: true, isFree: true, fee: null },
      bags: [{ kind: "checked", pieces: 1, weightKg: 23.5 }, { kind: "cabin", pieces: 2, weightKg: null }, { kind: "personal", pieces: 1, weightKg: null }, { kind: "other", pieces: 1, weightKg: null }],
    }],
    ["Basic fare. No baggage included. Non-refundable. No changes.", { name: "Basic", bags: [], refund: no, change: no }],
    ["X fare. No baggage included. Refundable, the airline sets any fee. Changes allowed, the airline sets any fee.",
      { name: "X", bags: [], refund: { allowed: true, isFree: false, fee: null }, change: { allowed: true, isFree: false, fee: null } }],
    ["X fare. No baggage included. Refund rules set by the airline. Change rules set by the airline.", { name: "X", bags: [], refund: unknown, change: unknown }],
  ];

  it("reads back as it was written into the terms", () => {
    for (const [terms, fare] of fares) {
      expect(flightTerms(fare)).toBe(terms);
      expect(fareOf(terms)).toEqual(fare);
    }
  });

  it("reads the terms of bookings made before", () => {
    expect(fareOf("Flex fare. Includes 1 x 1 checked bag (23 kg), 1 x extra bag for pc (32 kg), 1 x cabin piece (7 kg), 1 x carry on hand baggage. Refundable, fees may apply. No changes.")).toEqual({
      name: "Flex", refund: { allowed: true, isFree: false, fee: null }, change: { allowed: false, isFree: false, fee: null },
      bags: [{ kind: "checked", pieces: 1, weightKg: 23 }, { kind: "checked", pieces: 1, weightKg: 32 }, { kind: "cabin", pieces: 1, weightKg: 7 }, { kind: "cabin", pieces: 1, weightKg: null }],
    });
    for (const terms of ["", "Room Only. Non-refundable.", "Flex fare. Cut sh"]) expect(fareOf(terms)).toBeNull();
  });

  it("lists each bag by itself", () => {
    const segment = { origin: "SYD", destination: "MEL", departure: "2027-02-07T20:00:00+11:00", arrival: "2027-02-07T21:30:00+11:00", marketingCarrier: "ZZ", operatingCarrier: "ZZ", flightNumber: "12" };
    const lines = (words: typeof english, terms: string) => describe(words, { product: "Flight", carrier: "Duffel Airways", ways: [[segment]], terms }).lines.slice(1);
    expect(lines(english, fares[0]![0]).map(({ values }) => values)).toEqual([
      ["Saver fare"], ["1 x checked bag (23.5 kg)", "2 x cabin bag", "1 x personal item", "1 x bag"], ["Refundable, fee up to AUD 1250.50", "Changes allowed with no fee"]]);
    expect(lines(english, fares[1]![0])[1]!.values).toEqual(["No baggage included"]);
    expect(lines(wordsIn("de"), fares[0]![0])[2]!.values).toEqual(["Erstattbar, Gebühr bis zu AUD 1.250,50", "Umbuchung ohne Gebühr"]);
  });
});
