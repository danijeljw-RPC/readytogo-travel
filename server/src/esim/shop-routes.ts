import { Hono } from "hono";
import { z } from "zod";
import { activeCustomer } from "../consumer/routes.ts";
import { type AppEnv, type Ctx, idempotencyKey, pathId, readBody } from "../lib/api.ts";
import { isUuid } from "../lib/ids.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { wordsFor } from "../lib/words.ts";
import { cancelOrder, findOrders, findQuote, makeQuote, orderBody, placeOrder, pointsForQuote, quoteBody, type Refusal } from "./orders.ts";
import { startPayment } from "./payments.ts";
import { isPayable } from "./payable.ts";
import { listGroups, listPlaces, placeName, placesForSale } from "./places.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { portsOut } from "./cruises.ts";
import { browsePlans, currenciesForSale, planDetails } from "./shop-plans.ts";
import { planForTrip } from "./trip-plan.ts";
import { searchForTrip, tripSearch } from "./trip-search.ts";

// What customers see of eSIMs. Costs, suppliers and margins are never in here.

const cruisesOff = () => new Problem(404, "cruises_off", "Cruises are not available");
const currencyInvalid = () => new Problem(400, "currency_invalid", "Bad Request");
export const currencyIn = (c: Ctx): string => {
  const currency = c.req.query("currency") ?? "";
  if (!isCurrency(currency) || !isPayable(currency)) throw currencyInvalid();
  return currency;
};

const titles = { 400: "Bad Request", 404: "Not Found", 409: "Conflict" } as const;
const paymentBody = z.strictObject({ returnTo: z.string().min(1).max(50) });
const refusal = ({ status, code }: Refusal) => new Problem(status, code, titles[status]);
const localeOf = (c: Ctx) => wordsFor(c.req.raw.headers).locale;
const oneOrder = async (c: Ctx, customerId: string, id: string) => {
  const [order] = await findOrders(c.get("services").db, customerId, localeOf(c), { id });
  if (!order) throw new Problem(404, "order_not_found", "Not Found");
  return order;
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
  .get("/ports", async (c) => {
    if (!c.get("services").esimCruisesEnabled) throw cruisesOff();
    c.header("vary", "accept-language", { append: true });
    return c.json({ ports: await portsOut(c.get("services").db, localeOf(c)) });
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
    const { db, now, esimCruisesEnabled } = c.get("services");
    const search = await readBody(c, tripSearch);
    if (!esimCruisesEnabled && (search.ship || search.stops.some(({ port }) => port))) throw cruisesOff();
    if (!isCurrency(search.currency) || !isPayable(search.currency)) throw currencyInvalid();
    c.header("vary", "accept-language", { append: true });
    return c.json(await searchForTrip(db, search, now(), wordsFor(c.req.raw.headers).locale));
  })
  .post("/quotes", async (c) => {
    const services = c.get("services");
    const { id: customerId } = await activeCustomer(c);
    const made = await makeQuote(services, customerId, await readBody(c, quoteBody), idempotencyKey(c));
    if (!made.ok) throw refusal(made);
    return c.json(await findQuote(services.db, customerId, made.id, localeOf(c)), made.isNew ? 201 : 200, { location: `/api/v1/esims/quotes/${made.id}` });
  })
  .get("/quotes/:id", async (c) => {
    const quote = await findQuote(c.get("services").db, (await activeCustomer(c)).id, pathId(c, "id"), localeOf(c));
    if (!quote) throw new Problem(404, "quote_not_found", "Not Found");
    return c.json(quote);
  })
  .get("/quotes/:id/points", async (c) => {
    const points = c.req.query("points");
    if (points !== undefined && !/^[1-9]\d{0,11}$/.test(points)) throw requestFailed(400);
    const found = await pointsForQuote(c.get("services"), (await activeCustomer(c)).id, pathId(c, "id"), points === undefined ? null : Number(points));
    if (!found) throw new Problem(404, "quote_not_found", "Not Found");
    return c.json(found);
  })
  .post("/orders", async (c) => {
    const { id: customerId } = await activeCustomer(c);
    const made = await placeOrder(c.get("services"), customerId, await readBody(c, orderBody), localeOf(c));
    if (!made.ok) throw refusal(made);
    return c.json(await oneOrder(c, customerId, made.id), made.isNew ? 201 : 200, { location: `/api/v1/esims/orders/${made.id}` });
  })
  .get("/trips/:id", async (c) => {
    const plan = await planForTrip(c.get("services"), (await activeCustomer(c)).id, pathId(c, "id"));
    if (!plan) throw new Problem(404, "trip_not_found", "Not Found");
    return c.json(plan);
  })
  .get("/orders", async (c) => {
    const tripId = c.req.query("tripId") ?? null;
    if (tripId !== null && !isUuid(tripId)) throw requestFailed(400);
    return c.json({ orders: await findOrders(c.get("services").db, (await activeCustomer(c)).id, localeOf(c), { tripId }) });
  })
  .get("/orders/:id", async (c) => c.json(await oneOrder(c, (await activeCustomer(c)).id, pathId(c, "id"))))
  .post("/orders/:id/payment", async (c) => {
    const started = await startPayment(c.get("services"), (await activeCustomer(c)).id, pathId(c, "id"), (await readBody(c, paymentBody)).returnTo);
    if (!started.ok) throw refusal(started);
    return c.json({ paymentUrl: started.paymentUrl, expiresAt: started.expiresAt });
  })
  .post("/orders/:id/cancellation", async (c) => {
    const { id: customerId } = await activeCustomer(c);
    const id = pathId(c, "id");
    const problem = await cancelOrder(c.get("services"), customerId, id);
    if (problem) throw refusal(problem);
    return c.json(await oneOrder(c, customerId, id));
  });
