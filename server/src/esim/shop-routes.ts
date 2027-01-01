import { Hono } from "hono";
import { type AppEnv, type Ctx, readBody } from "../lib/api.ts";
import { Problem } from "../lib/problem.ts";
import { wordsFor } from "../lib/words.ts";
import { listGroups, listPlaces, placeName, placesForSale } from "./places.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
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
    const [places, groups, forSale] = [await listPlaces(db), await listGroups(db), await placesForSale(db, now(), currency)];
    c.header("vary", "accept-language", { append: true });
    return c.json({
      currency,
      countries: places.map(({ code, names, aliases, assetKey }) => {
        const from = forSale.get(code);
        return { code, name: placeName(code, names, locale), aliases, assetKey, isAvailable: from !== undefined, fromAmount: from === undefined ? null : from / 10 ** digitsOf(currency) };
      }),
      // One that leads to nothing is not shown. What is missing in the others is.
      regions: groups.filter((group) => group.isShown && group.places.some((code) => forSale.has(code)))
        .map(({ key, kind, names, aliases, assetKey, places: countries }) => ({ key, kind, name: names[locale] ?? names["en-AU"]!, aliases, assetKey, countries })),
    });
  })
  .post("/search", async (c) => {
    const { db, now } = c.get("services");
    const search = await readBody(c, tripSearch);
    if (!isCurrency(search.currency)) throw currencyInvalid();
    c.header("vary", "accept-language", { append: true });
    return c.json(await searchForTrip(db, search, now(), wordsFor(c.req.raw.headers).locale));
  });
