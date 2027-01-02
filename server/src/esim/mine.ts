import { Hono } from "hono";
import { z } from "zod";
import { activeCustomer } from "../consumer/routes.ts";
import { type AppEnv, type Ctx, pathId, readBody, type Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { wordsFor } from "../lib/words.ts";
import { type ClaimRefusal, claimsOf, confirmClaim, openClaim, refundedSql, revokeClaim, sendClaim, sendClaimCode, showToOwner, showToRecipient } from "./claims.ts";
import { findOrders } from "./orders.ts";
import { currencyIn } from "./shop-routes.ts";
import { readState, stateOf, statesOf, usageOf, stateWith, wasInstalled } from "./states.ts";
import { topUpsFor } from "./top-ups.ts";
import { alertsOf, setAlerts } from "./usage.ts";

// The eSIMs that a customer has bought, and the one that somebody was sent a link to. They go on while the shop is closed.

type Order = Awaited<ReturnType<typeof findOrders>>[number];
async function withStates({ db, now, payments: { dataKeys } }: Pick<Services, "db" | "now" | "payments">, orders: Order[]) {
  const all = orders.filter(({ status }) => status === "Paid").flatMap(({ id, reference, createdAt, topUpOf, units }) => units.map((unit) => ({ order: { id, reference, createdAt }, topUpOf, unit })));
  const ids = all.map(({ unit }) => unit.id);
  const states = await statesOf(db, ids);
  const claims = await claimsOf(db, dataKeys, ids);
  const alerts = await alertsOf(db, ids);
  const refunded = new Set((await db.query<{ id: string }>(`select u.id from esim.order_units u where u.id = any($1::uuid[]) and ${refundedSql}`, [ids])).map(({ id }) => id));
  const standing = all.map(({ order, unit, topUpOf }) => {
    const row = states.get(unit.id);
    return { order, unit, topUpOf, row, state: stateOf(unit.delivery ?? "Preparing", refunded.has(unit.id), row, now()), usage: usageOf(row) };
  });
  // A top-up is no eSIM of its own. It shows at the one that it was bought for, oldest first.
  return standing.filter(({ topUpOf }) => topUpOf === null).map(({ order, unit, row, state, usage }) => {
    const topUps = standing.filter(({ topUpOf }) => topUpOf === unit.id).reverse().map((one) => ({ order: one.order, unit: one.unit, state: one.state, usage: one.usage }));
    return {
      order, unit, state: stateWith(state, topUps.map((one) => one.state)), isInstalled: wasInstalled(row), checkedAt: row?.readAt ?? null, usage, topUps,
      alerts: alerts.get(unit.id)!, claim: claims.get(unit.id) ?? null,
    };
  });
}
async function findOne(services: Pick<Services, "db" | "now" | "payments">, customerId: string, unitId: string, locale: string) {
  const { db } = services;
  const found = await db.one<{ orderId: string }>(`select order_id as "orderId" from esim.order_units where id = $1`, [unitId]);
  const mine = found ? await withStates(services, [...await findOrders(db, customerId, locale, { topUpOf: unitId, isPaid: true }), ...await findOrders(db, customerId, locale, { id: found.orderId })]) : [];
  return mine.find(({ unit }) => unit.id === unitId);
}
const buyerOf = async (db: Db, unitId: string) =>
  (await db.one<{ customerId: string }>(`select o.customer_id as "customerId" from esim.orders o join esim.order_units u on u.order_id = o.id where u.id = $1`, [unitId]))!.customerId;

const statuses: Record<ClaimRefusal, 400 | 404 | 409 | 429 | 503> = {
  esim_not_found: 404, claim_invalid: 404, esim_not_ready: 409, esim_refunded: 409, esim_installed: 409, esim_opened: 409, code_wrong: 400, code_expired: 400,
  too_many_claims: 429, too_many_codes: 429, claim_not_sent: 503, code_not_sent: 503,
};
const titles = { 400: "Bad Request", 404: "Not Found", 409: "Conflict", 429: "Too Many Requests", 503: "Service Unavailable" } as const;
const accepted = <T extends { ok: true }>(result: T | { ok: false; code: ClaimRefusal }): T => {
  if (!result.ok) throw new Problem(statuses[result.code], result.code, titles[statuses[result.code]]);
  return result;
};
const localeOf = (c: Ctx) => wordsFor(c.req.raw.headers).locale;
const view = async (c: Ctx, customerId: string, id: string) => {
  const esim = await findOne(c.get("services"), customerId, id, localeOf(c));
  if (!esim) throw new Problem(404, "esim_not_found", "Not Found");
  return esim;
};

const alertsBody = z.strictObject({ lowData: z.boolean(), ending: z.boolean() });
const claimBody = z.strictObject({ email: z.email().max(254) });
const token = z.string().regex(/^[\w-]{43}$/);
const tokenBody = z.strictObject({ token });
const codeBody = z.strictObject({ token, code: z.string().trim().regex(/^\d{8}$/) });
const keyBody = z.strictObject({ token, key: token });

export const myEsimRoutes = new Hono<AppEnv>()
  .use("/mine/*", async (c, next) => { await next(); c.header("cache-control", "no-store"); })
  .use("/claims/*", async (c, next) => { await next(); c.header("cache-control", "no-store"); })
  .get("/mine", async (c) => {
    const services = c.get("services");
    return c.json({ esims: await withStates(services, await findOrders(services.db, (await activeCustomer(c)).id, localeOf(c), { isPaid: true })) });
  })
  .get("/mine/:id", async (c) => {
    const { id: customerId } = await activeCustomer(c);
    const id = pathId(c, "id");
    await view(c, customerId, id);
    await readState(c.get("services"), id);
    return c.json(await view(c, customerId, id));
  })
  .get("/mine/:id/top-ups", async (c) => {
    const services = c.get("services");
    if (!services.esimsEnabled) throw new Problem(404, "esims_off", "eSIMs are not available");
    const page = c.req.query("page") ?? "1";
    if (!/^[1-9]\d{0,3}$/.test(page)) throw requestFailed(400);
    const found = await topUpsFor(services, (await activeCustomer(c)).id, pathId(c, "id"), currencyIn(c), localeOf(c), Number(page));
    if (!found.ok) throw new Problem(found.status, found.code, titles[found.status]);
    return c.json({ currency: found.currency, plans: found.plans, hasMore: found.hasMore });
  })
  .put("/mine/:id/alerts", async (c) => {
    const { id: customerId } = await activeCustomer(c);
    const id = pathId(c, "id");
    const wanted = await readBody(c, alertsBody);
    await view(c, customerId, id);
    await setAlerts(c.get("services"), id, wanted);
    return c.json(await view(c, customerId, id));
  })
  // No GET, so that no browser, proxy or preview asks for it by itself.
  .post("/mine/:id/installation", async (c) => c.json(accepted(await showToOwner(c.get("services"), (await activeCustomer(c)).id, pathId(c, "id"))).installation))
  .post("/mine/:id/claim", async (c) => {
    const { id: customerId } = await activeCustomer(c);
    const id = pathId(c, "id");
    const { email } = await readBody(c, claimBody);
    const { unit } = await view(c, customerId, id);
    accepted(await sendClaim(c.get("services"), customerId, id, email, unit.name, localeOf(c)));
    return c.json(await view(c, customerId, id));
  })
  .delete("/mine/:id/claim", async (c) => {
    const { id: customerId } = await activeCustomer(c);
    const id = pathId(c, "id");
    accepted(await revokeClaim(c.get("services"), customerId, id));
    return c.json(await view(c, customerId, id));
  })
  .post("/claims/open", async (c) => {
    const { email, expiresAt, hasCode } = accepted(await openClaim(c.get("services"), (await readBody(c, tokenBody)).token));
    return c.json({ email, expiresAt, hasCode });
  })
  .post("/claims/code", async (c) => {
    accepted(await sendClaimCode(c.get("services"), (await readBody(c, tokenBody)).token));
    return c.body(null, 204);
  })
  .post("/claims/confirmation", async (c) => {
    const body = await readBody(c, codeBody);
    const { key, expiresAt } = accepted(await confirmClaim(c.get("services"), body.token, body.code));
    return c.json({ key, expiresAt });
  })
  .post("/claims/installation", async (c) => {
    const services = c.get("services");
    const body = await readBody(c, keyBody);
    const { unitId, installation } = accepted(await showToRecipient(services, body.token, body.key));
    const { unit, state, isInstalled, checkedAt, usage, topUps } = (await findOne(services, await buyerOf(services.db, unitId), unitId, localeOf(c)))!;
    // What it cost, who bought it and what else they bought is nobody else's business.
    const { name, family, places, roamingPlaces, from, to, validityDays, activation, data, roamingData, highSpeed, throttleKbps, hotspot, technologies } = unit;
    return c.json({ plan: { name, family, places, roamingPlaces, from, to, validityDays, activation, data, roamingData, highSpeed, throttleKbps, hotspot, technologies }, state, isInstalled, checkedAt,
      // Of the plan that the eSIM uses now.
      usage: topUps.find((one) => one.state === "Active")?.usage ?? usage, installation });
  });
