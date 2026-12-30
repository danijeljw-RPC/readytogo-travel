import { describe, expect, it } from "vitest";
import { english, wordsIn } from "../src/lib/words.ts";
import { clockTime, fetchHotel, hotelContent, paragraphs } from "../src/search/hotel-content.ts";
import type { LiteApiClient } from "../src/suppliers/liteapi.ts";

describe("what a hotel says about itself", () => {
  it("keeps the words of its HTML", () => {
    expect(paragraphs("<p>Tom &amp; Jo&#39;s<br/>5 < 6&nbsp;km</p><script src=x>a</script>&bogus; &#x1F600;&#99999999;")).toEqual(["Tom & Jo's", "5 < 6 km", "a&bogus; 😀&#99999999;"]);
    expect([paragraphs(null), paragraphs("<br/> <br/>")]).toEqual([[], []]);
  });

  it("reads the hotel's clock", () => {
    expect(["02:00 PM", "12:00 AM", "12:30 pm", "14:00", "9:05", "15:00:00", "25:00", "13:00 PM", "noon", null].map(clockTime))
      .toEqual(["14:00", "00:00", "12:30", "14:00", "09:05", "15:00", null, null, null, null]);
  });

  it("leaves out what is missing", () => {
    expect(hotelContent(english, [undefined, { name: "Inn", address: "", phone: "", hotelDescription: null, facilities: null, country: "Narnia" }])).toEqual({
      name: "Inn", address: null, phone: null, email: null, checkInFrom: null, checkInUntil: null, checkOutBy: null, overview: [], notes: [], facilities: [] });
    expect(hotelContent(english, [{ address: "1 Quay St" }]).address).toBe("1 Quay St");
  });

  it("keeps what to do on arrival, however it is listed", () => {
    const times = { instructions: [{ instruction: "Call reception first.<br>Ring the bell." }, "Bring photo ID.", {}, null], special_instructions: "Front desk shuts at 22:00." };
    expect(hotelContent(english, [{ checkinCheckoutTimes: times }]).notes).toEqual(["Call reception first.", "Ring the bell.", "Bring photo ID.", "Front desk shuts at 22:00."]);
  });

  it("asks in the customer's language, or in English where the supplier has none", async () => {
    const asked: string[] = [];
    const client = { getData: async (path: string) => { asked.push(new URL(path, "https://x").searchParams.get("language")!); return {}; } } as unknown as LiteApiClient;
    for (const locale of ["en-AU", "zh-Hans", "pt-BR", "vi"]) await fetchHotel(client, "lp1", locale);
    expect(asked).toEqual(["en", "zh", "pt", "en"]);
    expect(hotelContent(wordsIn("de"), [{ address: "Kai 1", city: "Wien", country: "at" }]).address).toBe("Kai 1, Wien, Österreich");
  });
});
