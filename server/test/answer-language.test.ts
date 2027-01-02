import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { wordsIn } from "../src/lib/words.ts";
import { useDatabase } from "./harness.ts";
import { acceptanceOf, paymentRequest, startJourney } from "./journey.ts";
import { emptyTables, Nuitee, setUpProgramme, startMember } from "./points-at-checkout.ts";

const bookHotel = "POST /v3.0/rates/book";

describe("the language of answers", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await database.db.run(emptyTables);
    await setUpProgramme(database.db);
    for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  const speaking = (app: ReturnType<typeof startJourney>) => (language: string | null, method: string, path: string, body?: unknown, key: string = randomUUID()) =>
    app.customer.send(method, path, body, { "idempotency-key": key, ...(language === null ? {} : { "accept-language": language }) });
  const labelsOf = (checkout: any) => checkout.currentRevision.components[0].lines.map(({ label }: any) => label);
  const english = ["Room", "Check-in", "Check-out", "Meals", "Cancellation", "Included taxes and fees"];
  const german = english.map((label) => wordsIn("de").t([label] as unknown as TemplateStringsArray));
  const arabic = english.map((label) => wordsIn("ar").t([label] as unknown as TemplateStringsArray));

  it("is the one each request asks for, and that of the checkout when it asks for none we have", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    // Only paid ones are listed with their trip.
    await app.openPayment(checkout);
    const ask = speaking(app);
    const path = `/checkouts/${checkout.id}`;
    const { body: known } = await ask("en", "GET", path);
    for (const [language, labels] of [["ar", arabic], ["de-AT,de;q=0.9", german], ["en-GB", english], [null, english], ["xx", english]] as const) {
      const { body } = await ask(language, "GET", path);
      expect(labelsOf(body), String(language)).toEqual(labels);
      const [listed] = (await ask(language, "GET", `/checkouts?tripId=${body.tripId}`)).body;
      expect(listed).toEqual(body);
      // Whatever is compared stays the same.
      expect(acceptanceOf(body)).toEqual(acceptanceOf(known));
      expect(body.currentRevision.components[0]).not.toHaveProperty("facts");
      expect(body).not.toHaveProperty("customerLocale");
    }
    expect((await ask("ar", "GET", path)).body.currentRevision.components[0].productDetail).toContain("فبراير");
    await database.db.run("update booking.checkout_sessions set customer_locale = 'de'");
    expect(labelsOf((await ask("xx", "GET", path)).body)).toEqual(german);
    expect(labelsOf((await ask("en", "GET", path)).body)).toEqual(english);
  });

  it("may change between accepting and paying, and on a repeated request, which does nothing twice", async () => {
    const app = startJourney(database.db);
    const input = await app.prepare(true);
    const ask = speaking(app);
    const [made, accepted, paid, booked] = [1, 2, 3, 4].map(() => randomUUID()) as [string, string, string, string];
    const created = await ask("ar", "POST", "/checkouts", app.createBody(input), made);
    expect([created.status, labelsOf(created.body)]).toEqual([201, arabic]);
    const again = await ask("de", "POST", "/checkouts", app.createBody(input), made);
    expect([again.status, again.body.id, labelsOf(again.body)]).toEqual([200, created.body.id, german]);
    const path = `/checkouts/${created.body.id}`;
    const agree = (language: string) => ask(language, "POST", `${path}/acceptance`, acceptanceOf(created.body), accepted);
    expect(labelsOf((await agree("ar")).body)).toEqual(arabic);
    expect(labelsOf((await agree("en")).body)).toEqual(english);

    const pay = (language: string) => ask(language, "POST", `${path}/payment-session`, paymentRequest({ id: created.body.id, travellerId: input.travellerId, componentId: "" }), paid);
    const first = await pay("de");
    expect([first.status, labelsOf(first.body), first.body.currentRevision.number]).toEqual([200, german, 1]);
    const second = await pay("ar");
    expect([second.status, labelsOf(second.body)]).toEqual([200, arabic]);
    expect(second.body.paymentSession).toEqual(first.body.paymentSession);
    // The payment page keeps the language of the checkout.
    expect((await app.page(new URL(first.body.paymentSession.paymentUrl).pathname)).body).toContain('lang="en-AU"');

    await app.ok("POST", `${new URL(first.body.paymentSession.paymentUrl).pathname}/complete`);
    expect(labelsOf((await ask("ar", "POST", `${path}/book`, {}, booked)).body)).toEqual(arabic);
    expect(app.supplier.count(bookHotel)).toBe(1);
  });

  it("is also that of a checkout sent with a refusal, and of answers kept from before", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const ask = speaking(app);
    const refused = await ask("ar", "POST", `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`, { acceptedRefundAmount: 1 });
    expect(refused.status).toBe(409);
    expect(labelsOf(refused.body.checkout)).toEqual(arabic);
    expect(refused.body.checkout).not.toHaveProperty("customerLocale");

    // A server from before this kept what it had already worded.
    const known = (await ask("de", "GET", `/checkouts/${checkout.id}`)).body;
    const key = randomUUID();
    const accept = (language: string) => ask(language, "POST", `/checkouts/${checkout.id}/acceptance`, acceptanceOf(known), key);
    expect((await accept("de")).status).toBe(200);
    expect(await database.db.run("update booking.idempotency_records set response_body = jsonb_set(response_body::jsonb, '{value}', $2::jsonb)::text where key = $1", [key, JSON.stringify(known)])).toBe(1);
    expect((await accept("ar")).body).toEqual(known);
  });

  it("is that of the request for the hotel of a booking and for what points were used on", async () => {
    const nuitee = new Nuitee();
    const { app, checkout, choose, accept, pay } = await startMember(database.db, nuitee);
    await choose(2000);
    await accept();
    await app.ok("POST", `${new URL((await pay()).body.paymentSession.paymentUrl).pathname}/complete`);
    const ask = speaking(app);
    const hotel = `/checkouts/${checkout.id}/components/${checkout.componentId}/hotel`;
    for (const language of ["ar", "de"]) {
      expect((await ask(language, "GET", hotel)).status).toBe(200);
      expect(app.supplier.calls.filter(({ route }) => route === "GET /v3.0/data/hotel").at(-1)?.url).toContain(`language=${language}`);
    }
    // A booking from before its details were kept has only its sentence for a title.
    await database.db.run("update booking.checkout_revision_components set facts = null, product_detail = 'Stay, 11 Feb 2027 to 13 Feb 2027. Room only.'");
    const titles = async (language: string | null) => (await ask(language, "GET", "/me/rewards/activity")).body.items.flatMap(({ booking }: any) => booking?.title ?? []);
    expect((await titles("ar"))[0]).toContain("فبراير");
    expect((await titles(null))[0]).toContain("Feb");
  });
});
