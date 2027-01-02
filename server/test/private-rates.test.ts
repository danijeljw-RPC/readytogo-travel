import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findOffer } from "../src/search/offers.ts";
import { testClient, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { expectSchema, schemas } from "./openapi.ts";
import { recording, SupplierStub } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const aud = (amount: number, currency = "AUD") => ({ amount, currency });
const promotion = (name: string, from?: string, to?: string) => ({ name, from, to, discount: 45, discountType: "percentage", promotionCode: "", currency: "THB" });
const rate = (total: number, retail: object = {}, change: object = {}) => ({
  name: "Queen Room", boardName: "Room Only", occupancyNumber: 1, adultCount: 1, childCount: 0, maxOccupancy: 2,
  retailRate: { total: [aud(total)], taxesAndFees: [], ...retail }, cancellationPolicies: { refundableTag: "NRFN", cancelPolicyInfos: [], hotelRemarks: [] }, ...change,
});
let count = 0;
const room = (total: number, change: object = {}, rates: object[] = [rate(total)]) =>
  ({ offerId: `supplier-${++count}`, rateType: "standard", offerRetailRate: aud(total), suggestedSellingPrice: aud(total), rates, ...change });
const ratesOf = (...roomTypes: object[]) => {
  const reply = JSON.parse(recording("hotel-rates"));
  reply.data[0].roomTypes = roomTypes;
  return reply;
};
const search = { destination: "Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", adults: 1, childAges: [], rooms: 1, requestedCurrency: "AUD", pointOfSale: "AU", destinationId: "place-1" };

describe("private rates and savings", () => {
  const database = useDatabase();
  const turn = (isOn: boolean) => database.db.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at)
     values ($1, 'Sandbox', 'LiteAPI', 'AU', 'PrivateRates', $2, case when $2 then 'x' end, case when $2 then '2027-01-01'::date end, 'x', 'x', now())`, [randomUUID(), isOn]);
  beforeEach(() => turn(true));
  const open = (...rooms: object[]) => {
    const supplier = new SupplierStub();
    supplier.reply("POST /v3.0/hotels/rates", ratesOf(...rooms));
    const guest = testClient(database.db, { suppliers: supplier.suppliers(), now: () => new Date("2026-12-28T08:00:00Z") });
    const find = async (client = guest.as("member")) => (await client.send("POST", "/search/hotels", search)).body.offers;
    return { supplier, guest, member: guest.as("member"), find };
  };

  it("shows a price below the suggested one, of a package, or that cannot be compared, to signed-in customers only", async () => {
    const { guest, find } = open(
      room(100, { suggestedSellingPrice: aud(100.01) }), room(110, { rateType: "package" }), room(120, { suggestedSellingPrice: null }), room(130, { suggestedSellingPrice: aud(90, "USD") }), room(140, { rateType: undefined }));
    expect(await find(guest)).toEqual([]);
    expect(await find()).toHaveLength(3);
    const open1 = open(room(150), room(160, { suggestedSellingPrice: undefined }, [rate(160, { suggestedSellingPrice: [aud(155)] })]));
    expect(await open1.find(open1.guest)).toHaveLength(2);
  });

  it("still finds the public price of a hotel whose cheapest ones are private", async () => {
    const { supplier, guest, find } = open(...[1, 2, 3, 4].map((n) => room(100 + n, { suggestedSellingPrice: aud(200) })), room(210));
    expect((await find(guest)).map(({ price }: any) => price.minimumTotal)).toEqual([210]);
    expect(supplier.last("POST /v3.0/hotels/rates").body).toMatchObject({ maxRatesPerHotel: 10 });
    await find();
    expect(supplier.last("POST /v3.0/hotels/rates").body).toMatchObject({ maxRatesPerHotel: 3 });
  });

  it("gives a private price to nobody else who has its link, and lets nothing keep the answer", async () => {
    const { guest, member, find } = open(room(100, { suggestedSellingPrice: aud(120) }), room(130));
    const [secret, open1] = await find();
    expect((await guest.send("GET", `/search/hotels/${secret.offerId}`)).status).toBe(404);
    const seen = await guest.send("GET", `/search/hotels/${open1.offerId}`);
    expect(seen.body.rooms.flatMap(({ offers }: any) => offers).map(({ price }: any) => price.minimumTotal)).toEqual([130]);
    const all = await member.send("GET", `/search/hotels/${secret.offerId}`);
    expect(all.body.rooms.flatMap(({ offers }: any) => offers).map(({ price }: any) => price.minimumTotal)).toEqual([100]);
    for (const reply of [seen, all, await guest.send("POST", "/search/hotels", search)]) expect(reply.headers.get("cache-control")).toBe("private, no-store");
  });

  it("shows neither to anyone while it is switched off", async () => {
    await turn(false);
    const { find } = open(room(100, { suggestedSellingPrice: aud(120) }), room(130, { offerInitialPrice: aud(200) }));
    expect(await find()).toMatchObject([{ price: { minimumTotal: 130 }, usualPrice: null, promotions: [] }]);
  });

  it("names a saving for the whole stay and every room, with what is running on the day", async () => {
    const two = [
      rate(100, { initialPrice: [aud(150)], promotions: [promotion("Early booker", "2026-12-01", "2026-12-28"), promotion("Over", "2026-11-01", "2026-12-27")], taxesAndFees: [{ included: false, description: "City tax", amount: 10, currency: "AUD" }] }),
      rate(100, { initialPrice: [aud(150)], promotions: [promotion("Early booker"), promotion("Not yet", "2026-12-29")] })];
    const { find } = open(room(200, { offerInitialPrice: aud(300) }, two));
    const [offer] = await find();
    expect(offer).toMatchObject({ price: { minimumTotal: 210 }, usualPrice: 310, promotions: ["Early booker"] });
    expect((await findOffer(database.db, offer.offerId))!.terms).toContain("AUD 100.00 less than the hotel's usual price.");
    for (const name of ["usualPrice", "promotions"]) expectSchema(schemas["HotelOfferHttpResponse"]!.properties![name]!, name === "usualPrice" ? [offer[name], null] : [offer[name]], name);
  });

  it("makes up no saving", async () => {
    const usual = (whole: object | null | undefined, ...initial: (object | null)[]) => room(200, { offerInitialPrice: whole }, initial.map((price) => rate(200 / initial.length, { initialPrice: price && [price], promotions: [promotion("Sale")] })));
    for (const offered of [usual(aud(200), aud(200)), usual(aud(190), aud(190)), usual(null, null), usual(aud(300, "USD"), null), usual(undefined, aud(300), null), usual(undefined, aud(300, "USD"), aud(300)), usual(aud(400), aud(300))]) {
      expect(await open(offered).find(), JSON.stringify(offered)).toMatchObject([{ usualPrice: null, promotions: [] }]);
    }
  });

  describe("at checkout", () => {
    beforeEach(() => database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.idempotency_records cascade"));
    const sale = { initialPrice: [aud(900)], promotions: [promotion("Early booker")] };
    const start = async (price: number, data: object, final: object = {}) => {
      const app = startJourney(database.db);
      const prebook = JSON.parse(recording("hotel-prebook"));
      Object.assign(prebook.data, { price, ...data });
      prebook.data.roomTypes[0].rates = [rate(price, final)];
      app.supplier.reply("POST /v3.0/hotels/rates", ratesOf(room(734.81, { suggestedSellingPrice: aud(800), offerInitialPrice: aud(900) }, [rate(734.81, sale)])));
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      return { app, checkout: await app.acceptOffer(true) };
    };
    const savings = (checkout: any) => checkout.currentRevision.components[0].lines.find(({ label }: any) => label === "Savings")?.values;

    it("keeps what was saved with the booking", async () => {
      const { app, checkout } = await start(734.81, { suggestedSellingPrice: 800 }, { initialPrice: null });
      const before = ["AUD 165.19 less than the hotel's usual price", "Early booker"];
      expect(savings(await app.get(checkout))).toEqual(before);
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      expect(savings(await app.get(checkout))).toEqual(before);
    });

    it.each([
      ["the saving is smaller", 734.81, { initialPrice: [aud(800)] }, ["AUD 65.19 less than the hotel's usual price"]],
      ["there is none any more", 734.81, { initialPrice: [aud(734.81)] }, undefined],
      ["the promotion is over and the price is the usual one", 900, { initialPrice: null }, undefined],
    ])("asks again when %s", async (_, price, final, left) => {
      const { app, checkout } = await start(price, { suggestedSellingPrice: 1000 }, final);
      await expect(app.openPayment(checkout)).rejects.toThrow();
      const now = await app.get(checkout);
      expect(now).toMatchObject({ status: "AwaitingAcceptance", currentRevision: { number: 2 } });
      expect(savings(now)).toEqual(left);
    });

    it("sells no private price once that is switched off", async () => {
      const { app, checkout } = await start(734.81, { suggestedSellingPrice: 800 });
      await turn(false);
      await expect(app.openPayment(checkout)).rejects.toThrow();
      expect(app.supplier.count("POST /v3.0/rates/prebook")).toBe(0);
    });

    it.each([[800, 410], [700, 200]])("closes the payment page of a price that the final check showed to be private once that is switched off (public from %i)", async (amount, status) => {
      const app = startJourney(database.db);
      const checkout = await app.acceptOffer(true);
      const prebook = JSON.parse(recording("hotel-prebook"));
      Object.assign(prebook.data, { suggestedSellingPrice: aud(amount) });
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      const page = await app.openPayment(checkout);
      expect((await app.page(page)).status).toBe(200);
      await turn(false);
      expect((await app.page(page)).status).toBe(status);
    });

    it.each([[null, 410], [undefined, 410], [true, 410], [false, 200]])("keeps the price of a package private unless the final check says that it is none (%j)", async (isPackageRate, status) => {
      const app = startJourney(database.db);
      const prebook = JSON.parse(recording("hotel-prebook"));
      Object.assign(prebook.data, { price: 734.81, suggestedSellingPrice: 700, isPackageRate });
      prebook.data.roomTypes[0].rates = [rate(734.81)];
      app.supplier.reply("POST /v3.0/hotels/rates", ratesOf(room(734.81, { rateType: "package", suggestedSellingPrice: aud(700) })));
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      const page = await app.openPayment(await app.acceptOffer(true));
      expect((await app.page(page)).status).toBe(200);
      await turn(false);
      expect((await app.page(page)).status).toBe(status);
    });

    it.each([800, aud(800), aud(700, "USD")])("sells no price that has become private since the search while that is switched off (%j)", async (suggested) => {
      await turn(false);
      const app = startJourney(database.db);
      const checkout = await app.acceptOffer(true);
      const prebook = JSON.parse(recording("hotel-prebook"));
      Object.assign(prebook.data, { suggestedSellingPrice: suggested });
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      await expect(app.openPayment(checkout)).rejects.toThrow("checkout_offer_unavailable");
      Object.assign(prebook.data, { suggestedSellingPrice: 700 });
      app.supplier.reply("POST /v3.0/rates/prebook", prebook);
      expect(await app.openPayment(checkout)).toMatch(/^\/pay\//);
    });
  });
});
