import { describe as group, expect, it } from "vitest";
import { english, wordsIn } from "../src/lib/words.ts";
import { describe } from "../src/search/facts.ts";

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
    const ending = ["Fare: Comfort fare", "Baggage: Includes 1 x checked bag, 1 x cabin bag", "Conditions: Refundable, fees may apply | No changes"];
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
