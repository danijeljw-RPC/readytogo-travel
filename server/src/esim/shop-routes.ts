import { Hono } from "hono";
import { type AppEnv, type Ctx, pathId, readBody } from "../lib/api.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { wordsFor } from "../lib/words.ts";
import { listGroups, listPlaces, placeName, placesForSale } from "./places.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { browsePlans, currenciesForSale, planDetails } from "./shop-plans.ts";
import { searchForTrip, tripSearch } from "./trip-search.ts";

// What customers see of eSIMs. Costs, suppliers and margins are never in here.

const currencyInvalid = () => new Problem(400, "currency_invalid", "Bad Request");
const currencyIn = (c: Ctx): string => {
  const currency = c.req.query("currency") ?? "";
  if (!isCurrency(currency)) throw currencyInvalid();
  return currency;
};

export const esimRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    if (!c.get("services").esimsEnabled) throw new Problem(404, "esims_off", "eSIMs are not available");
    await next();
  })
  .get("/places", async (c) => {
    const { db, now } = c.get("services");
    const currency = currencyIn(c);
    const { locale } = wordsFor(c.req.raw.headers);
    const [places, groups, forSale, currencies] = [await listPlaces(db), await listGroups(db), await placesForSale(db, now(), currency), await currenciesForSale(db, now())];
    c.header("vary", "accept-language", { append: true });
    return c.json({
      currency, currencies,
      countries: places.map(({ code, names, aliases, assetKey }) => {
        const from = forSale.get(code);
        return { code, name: placeName(code, names, locale), aliases, assetKey, isAvailable: from !== undefined, fromAmount: from === undefined ? null : from / 10 ** digitsOf(currency) };
      }),
      // One that leads to nothing is not shown. What is missing in the others is.
      regions: groups.filter((group) => group.isShown && group.places.some((code) => forSale.has(code)))
        .map(({ key, kind, names, aliases, assetKey, places: countries }) => ({ key, kind, name: names[locale] ?? names["en-AU"]!, aliases, assetKey, countries })),
    });
  })
  .get("/plans", async (c) => {
    const { db, now } = c.get("services");
    const currency = currencyIn(c);
    const [place, region, kind, page] = [c.req.query("place"), c.req.query("region"), c.req.query("data"), c.req.query("page") ?? "1"];
    if (!place === !region || (kind !== undefined && kind !== "fixed" && kind !== "unlimited") || !/^[1-9]\d{0,3}$/.test(page)) throw requestFailed(400);
    const places = place ? (await listPlaces(db)).filter(({ code }) => code === place).map(({ code }) => code) : (await listGroups(db)).find(({ key, isShown }) => isShown && key === region)?.places ?? [];
    if (places.length === 0) throw new Problem(404, "place_unknown", "Not Found");
    c.header("vary", "accept-language", { append: true });
    return c.json(await browsePlans(db, now(), { currency, places, isUnlimited: kind === undefined ? null : kind === "unlimited", page: Number(page) }, wordsFor(c.req.raw.headers).locale));
  })
  .get("/plans/:id", async (c) => {
    const { db, now } = c.get("services");
    const plan = await planDetails(db, now(), pathId(c, "id"), currencyIn(c), wordsFor(c.req.raw.headers).locale);
    if (!plan) throw new Problem(404, "plan_unavailable", "Not Found");
    c.header("vary", "accept-language", { append: true });
    return c.json(plan);
  })
  .post("/search", async (c) => {
    const { db, now } = c.get("services");
    const search = await readBody(c, tripSearch);
    if (!isCurrency(search.currency)) throw currencyInvalid();
    c.header("vary", "accept-language", { append: true });
    return c.json(await searchForTrip(db, search, now(), wordsFor(c.req.raw.headers).locale));
  });
