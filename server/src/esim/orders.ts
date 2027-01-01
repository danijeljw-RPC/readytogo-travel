import { randomBytes } from "node:crypto";
import { z } from "zod";
import { codeAlphabet } from "../coupons/coupons.ts";
import type { Services } from "../lib/api.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { type Db, isUniqueViolation } from "../lib/db.ts";
import { isDate } from "../lib/dates.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { isEnough, isPayable } from "./payable.ts";
import { factsOut, planOut, plansIn, versionsOf } from "./shop-plans.ts";
import { offersAt, publishedAt } from "./shop.ts";

// What a customer is offered, and what they say yes to. Prices come from our own lists and never from the caller.

type OrderServices = Pick<Services, "db" | "now">;
/** How long a quote stands. A new price list does not change it meanwhile. */
export const quoteLastsMs = 15 * 60_000;
/** How long an order waits for its payment. */
export const orderWaitsMs = 30 * 60_000;
const mostUnits = 50;

const day = z.string().refine(isDate);
export const quoteBody = z.strictObject({
  currency: z.string().length(3),
  devices: z.array(z.strictObject({
    count: z.int().min(1).max(mostUnits),
    plans: z.array(z.strictObject({
      planId: z.guid().toLowerCase(), versionId: z.int().positive(), places: z.array(z.string().min(2).max(10)).max(300).optional(),
      from: day.optional(), to: day.optional(),
    }).refine(({ from, to }) => (from === undefined) === (to === undefined) && (from === undefined || from <= to!))).min(1).max(mostUnits),
  })).min(1).max(mostUnits),
  /** The trip that it is for. It changes nothing about the order. */
  checkoutId: z.guid().toLowerCase().optional(),
}).refine(({ devices }) => devices.reduce((sum, { count, plans }) => sum + count * plans.length, 0) <= mostUnits);
export const orderBody = z.strictObject({ quoteId: z.guid().toLowerCase(), /** What the customer saw. */ total: z.number().positive(), /** They say that the devices can use eSIMs and are not locked to a provider. */ devicesAreReady: z.literal(true) });
export type QuoteRequest = z.output<typeof quoteBody>;

export type Refusal = { ok: false; status: 400 | 404 | 409; code: string };
const refused = (status: Refusal["status"], code: string): Refusal => ({ ok: false, status, code });
type Made = { ok: true; id: string; isNew: boolean } | Refusal;

/** Offers what was asked for at today's prices. The same key gives the same quote. */
export async function makeQuote({ db, now }: OrderServices, customerId: string, request: QuoteRequest, key: string): Promise<Made> {
  const { currency, devices, checkoutId = null } = request;
  const hash = sha256Hex(JSON.stringify(request));
  const answerBefore = async (): Promise<Made | null> => {
    const earlier = await db.one<{ id: string; hash: string }>(`select id, request_hash as hash from esim.quotes where customer_id = $1 and request_key = $2`, [customerId, key]);
    return !earlier ? null : earlier.hash === hash ? { ok: true, id: earlier.id, isNew: false } : refused(409, "idempotency_conflict");
  };
  const earlier = await answerBefore();
  if (earlier) return earlier;
  if (!isCurrency(currency) || !isPayable(currency)) return refused(400, "currency_invalid");
  if (checkoutId !== null && !(await db.one("select 1 from booking.checkout_sessions where id = $1 and customer_id = $2", [checkoutId, customerId]))) return refused(404, "checkout_not_found");
  const at = now();
  const asked = devices.flatMap(({ plans }) => plans);
  const offers = new Map((await offersAt(db, at, currency, [...new Set(asked.map(({ planId }) => planId))])).map((offer) => [offer.productId, offer]));
  const places = [...new Set(asked.flatMap((plan) => plan.places ?? []))];
  const reach = new Map(places.length === 0 ? [] : (await plansIn(db, at, currency, places, "en-AU")).filter(({ productId }) => offers.has(productId)).map((row) => [row.productId, planOut(row, currency).places]));
  for (const { planId, versionId, places: wanted = [] } of asked) {
    const offer = offers.get(planId);
    if (!offer) return refused(409, "plan_unavailable");
    if (offer.versionId !== versionId) return refused(409, "plan_changed");
    if (!wanted.every((place) => reach.get(planId)?.includes(place))) return refused(400, "place_not_covered");
  }
  const rate = await db.one<{ rate: string | null; asOf: string }>(`select rate::text, as_of as "asOf" from fx.rate($1, 'AUD', $2)`, [currency, at]);
  if (!rate?.rate) return refused(409, "currency_unavailable");
  let device = 0;
  const units = devices.flatMap(({ count, plans }) => Array.from({ length: count }, () => {
    device += 1;
    return plans.map(({ planId, places: wanted = [], from = null, to = null }) => {
      const { versionId, listId, amountMinor } = offers.get(planId)!;
      return { device, productId: planId, versionId, listId, amountMinor, places: [...new Set(wanted)], from, to };
    });
  }).flat()).map((unit, index) => ({ number: index + 1, ...unit }));
  const total = units.reduce((sum, { amountMinor }) => sum + amountMinor, 0);
  if (!Number.isSafeInteger(total) || !isEnough(currency, total, Number(rate.rate))) return refused(409, "amount_not_payable");
  const id = uuidv7(at);
  try {
    await db.transaction(async (tx) => {
      await tx.run(
        `insert into esim.quotes (id, customer_id, request_key, request_hash, currency, total_minor, aud_rate, aud_rate_as_of, total_aud, checkout_session_id, created_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7::numeric, $8, round($6::bigint * power(10::numeric, -$9::integer) * $7::numeric, 2), $10, $11, $12)`,
        [id, customerId, key, hash, currency, total, rate.rate, rate.asOf, digitsOf(currency), checkoutId, at, new Date(at.getTime() + quoteLastsMs)]);
      await tx.run(
        `insert into esim.quote_units (quote_id, number, device, product_id, version_id, list_id, amount_minor, cost, cost_currency, cost_converted, cost_as_of, places, starts_on, ends_on)
         select $1, u.number, u.device, u."productId", u."versionId", u."listId", u."amountMinor", c.amount, c.currency, c.converted, c.as_of, array(select jsonb_array_elements_text(u.places)), u."from", u."to"
           from jsonb_to_recordset($2::jsonb) as u (number integer, device integer, "productId" uuid, "versionId" bigint, "listId" bigint, "amountMinor" bigint, places jsonb, "from" date, "to" date)
           left join (select p.id, c.* from unnest($5::uuid[]) as p (id) cross join lateral esim.cost_in(p.id, $3, $4) c where c.converted is not null) c on c.id = u."productId"`,
        [id, JSON.stringify(units), currency, at, [...offers.keys()]]);
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return (await answerBefore())!;
  }
  return { ok: true, id, isNew: true };
}

interface QuoteRow { id: string; currency: string; totalMinor: number; createdAt: Date; expiresAt: Date; checkoutId: string | null; orderId: string | null }
interface UnitRow { quoteId: string; number: number; device: number; planId: string; versionId: number; amountMinor: number; places: string[]; from: string | null; to: string | null }
const quoteColumns = `q.id, q.currency, q.total_minor as "totalMinor", q.created_at as "createdAt", q.expires_at as "expiresAt", q.checkout_session_id as "checkoutId"`;
/** The units of quotes as their customers see them. What they cost us is not read at all. */
async function unitsOf(db: Db, quotes: Pick<QuoteRow, "id" | "currency">[], locale: string) {
  const rows = await db.query<UnitRow>(
    `select quote_id as "quoteId", number, device, product_id as "planId", version_id as "versionId", amount_minor as "amountMinor", places::text[] as places, starts_on as "from", ends_on as "to"
       from esim.quote_units where quote_id = any($1::uuid[]) order by quote_id, number`, [quotes.map(({ id }) => id)]);
  const versions = new Map((await versionsOf(db, [...new Set(rows.map(({ versionId }) => versionId))], locale)).map((row) => [row.versionId, factsOut(row)]));
  return new Map(quotes.map(({ id, currency }) => [id, rows.filter(({ quoteId }) => quoteId === id).map(({ quoteId: _, amountMinor, ...unit }) => ({ ...unit, amount: amountMinor / 10 ** digitsOf(currency), ...versions.get(unit.versionId)! }))]));
}

/** Null when this customer has no such quote. */
export async function findQuote(db: Db, customerId: string, id: string, locale: string) {
  const row = await db.one<QuoteRow>(`select ${quoteColumns}, o.id as "orderId" from esim.quotes q left join esim.orders o on o.quote_id = q.id where q.id = $1 and q.customer_id = $2`, [id, customerId]);
  if (!row) return null;
  const { totalMinor, ...quote } = row;
  return { ...quote, total: totalMinor / 10 ** digitsOf(row.currency), units: (await unitsOf(db, [row], locale)).get(id)! };
}

const newReference = (): string => `RTGE-${Array.from(randomBytes(8), (byte) => codeAlphabet[byte % codeAlphabet.length]).join("")}`;
/** Makes the one order of a quote, for the price that the customer saw. */
export async function placeOrder({ db, now }: OrderServices, customerId: string, { quoteId, total }: z.output<typeof orderBody>, locale: string): Promise<Made> {
  const quote = await db.one<QuoteRow>(`select ${quoteColumns}, o.id as "orderId" from esim.quotes q left join esim.orders o on o.quote_id = q.id where q.id = $1 and q.customer_id = $2`, [quoteId, customerId]);
  if (!quote) return refused(404, "quote_not_found");
  if (total !== quote.totalMinor / 10 ** digitsOf(quote.currency)) return refused(409, "total_mismatch");
  if (quote.orderId) return { ok: true, id: quote.orderId, isNew: false };
  const at = now();
  if (at >= quote.expiresAt) return refused(409, "quote_expired");
  const units = await db.query<{ number: number; productId: string; versionId: number; amountMinor: number }>(
    `select number, product_id as "productId", version_id as "versionId", amount_minor as "amountMinor" from esim.quote_units where quote_id = $1 order by number`, [quoteId]);
  // The price stands until the quote ends, even if a new price list has none. A plan that was withdrawn, stopped or changed meanwhile is not sold.
  const versions = new Map((await publishedAt(db, at, [...new Set(units.map(({ productId }) => productId))])).map((offer) => [offer.productId, offer.versionId]));
  if (units.some(({ productId }) => !versions.has(productId))) return refused(409, "plan_unavailable");
  if (units.some(({ productId, versionId }) => versions.get(productId) !== versionId)) return refused(409, "plan_changed");
  const id = uuidv7(at);
  const isMade = await db.transaction(async (tx) => {
    const made = await tx.run(
      `insert into esim.orders (id, reference, quote_id, customer_id, locale, status, created_at, pay_until) values ($1, $2, $3, $4, $5, 'AwaitingPayment', $6, $7) on conflict (quote_id) do nothing`,
      [id, newReference(), quoteId, customerId, locale, at, new Date(at.getTime() + orderWaitsMs)]);
    if (made === 0) return false;
    await tx.run(
      `insert into esim.order_units (id, order_id, number, money_minor, points_minor, points) select u.id, $1, u.number, u."amountMinor", 0, 0 from jsonb_to_recordset($2::jsonb) as u (id uuid, number integer, "amountMinor" bigint)`,
      [id, JSON.stringify(units.map(({ number, amountMinor }) => ({ id: uuidv7(at), number, amountMinor })))]);
    return true;
  });
  return isMade ? { ok: true, id, isNew: true } : { ok: true, id: (await db.one<{ id: string }>("select id from esim.orders where quote_id = $1", [quoteId]))!.id, isNew: false };
}

interface OrderRow { id: string; reference: string; quoteId: string; status: "AwaitingPayment"; createdAt: Date; payUntil: Date; currency: string; totalMinor: number; checkoutId: string | null }
const ordersAtOnce = 50;
/** A customer's orders, newest first, or the one that is asked for. */
export async function findOrders(db: Db, customerId: string, locale: string, id: string | null = null) {
  const rows = await db.query<OrderRow>(
    `select o.id, o.reference, o.quote_id as "quoteId", o.status, o.created_at as "createdAt", o.pay_until as "payUntil", q.currency, q.total_minor as "totalMinor", q.checkout_session_id as "checkoutId"
       from esim.orders o join esim.quotes q on q.id = o.quote_id where o.customer_id = $1 and ($2::uuid is null or o.id = $2) order by o.created_at desc, o.id desc limit $3`, [customerId, id, ordersAtOnce]);
  const paid = await db.query<{ orderId: string; id: string; number: number; moneyMinor: number; pointsMinor: number; points: number }>(
    `select order_id as "orderId", id, number, money_minor as "moneyMinor", points_minor as "pointsMinor", points from esim.order_units where order_id = any($1::uuid[])`, [rows.map(({ id: orderId }) => orderId)]);
  const units = await unitsOf(db, rows.map(({ quoteId, currency }) => ({ id: quoteId, currency })), locale);
  return rows.map(({ quoteId, totalMinor, ...order }) => {
    const scale = 10 ** digitsOf(order.currency);
    return {
      ...order, total: totalMinor / scale,
      units: units.get(quoteId)!.map((unit) => {
        const { id: unitId, moneyMinor, pointsMinor, points } = paid.find(({ orderId, number }) => orderId === order.id && number === unit.number)!;
        return { ...unit, id: unitId, money: moneyMinor / scale, pointsValue: pointsMinor / scale, points };
      }),
    };
  });
}
