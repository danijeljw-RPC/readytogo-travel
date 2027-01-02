import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { momentsOf, zonedStart } from "../src/search/experience-times.ts";
import { openQuestions } from "../src/search/launch.ts";
import { requireApprovedRead, requireCustomerFunded } from "../src/suppliers/payment-policy.ts";
import { useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { described, expectSchema } from "./openapi.ts";

(["info", "warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const [search, details, dates, options] = ["GET /v3.0/experiences/tours", "GET /v3.0/experiences/tours/903304", "GET /v3.0/experiences/tours/903304/availability", "POST /v3.0/experiences/tours/903304/booking-options"];
const tour = {
  id: 903304, title: "Morning tour", description: "<p>A guided tour.</p><p>With a view.</p>", pictures: [{ url: "http://cdn.example.com/0.jpg" }, { url: "https://cdn.example.com/1.jpg" }],
  overallRating: 4.7, numberOfRatings: 1523, durations: [{ value: 2, unit: "hours" }, { value: 90, unit: "minutes" }], price: { amount: 45.5, currency: "AUD" }, highlights: ["Skip the line"], included: "Ticket<br>Guide",
  excluded: "Lunch", itemsToBring: ["Comfortable shoes"], notAllowedItems: ["Large bags"], notSuitableFor: ["Wheelchair users"], additionalInfo: "Runs in the rain.", placeDetails: "Meet at the main entrance.",
  cancellationPolicy: { cancellable: true, description: "Free cancellation up to 24 hours before the experience starts" }, locations: [{ name: "Paris", country: "FR" }],
};
const open = {
  participantsRange: { min: 1, max: 6 }, availableDates: [{ date: "2026-12-26" }, { date: "2027-02-12" }, { date: "2027-02-11", hasDeal: true }, { date: "2027-02-11" }],
  categories: [{ ticketCategory: "adult", name: "Adult", ageRange: { min: 18, max: 99 }, independentlyBookable: true }, { ticketCategory: "child", name: "Child", ageRange: { min: 4, max: 17 }, independentlyBookable: false }, { ticketCategory: "student" }],
};
const slot = (dateTime: string, net: number | null, more = {}) => ({ dateTime, isAvailable: net !== null, vacancies: 3, ...(net === null ? { unavailabilityReason: "not_enough_spots" } : { pricing: { totals: { net, commission: 7.5, currency: "AUD" } } }), ...more });
const question = (fieldId: string, type: string, more = {}) => ({ fieldId, scope: "booking", type, label: fieldId, required: true, ...more });
const option = (slots: object[], more = {}) => ({ optionId: 1416025, title: "In English", bookingQuestionSchema: [], slots, price: { amount: 1, currency: "AUD" }, ...more });

describe("tours and activities", () => {
  const database = useDatabase();
  let app: ReturnType<typeof startJourney>;
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'Experiences', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  const find = (change = {}) => app.send("POST", "/search/experiences", { destination: "Paris", from: "2027-02-11", to: "2027-02-13", requestedCurrency: "AUD", pointOfSale: "AU", ...change });
  const look = (id = "903304") => app.send("GET", `/search/experiences/${id}?currency=AUD`);
  const times = (change = {}, id = "903304") => app.send("POST", `/search/experiences/${id}/times`, { date: "2027-02-11", participants: [{ category: "adult", count: 2 }, { category: "child", count: 1 }], requestedCurrency: "AUD", pointOfSale: "AU", ...change });
  const offer = (...found: object[]) => app.supplier.reply(options!, { data: { tourId: 903304, date: "2027-02-11", currency: "AUD", options: found } });
  const schemaOf = (method: string, path: string) => described(method, path).responses["200"]!.content!["application/json"]!.schema;
  beforeEach(async () => {
    await database.db.run("truncate booking.supplier_usage, booking.place_centres");
    await turn(true);
    app = startJourney(database.db);
    app.supplier.reply(search!, { data: { tours: [tour, { id: 2, title: "Bare", price: { amount: 10, currency: "EUR" }, numberOfRatings: 0, overallRating: 0 }, { id: 3 }] } });
    app.supplier.reply(details!, { data: tour });
    app.supplier.reply(dates!, { data: open });
  });

  it("are found around the chosen place, or by its name", async () => {
    app.supplier.reply("GET /v3.0/data/hotels", { place: { location: { latitude: 48.85, longitude: 2.35 }, types: ["locality"] } });
    const { status, body } = await find({ destinationId: "place-1" });
    expect(status).toBe(200);
    expect(Object.fromEntries(new URL(app.supplier.last(search!).url).searchParams)).toEqual({
      language: "en", currency: "AUD", "location[latitude]": "48.85", "location[longitude]": "2.35", "location[radiusKm]": "25", "dateRange[from]": "2027-02-11", "dateRange[to]": "2027-02-13",
      "sort[field]": "popularity", "pagination[limit]": "30" });
    const bare = { experienceId: "2", title: "Bare", summary: null, photoUrl: null, rating: null, ratingCount: null, duration: null, fromPrice: null };
    expect(body.experiences).toEqual([{
      experienceId: "903304", title: "Morning tour", summary: "A guided tour.", photoUrl: "https://cdn.example.com/1.jpg", rating: 4.7, ratingCount: 1523, duration: { min: 90, max: 120 }, fromPrice: { amount: 45.5, currency: "AUD" },
    }, bare]);
    expectSchema(schemaOf("POST", "/search/experiences"), [body], "experiences");
    await find();
    const byName = new URL(app.supplier.last(search!).url).searchParams;
    expect([byName.get("textSearch"), byName.has("location[latitude]")]).toEqual(["Paris", false]);
    expect(await database.db.query("select count::float8 as count from booking.supplier_usage where kind = 'ExperienceSearch'")).toEqual([{ count: 2 }]);
  });

  it("show what the supplier says, and the days that are left", async () => {
    const { body } = await look();
    expect(body).toMatchObject({
      description: ["A guided tour.", "With a view."], photoUrls: ["https://cdn.example.com/1.jpg"], included: ["Ticket", "Guide"], meetingPoint: ["Meet at the main entrance."], minPeople: 1, maxPeople: 6,
      cancellation: "Free cancellation up to 24 hours before the experience starts.", dates: ["2027-02-11", "2027-02-12"],
      categories: [{ category: "adult", name: "Adult", minAge: 18, maxAge: 99, needsCompany: false }, { category: "child", name: "Child", minAge: 4, maxAge: 17, needsCompany: true }, { category: "student", name: "student", minAge: null, maxAge: null, needsCompany: false }] });
    app.supplier.reply(details!, { data: { id: 903304, title: "Bare", cancellationPolicy: {} } });
    const bare = (await look()).body;
    expect(bare.cancellation).toBeNull();
    expectSchema(schemaOf("GET", "/search/experiences/{id}"), [body, bare], "experience");
    app.supplier.reply(details!, { data: { id: 903304, title: "Strict", cancellationPolicy: { cancellable: false } } });
    expect((await look()).body.cancellation).toBe("Non-refundable.");
  });

  it("have the price of each time for these people, and mark what is sold out", async () => {
    offer(option([slot("2027-02-11T14:00:00", null), slot("2027-02-11T09:30:00", 101.25), slot("2027-02-12T09:30:00", 5), slot("2027-02-11T16:00", 90, { pricing: { totals: { net: 90, currency: "EUR" } } })], {
      description: "With a guide", meetingPoint: "Gate 2", duration: 2, durationUnit: "hours", language: { tourLanguage: ["en"] },
      bookingQuestionSchema: [question("name", "text", { scope: "participant", maxLength: 50 }), question("born", "date"), question("size", "select", { options: [{ label: "Small", value: "S" }] }), question("hotel", "pickup_location", { required: false })],
    }), option([slot("2027-02-11T10:00:00", 80)], { optionId: 7, title: "With pick-up", bookingQuestionSchema: [question("hotel", "pickup_location")] }), option([], { optionId: 8 }));
    const { status, body } = await times();
    expect(status).toBe(200);
    expect(app.supplier.last(options!).body).toEqual({ language: "en", currency: "AUD", date: "2027-02-11", participants: { adult: 2, child: 1 } });
    expect(body.options).toHaveLength(1);
    expect(body.options[0]).toMatchObject({ optionId: "1416025", duration: 120, questions: [{ questionId: "name", scope: "participant", kind: "text", maxLength: 50 }, { questionId: "born" }, { questionId: "size", choices: [{ label: "Small", value: "S" }] }] });
    expect(body.options[0].slots).toEqual([
      { startsAt: "2027-02-11T09:30:00", startsAtZoned: "2027-02-11T09:30:00+01:00", isAvailable: true, price: { amount: 101.25, currency: "AUD" }, offerId: expect.stringMatching(/^off_/) },
      { startsAt: "2027-02-11T14:00:00", startsAtZoned: "2027-02-11T14:00:00+01:00", isAvailable: false, price: null, offerId: null }, { startsAt: "2027-02-11T16:00:00", startsAtZoned: "2027-02-11T16:00:00+01:00", isAvailable: false, price: null, offerId: null }]);
    expect(JSON.stringify(body)).not.toMatch(/commission|7\.5/);
    app.supplier.reply(details!, { data: { ...tour, locations: [{ country: "AU" }] } });
    offer(option([slot("2027-02-11T09:30:00", 50)], { title: undefined }));
    const other = (await times()).body;
    expect(other.options[0].slots[0].startsAtZoned).toBeNull();
    expectSchema(schemaOf("POST", "/search/experiences/{id}/times"), [body, other], "times");
  });

  it("are for people who may go together", async () => {
    offer(option([slot("2027-02-11T09:30:00", 50)]));
    const ask = async (...participants: [string, number][]) => (await times({ participants: participants.map(([category, count]) => ({ category, count })) })).body.code;
    expect([await ask(["senior", 1]), await ask(["adult", 7]), await ask(["adult", 5], ["child", 2]), await ask(["child", 2]), await ask(["adult", 1], ["adult", 1]), await ask(["adult", 1], ["child", 2])])
      .toEqual(["invalid_participants", "too_many_participants", "too_many_participants", "participants_need_company", "invalid_participants", undefined]);
    app.supplier.reply(dates!, { data: { ...open, participantsRange: { min: 2, max: 6 } } });
    expect(await ask(["adult", 1])).toBe("too_few_participants");
    expect((await times({ participants: [] })).status).toBe(400);
    expect(app.supplier.count(options!)).toBe(1);
  });

  it("go by the clock of the country, and leave out only what has passed everywhere in it", async () => {
    // 08:00 UTC on 28 December: 09:00 in Paris, and between 15:00 and 19:30 in Australia.
    const today = (country: string | null, ...at: string[]) => {
      app.supplier.reply(details!, { data: { ...tour, locations: country ? [{ country }] : [{ country: "FR" }, { country: "GB" }] } });
      offer(option(at.map((clock) => slot(`2026-12-28T${clock}:00`, 50))));
      return times({ date: "2026-12-28" }).then(({ body }) => body.options.flatMap(({ slots }: any) => slots.map(({ startsAt }: any) => startsAt.slice(11, 16))));
    };
    expect(await today("FR", "08:59", "09:00", "09:01")).toEqual(["09:01"]);
    expect(await today("AU", "15:59", "16:01", "19:31")).toEqual(["16:01", "19:31"]);
    expect(await today(null, "00:01")).toEqual(["00:01"]);
    // Yesterday for us can still be today there, and the day before never is.
    app.advance(3 * 60 + 59 - 11 * 60);
    expect((await times({ date: "2026-12-27" })).status).toBe(200);
    expect((await find({ from: "2026-12-26" })).body.code).toBe("invalid_experience_dates");
  });

  it("start at one moment where a country has one time, also across its clock changes", () => {
    expect([zonedStart("2027-03-28T01:30:00", "FR"), zonedStart("2027-03-28T03:30:00", "FR"), zonedStart("2027-02-11T09:00:00", "AU"), zonedStart("2027-02-11T09:00:00", null), zonedStart("2027-02-11T09:00:00", "ZZ")])
      .toEqual(["2027-03-28T01:30:00+01:00", "2027-03-28T03:30:00+02:00", null, null, null]);
    // In the hour that comes twice, nobody can tell which one is meant.
    expect([zonedStart("2027-10-31T01:59:00", "FR"), zonedStart("2027-10-31T02:30:00", "FR"), zonedStart("2027-10-31T03:00:00", "FR")]).toEqual(["2027-10-31T01:59:00+02:00", null, "2027-10-31T03:00:00+01:00"]);
    expect(Object.values(momentsOf("2027-10-31T02:30:00", "FR")).map((moment) => moment.toISOString())).toEqual(["2027-10-31T00:30:00.000Z", "2027-10-31T01:30:00.000Z"]);
    expect(Object.values(momentsOf("2027-02-11T09:00:00", null)).map((moment) => moment.toISOString())).toEqual(["2027-02-10T19:00:00.000Z", "2027-02-11T21:00:00.000Z"]);
  });

  it("are refused with a reason when the supplier has none, or does not answer", async () => {
    for (const change of [{ from: "2027-02-14" }, { destination: " " }, { requestedCurrency: "aud" }, { pointOfSale: "Australia" }]) expect((await find(change)).status).toBe(400);
    app.supplier.reply(details!, { error: { code: 71002 } }, 404);
    expect([(await look()).status, (await times()).body.code, (await look("0")).status, (await look("1%2F..")).status]).toEqual([404, "experience_not_found", 404, 404]);
    app.supplier.reply(search!, { error: { code: 40301 } }, 403);
    expect((await find()).status).toBe(502);
  });

  it("are off until staff switch them on, and sold live only once Nuitée has allowed it", async () => {
    expect((await app.ok("GET", "/platform")).experiencesEnabled).toBe(true);
    await turn(false);
    const before = app.supplier.calls.length;
    expect([(await find()).status, (await look()).status, (await times()).status, app.supplier.calls.length - before, (await app.ok("GET", "/platform")).experiencesEnabled]).toEqual([503, 503, 503, 0, false]);
    expect((await openQuestions(database.db)).Experiences).toContain("experienceAccess");
  });

  it("are asked about only in ways that cost and hold nothing", () => {
    const post = (path: string, body: unknown) => () => requireCustomerFunded("LiteAPI", "x", "POST", path, body);
    const asked = { language: "en", currency: "AUD", date: "2027-02-11", participants: { adult: 1 } };
    expect(post("experiences/tours/1/booking-options", asked)).not.toThrow();
    expect(post("experiences/tours/1/booking-options", { ...asked, payment: { method: "CREDIT" } })).toThrow();
    expect(post("experiences/tours/1/prebooks", { ...asked, usePaymentSdk: false })).toThrow();
    for (const path of ["experiences/tours?a=b", "experiences/tours/1?a=b", "experiences/tours/1/availability?a=b"]) expect(() => requireApprovedRead("LiteAPI", "x", path)).not.toThrow();
    expect(() => requireApprovedRead("LiteAPI", "x", "experiences/tours/1/reviews?a=b")).toThrow();
  });
});
