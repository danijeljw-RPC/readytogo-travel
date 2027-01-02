import { Hono } from "hono";
import { type AppEnv, type Ctx, readBody } from "../lib/api.ts";
import { locales } from "../consumer/rules.ts";
import { uuidv7 } from "../lib/ids.ts";
import { wordsFor, wordsIn } from "../lib/words.ts";
import { Problem } from "../lib/problem.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import { canAsk, canBook, type Capability, canSearch } from "./capabilities.ts";
import { searchDuffelFlights } from "./duffel-flights.ts";
import type { SearchContext } from "./flights.ts";
import { searchLiteApiFlights } from "./liteapi-flights.ts";
import { checkDateSearch, findDatePrices } from "./flight-dates.ts";
import { centreOf, hotelFacts, kilometresBetween, type Library } from "./hotel-library.ts";
import { readHotelPage, withoutRepeats } from "./hotel-page.ts";
import { experienceOffer } from "./experience-offers.ts";
import { checkExperienceId, checkExperienceSearch, checkParticipants, checkTimesRequest, experienceSearchBody, experienceTimesBody, findTimes, readExperience, searchExperiences } from "./experiences.ts";
import { findRoomRates, resolvePlace, searchLiteApiHotels } from "./liteapi-hotels.ts";
import { findOffer, type IssuedOffer, saveOffers } from "./offers.ts";
import { hasFeature, isBlocked, type Selling, sellingNow } from "./selling.ts";
import { marginsFor } from "../margin/margins.ts";
import { countUse, type UsageKind } from "../margin/usage.ts";
import { findAirports, findDestinations } from "./places.ts";
import type { OfferPrice } from "./price.ts";
import { checkFlightSearch, checkHotelSearch, flightSearchBody, type HotelSearch, hotelSearchBody, isCountry, isCurrency } from "./requests.ts";

const invalidSearch = (code: string) => new Problem(400, code, "The search request is invalid.");
const unavailable = () => new Problem(503, "search_capability_unavailable", "Search is not available for this market.");
const camel = (value: string) => value.charAt(0).toLowerCase() + value.slice(1);

const logFailure = (c: Ctx, error: SupplierError) =>
  console.warn(JSON.stringify({ message: "supplier search failed", correlationId: c.get("correlationId"), error: error.message }));

/** Supplier failures become an answer the customer can act on. */
async function askSupplier<T>(c: Ctx, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logFailure(c, error);
    if (error.kind === "Rejected") throw invalidSearch("search_rejected_by_supplier");
    throw new Problem(502, "search_supplier_unavailable", "Our travel supplier did not answer. Try the search again shortly.");
  }
}

/** Counts a search for the staff who watch what it can cost. One that cannot be counted still goes on. */
async function counted<T>(c: Ctx, provider: string, kind: UsageKind, work: Promise<T>, searches = 1): Promise<T> {
  const { db, now, suppliers } = c.get("services");
  const count = (isRefused: boolean, searches: number) => countUse(db, now(), { environment: suppliers.environment, provider, kind, isRefused, searches })
    .catch((error: unknown) => console.error(JSON.stringify({ message: "search not counted", error: String(error) })));
  try {
    const found = await work;
    await count(false, searches);
    return found;
  } catch (error) {
    await count(error instanceof SupplierError && error.status === 429, 1);
    throw error;
  }
}

async function lookup<T>(c: Ctx, find: (client: LiteApiClient, query: string) => Promise<T[]>): Promise<T[]> {
  const query = (c.req.query("query") ?? "").trim();
  if (query.length < 2 || query.length > 120) throw invalidSearch("invalid_query");
  const { liteApi } = c.get("services").suppliers;
  if (!liteApi) throw unavailable();
  return askSupplier(c, () => find(liteApi, query));
}

/** Signed-in customers are the closed group that private prices are for, once staff have switched them on with our supplier's confirmation. */
const hotelContext = async (c: Ctx, selling: Selling, pointOfSale: string): Promise<SearchContext> => {
  const isOn = hasFeature(selling, "PrivateRates", LITEAPI, pointOfSale);
  const { db, now } = c.get("services");
  return { environment: selling.environment, searchedAt: now(), margins: await marginsFor(db, selling, pointOfSale), showsPrivateRates: isOn && c.get("principal") !== null, showsSavings: isOn, showsPerks: hasFeature(selling, "Perks", LITEAPI, pointOfSale) };
};

const libraryFor = (c: Ctx, client: LiteApiClient): Library => {
  const { db, now, suppliers: { environment } } = c.get("services");
  return { db, client, environment, now: now(), onFailure: (error) => logFailure(c, error) };
};

/** Who to ask about experiences and in which language, or a refusal while they are not sold. */
async function experienceContext(c: Ctx, pointOfSale: string): Promise<{ client: LiteApiClient; locale: string }> {
  const { db, suppliers } = c.get("services");
  const { capabilities, environment } = await sellingNow(db, suppliers);
  if (!suppliers.liteApi || !canSearch(capabilities, environment, pointOfSale, "ExperienceSearch")) throw unavailable();
  c.header("vary", "accept-language", { append: true });
  return { client: suppliers.liteApi, locale: wordsFor(c.req.raw.headers).locale };
}
/** One that the supplier no longer has is gone, and no reason to search differently. */
const askAboutExperience = <T>(c: Ctx, work: () => Promise<T>): Promise<T> => askSupplier(c, () => work().catch((error: unknown) => {
  if (error instanceof SupplierError && error.kind === "NotFound") throw new Problem(404, "experience_not_found", "This experience is not available.");
  throw error;
}));

/** Stores what is needed to book each offer, then returns the public part, cheapest first. */
async function publish<T extends { price: OfferPrice }>(
  c: Ctx, prefix: string, context: SearchContext, found: { offer: T; issued: IssuedOffer; others?: IssuedOffer[] }[],
) {
  await saveOffers(c.get("services").db, found.flatMap(({ issued, others = [] }) => [issued, ...others]));
  return c.json({
    searchId: `${prefix}_${uuidv7(context.searchedAt).replaceAll("-", "")}`,
    environment: camel(context.environment),
    searchedAt: context.searchedAt.toISOString(),
    sandboxObservation: context.environment === "Sandbox",
    offers: found.map((value) => value.offer).sort((left, right) => left.price.minimumTotal - right.price.minimumTotal),
  });
}

/** Every room of one hotel, cheapest first. They can be booked like those that a search finds. */
export async function findRooms(c: Ctx, hotelId: string, asked: HotelSearch) {
  const search = checkHotelSearch(asked);
  const { db, suppliers } = c.get("services");
  const { liteApi, environment } = suppliers;
  const selling = await sellingNow(db, suppliers);
  if (!liteApi || !canSearch(selling.capabilities, environment, search.pointOfSale, "HotelSearch")) throw unavailable();
  const context = await hotelContext(c, selling, search.pointOfSale);
  const rates = withoutRepeats(await askSupplier(c, () => counted(c, LITEAPI, "HotelSearch", findRoomRates(liteApi, hotelId, search, context)))).filter(({ issued }) => !isBlocked(selling, issued));
  await saveOffers(db, rates.map(({ issued }) => issued));
  return rates.map(({ offer }) => offer);
}

export const searchRoutes = new Hono<AppEnv>()
  // What a customer may see depends on who asks.
  .use(async (c, next) => { await next(); c.header("cache-control", "private, no-store"); })
  .get("/capabilities", async (c) => {
    const pointOfSale = c.req.query("pointOfSale") ?? "AU";
    if (!isCountry(pointOfSale)) {
      throw new Problem(400, "invalid_point_of_sale", "Point of sale must be a two-letter uppercase country code.");
    }
    const { db, suppliers } = c.get("services");
    const { capabilities, environment } = await sellingNow(db, suppliers);
    return c.json(capabilities
      .filter((capability) => capability.environment === environment && capability.pointOfSale === pointOfSale)
      .map((capability: Capability) => ({
        ...capability,
        environment: camel(capability.environment), product: camel(capability.product),
        operation: camel(capability.operation), evidenceStatus: camel(capability.evidenceStatus),
      })));
  })
  .get("/destinations", async (c) => c.json(await lookup(c, (client, query) => counted(c, LITEAPI, "PlaceSearch", findDestinations(client, query)))))
  .get("/airports", async (c) => c.json(await lookup(c, findAirports)))

  .post("/hotels", async (c) => {
    const search = checkHotelSearch(await readBody(c, hotelSearchBody));
    const { db, suppliers } = c.get("services");
    const { liteApi, environment } = suppliers;
    const selling = await sellingNow(db, suppliers);
    if (!liteApi || !canSearch(selling.capabilities, environment, search.pointOfSale, "HotelSearch")) throw unavailable();
    const context = await hotelContext(c, selling, search.pointOfSale);
    const library = libraryFor(c, liteApi);
    const [found, centre] = await Promise.all([
      askSupplier(c, async () => {
        const placeId = search.destinationId ?? await counted(c, LITEAPI, "PlaceSearch", resolvePlace(liteApi, search));
        return placeId ? counted(c, LITEAPI, "HotelSearch", searchLiteApiHotels(liteApi, search, placeId, context)) : [];
      }),
      search.destinationId ? centreOf(library, search.destinationId) : null,
    ]);
    const shown = found.filter(({ issued }) => !isBlocked(selling, issued));
    const facts = await hotelFacts(library, shown.flatMap(({ issued }) => issued.hotelId ?? []));
    return publish(c, "hs", context, shown.map(({ offer, issued }) => {
      const { amenities = null, point = null } = facts.get(issued.hotelId ?? "") ?? {};
      return { issued, offer: { ...offer, amenities, distanceKm: centre && point ? kilometresBetween(centre, point) : null } };
    }));
  })

  // The hotel behind an offer from the search above, with every room it has for the same dates and people.
  .get("/hotels/:offerId", async (c) => {
    const { db, suppliers } = c.get("services");
    const { liteApi, environment } = suppliers;
    const selling = await sellingNow(db, suppliers);
    const offer = await findOffer(db, c.req.param("offerId"));
    if (!offer?.hotelId || offer.facts?.product !== "Hotel" || offer.environment !== environment) {
      throw new Problem(404, "checkout_offer_not_found", "Search again to see this hotel.");
    }
    if (!liteApi || !canSearch(selling.capabilities, environment, offer.pointOfSale, "HotelSearch") || isBlocked(selling, offer)) throw unavailable();
    const locale = locales.find(({ code }) => code === c.req.query("locale"))?.code ?? "en-AU";
    const { hotelId, facts } = offer;
    const context = await hotelContext(c, selling, offer.pointOfSale);
    if (offer.isPrivate && !context.showsPrivateRates) throw new Problem(404, "checkout_offer_not_found", "Search again to see this hotel.");
    const { page, issued } = await askSupplier(c, () =>
      counted(c, LITEAPI, "HotelSearch", readHotelPage(libraryFor(c, liteApi), { ...offer, hotelId, facts }, wordsIn(locale), context)));
    await saveOffers(db, issued);
    return c.json(page);
  })

  .post("/experiences", async (c) => {
    const { now } = c.get("services");
    const search = checkExperienceSearch(await readBody(c, experienceSearchBody), now());
    const { client, locale } = await experienceContext(c, search.pointOfSale);
    const centre = search.destinationId ? await centreOf(libraryFor(c, client), search.destinationId) : null;
    return c.json({ experiences: await askSupplier(c, () => counted(c, LITEAPI, "ExperienceSearch", searchExperiences(client, search, centre, locale))) });
  })
  .get("/experiences/:id", async (c) => {
    const id = checkExperienceId(c.req.param("id"));
    const [currency, pointOfSale] = [c.req.query("currency") ?? "", c.req.query("pointOfSale") ?? "AU"];
    if (!isCurrency(currency)) throw invalidSearch("invalid_currency");
    const { client, locale } = await experienceContext(c, pointOfSale);
    return c.json((await askAboutExperience(c, () => readExperience(client, id, currency, locale, c.get("services").now()))).page);
  })
  .post("/experiences/:id/times", async (c) => {
    const id = checkExperienceId(c.req.param("id"));
    const { now } = c.get("services");
    const asked = checkTimesRequest(await readBody(c, experienceTimesBody), now());
    const { client, locale } = await experienceContext(c, asked.pointOfSale);
    const experience = await askAboutExperience(c, () => readExperience(client, id, asked.requestedCurrency, locale, now()));
    const problem = checkParticipants(experience.page, asked.participants);
    if (problem) throw invalidSearch(problem);
    const options = await askAboutExperience(c, () => counted(c, LITEAPI, "ExperienceSearch", findTimes(client, id, experience, asked, locale, now())));
    const { capabilities, environment } = await sellingNow(c.get("services").db, c.get("services").suppliers);
    const context = { environment, pointOfSale: asked.pointOfSale, locale, now: now() };
    const isSold = canBook(capabilities, LITEAPI, environment, asked.pointOfSale, "Experience", null);
    const issued: IssuedOffer[] = [];
    const shown = options.map((option) => ({ ...option, slots: option.slots.map((slot) => {
      const offer = isSold ? experienceOffer(experience, asked, option, slot, context) : null;
      if (offer) issued.push(offer);
      return { ...slot, offerId: offer?.offerId ?? null };
    }) }));
    await saveOffers(c.get("services").db, issued);
    return c.json({ experienceId: id, date: asked.date, options: shown });
  })

  .post("/flights/dates", async (c) => {
    const search = checkDateSearch(checkFlightSearch(await readBody(c, flightSearchBody)));
    const { db, suppliers, now } = c.get("services");
    const { liteApi, airports, environment } = suppliers;
    const selling = await sellingNow(db, suppliers);
    if (!liteApi || !canAsk(selling.capabilities, LITEAPI, environment, search.pointOfSale, "FlightSearch") || !hasFeature(selling, "FlexibleDates", LITEAPI, search.pointOfSale)) throw unavailable();
    const context = { environment, searchedAt: now(), margins: await marginsFor(db, selling, search.pointOfSale) };
    const prices = await askSupplier(c, () => findDatePrices({ db, client: liteApi, airports }, search, context, (searches, ask) => counted(c, LITEAPI, "FlightSearch", ask(), searches)));
    return c.json({ currency: search.requestedCurrency, adults: search.adults, children: search.children, infants: search.infants, prices });
  })
  .post("/flights", async (c) => {
    const search = checkFlightSearch(await readBody(c, flightSearchBody));
    const { db, suppliers, now } = c.get("services");
    const { liteApi, duffel, airports, environment } = suppliers;
    const selling = await sellingNow(db, suppliers);
    const capabilities = selling.capabilities;
    const sells = (provider: string) => canAsk(capabilities, provider, environment, search.pointOfSale, "FlightSearch");
    if (!canSearch(capabilities, environment, search.pointOfSale, "FlightSearch")) throw unavailable();
    const context = { environment, searchedAt: now(), margins: await marginsFor(db, selling, search.pointOfSale) };
    const results = await Promise.allSettled([
      ...(liteApi && sells(LITEAPI) ? [counted(c, LITEAPI, "FlightSearch", searchLiteApiFlights(liteApi, airports, search, context))] : []),
      ...(duffel && sells(DUFFEL) ? [counted(c, DUFFEL, "FlightSearch", searchDuffelFlights(duffel, search, context))] : []),
    ]);
    // One supplier failing never hides the others.
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    const unexpected = failures.find((error) => !(error instanceof SupplierError));
    if (unexpected) throw unexpected;
    if (failures.length === results.length) await askSupplier(c, () => Promise.reject(failures.at(-1)));
    failures.forEach((error) => logFailure(c, error as SupplierError));
    const found = results
      .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
      .filter(({ offer, issued }) => canSearch(capabilities, environment, search.pointOfSale, "FlightSearch", offer.marketingCarrier) && !isBlocked(selling, issued));
    return publish(c, "fs", context, found);
  });
