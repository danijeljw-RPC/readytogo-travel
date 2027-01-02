import { randomBytes } from "node:crypto";
import { z } from "zod";
import { codeAlphabet } from "../coupons/coupons.ts";
import type { Services } from "../lib/api.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { isDate } from "../lib/dates.ts";
import { causeOf, type Db, isUniqueViolation } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { toCents } from "../lib/money.ts";
import { arePointsUsable } from "../rewards/checkout-points.ts";
import { lockMember } from "../rewards/members.ts";
import { lockActive } from "../rewards/payouts.ts";
import { audFor } from "../rewards/points.ts";
import { valueAt } from "../rewards/settings.ts";
import { cruiseBody, readCruise, type SavedCruise, shipPlansIn } from "./cruises.ts";
import { concernsPlan, holdFunds, releaseFunds, reportShortage, type SupplyProblem, validateSupply } from "./funds.ts";
import { addEvent, type EventReason, type OrderStatus } from "./order-events.ts";
import { closePayment, type PaymentServices } from "./payments.ts";
import { isPayable, smallestCharge } from "./payable.ts";
import { holdForUnits, pointsLimits, pointsProblem, type PointsServices, type PricedQuote, releaseUnits, share, worthOfPoints } from "./points.ts";
import { factsOut, hasDataAtHome, planOut, plansIn, versionsOf } from "./shop-plans.ts";
import { offersAt, publishedAt } from "./shop.ts";
import { type Refusal, refused, topUpProblem } from "./top-ups.ts";

// What a customer is offered, and what they say yes to. Prices come from our own lists and never from the caller.

type OrderServices = PointsServices & Pick<Services, "esims" | "esimCruisesEnabled" | "esimTopUpsEnabled">;
/** How long a quote stands. A new price list does not change it meanwhile. */
export const quoteLastsMs = 15 * 60_000;
/** How long an order waits for its payment. */
export const orderWaitsMs = 30 * 60_000;
const mostUnits = 50;
/** Each holds money at the supplier. */
const mostWaiting = 5;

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
  /** The booking or the trip that it is for. They change nothing about the order. */
  checkoutId: z.guid().toLowerCase().optional(), tripId: z.guid().toLowerCase().optional(),
  /** The eSIM that gets one more plan. */
  topUpOf: z.guid().toLowerCase().optional(),
  cruise: cruiseBody.optional(),
}).refine(({ devices }) => devices.reduce((sum, { count, plans }) => sum + count * plans.length, 0) <= mostUnits)
  .refine(({ topUpOf, devices }) => topUpOf === undefined || (devices.length === 1 && devices[0]!.count === 1 && devices[0]!.plans.length === 1));
export const orderBody = z.strictObject({ quoteId: z.guid().toLowerCase(), /** What the customer saw. */ total: z.number().positive(),
  points: z.int().min(0).default(0), /** What is left to pay with money. It has to be there when points are used. */ toPay: z.number().min(0).optional(),
  /** They say that the devices can use eSIMs and are not locked to a provider. An eSIM that gets a top-up is on one already. */ devicesAreReady: z.literal(true).optional(),
}).refine(({ points, toPay }) => points === 0 || toPay !== undefined);
export type QuoteRequest = z.output<typeof quoteBody>;

export { type Refusal } from "./top-ups.ts";
type Made = { ok: true; id: string; isNew: boolean } | Refusal;

/** Offers what was asked for at today's prices. The same key gives the same quote. */
export async function makeQuote(services: OrderServices, customerId: string, request: QuoteRequest, key: string): Promise<Made> {
  const { db, now } = services;
  const { currency, devices, checkoutId = null, tripId = null, topUpOf = null, cruise: described = null } = request;
  const hash = sha256Hex(JSON.stringify(request));
  const answerBefore = async (): Promise<Made | null> => {
    const earlier = await db.one<{ id: string; hash: string }>(`select id, request_hash as hash from esim.quotes where customer_id = $1 and request_key = $2`, [customerId, key]);
    return !earlier ? null : earlier.hash === hash ? { ok: true, id: earlier.id, isNew: false } : refused(409, "idempotency_conflict");
  };
  const earlier = await answerBefore();
  if (earlier) return earlier;
  if (!isCurrency(currency) || !isPayable(currency)) return refused(400, "currency_invalid");
  if (checkoutId !== null && !(await db.one("select 1 from booking.checkout_sessions where id = $1 and customer_id = $2", [checkoutId, customerId]))) return refused(404, "checkout_not_found");
  if (tripId !== null && !(await db.one("select 1 from consumer.trips where id = $1 and customer_id = $2", [tripId, customerId]))) return refused(404, "trip_not_found");
  if (described && !services.esimCruisesEnabled) return refused(404, "cruises_off");
  const cruise = described && await readCruise(db, described);
  if (described && !cruise) return refused(400, "port_unknown");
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
  const onShip = await shipPlansIn(db, at, [...offers.values()].map(({ versionId }) => versionId), cruise);
  if (!onShip.areProven) return refused(409, "plan_unavailable");
  if (topUpOf !== null) {
    const problem = await topUpProblem(services, customerId, topUpOf, asked[0]!.planId);
    if (problem) return problem;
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
  if (!Number.isSafeInteger(total) || total < smallestCharge(currency, rate.rate)) return refused(409, "amount_not_payable");
  const pointsPerAud = arePointsUsable(services) ? await valueAt(db, at) : null;
  const id = uuidv7(at);
  try {
    await db.transaction(async (tx) => {
      await tx.run(
        `insert into esim.quotes (id, customer_id, request_key, request_hash, currency, total_minor, aud_rate, aud_rate_as_of, total_aud, checkout_session_id, created_at, expires_at, points_per_aud, trip_id, top_up_of, cruise)
         values ($1, $2, $3, $4, $5, $6, $7::numeric, $8, round($6::bigint * power(10::numeric, -$9::integer) * $7::numeric, 2), $10, $11, $12, $13, $14, $15, $16)`,
        [id, customerId, key, hash, currency, total, rate.rate, rate.asOf, digitsOf(currency), checkoutId, at, new Date(at.getTime() + quoteLastsMs), pointsPerAud, tripId, topUpOf, cruise && JSON.stringify({ ...cruise, isInPortOnly: !onShip.hasAny } satisfies SavedCruise)]);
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

interface QuoteRow { id: string; currency: string; totalMinor: number; createdAt: Date; expiresAt: Date; checkoutId: string | null; tripId: string | null; topUpOf: string | null; cruise: SavedCruise | null; orderId: string | null }
interface UnitRow { quoteId: string; number: number; device: number; planId: string; versionId: number; amountMinor: number; places: string[]; /** Those that are not its own. */ away: string[]; from: string | null; to: string | null }
const quoteColumns = `q.id, q.currency, q.total_minor as "totalMinor", q.created_at as "createdAt", q.expires_at as "expiresAt", q.checkout_session_id as "checkoutId", q.trip_id as "tripId", q.top_up_of as "topUpOf", q.cruise`;
/** The units of quotes as their customers see them. What they cost us is not read at all. */
async function unitsOf(db: Db, quotes: Pick<QuoteRow, "id" | "currency">[], locale: string) {
  const rows = await db.query<UnitRow>(
    `select u.quote_id as "quoteId", u.number, u.device, u.product_id as "planId", u.version_id as "versionId", u.amount_minor as "amountMinor", u.places::text[] as places, u.starts_on as "from", u.ends_on as "to",
            array(select place::text from unnest(u.places) place where not exists (select 1 from esim.coverage_countries c left join esim.place_codes m on m.supplier_code = c.code
                   where c.coverage_id = v.coverage_id and c.kind = 'Base' and coalesce(m.place_code, c.code) = place)) as away
       from esim.quote_units u join esim.product_versions v on v.id = u.version_id where u.quote_id = any($1::uuid[]) order by u.quote_id, u.number`, [quotes.map(({ id }) => id)]);
  const versions = new Map((await versionsOf(db, [...new Set(rows.map(({ versionId }) => versionId))], locale)).map((row) => [row.versionId, { facts: factsOut(row), isHome: hasDataAtHome(row) }]));
  return new Map(quotes.map(({ id, currency }) => [id, rows.filter(({ quoteId }) => quoteId === id).map(({ quoteId: _, amountMinor, away, ...unit }) => {
    const { facts, isHome } = versions.get(unit.versionId)!;
    return { ...unit, roamingPlaces: isHome ? away : unit.places, amount: amountMinor / 10 ** digitsOf(currency), ...facts };
  })]));
}

/** Null when this customer has no such quote. */
export async function findQuote(db: Db, customerId: string, id: string, locale: string) {
  const row = await db.one<QuoteRow>(`select ${quoteColumns}, o.id as "orderId" from esim.quotes q left join esim.orders o on o.quote_id = q.id where q.id = $1 and q.customer_id = $2`, [id, customerId]);
  if (!row) return null;
  const { totalMinor, ...quote } = row;
  return { ...quote, total: totalMinor / 10 ** digitsOf(row.currency), units: (await unitsOf(db, [row], locale)).get(id)! };
}

const ownQuote = (db: Db, customerId: string, id: string) => db.one<PricedQuote & { id: string; expiresAt: Date; orderId: string | null; topUpOf: string | null; planId: string; cruise: SavedCruise | null }>(
  `select q.id, q.currency, q.total_minor as "totalMinor", q.aud_rate::text as "audRate", q.points_per_aud as "pointsPerAud", q.expires_at as "expiresAt", o.id as "orderId",
          q.top_up_of as "topUpOf", q.cruise, (select product_id from esim.quote_units where quote_id = q.id order by number limit 1) as "planId"
     from esim.quotes q left join esim.orders o on o.quote_id = q.id where q.id = $1 and q.customer_id = $2`, [id, customerId]);

/** What the customer's points can do for a quote, and what these many would. Null when this customer has no such quote. */
export async function pointsForQuote(services: OrderServices, customerId: string, quoteId: string, points: number | null) {
  const quote = await ownQuote(services.db, customerId, quoteId);
  if (!quote) return null;
  const scale = 10 ** digitsOf(quote.currency);
  const found = await pointsLimits(services, customerId, quote);
  const { balance } = found.ok ? found.limits : found;
  const choice = () => {
    if (!found.ok || points === null) return null;
    const reasonCode = pointsProblem(found.limits, points);
    const value = reasonCode ? 0 : worthOfPoints(quote, points);
    return { points, reasonCode, value: value / scale, toPay: (quote.totalMinor - value) / scale };
  };
  return {
    currency: quote.currency, total: quote.totalMinor / scale, balance, pointsPerAud: quote.pointsPerAud, reasonCode: found.ok ? null : found.code,
    smallest: found.ok ? found.limits.smallest : null, largestWithPayment: found.ok ? found.limits.largestWithPayment : null, all: found.ok ? found.limits.all : null, choice: choice(),
  };
}

const newReference = (): string => `RTGE-${Array.from(randomBytes(8), (byte) => codeAlphabet[byte % codeAlphabet.length]).join("")}`;
/** Makes the one order of a quote, for the price that the customer saw, and holds the points that they chose. */
export async function placeOrder(services: OrderServices, customerId: string, { quoteId, total, points, toPay, devicesAreReady }: z.output<typeof orderBody>, locale: string): Promise<Made> {
  const { db, now } = services;
  const quote = await ownQuote(db, customerId, quoteId);
  if (!quote) return refused(404, "quote_not_found");
  if (!devicesAreReady && quote.topUpOf === null) return refused(400, "devices_unconfirmed");
  const scale = 10 ** digitsOf(quote.currency);
  if (total !== quote.totalMinor / scale) return refused(409, "total_mismatch");
  // Without what is refused anyway, so that the supplier is not asked for nothing.
  const canBePlaced = quote.orderId === null && now() < quote.expiresAt;
  if (canBePlaced && quote.cruise !== null && !services.esimCruisesEnabled) return refused(409, "plan_unavailable");
  const unfit = canBePlaced && quote.topUpOf !== null ? await topUpProblem(services, customerId, quote.topUpOf, quote.planId) : null;
  if (unfit) return unfit;
  const supply = canBePlaced ? await validateSupply(services, quoteId, "Order") : null;
  const at = now();
  let isShort = false;
  const made = await db.transaction<Made>(async (tx) => {
    // The customer before the member, as everywhere. An account that is being closed orders nothing.
    if (!(await lockActive(tx, customerId))) return refused(409, "profile_required");
    if (points > 0) await lockMember(tx, customerId);
    const placed = await tx.one<{ id: string; points: number }>(
      "select o.id, (select sum(points) from esim.order_units where order_id = o.id) as points from esim.orders o where o.quote_id = $1", [quoteId]);
    if (placed) return placed.points === points ? { ok: true, id: placed.id, isNew: false } : refused(409, "order_already_placed");
    if (at >= quote.expiresAt) return refused(409, "quote_expired");
    if (!supply) return refused(409, "supply_unavailable");
    if (!supply.ok) return supplyRefused(supply.problem);
    const { waiting } = (await tx.one<{ waiting: number }>("select count(*) as waiting from esim.orders where customer_id = $1 and status = 'AwaitingPayment'", [customerId]))!;
    if (waiting >= mostWaiting) return refused(409, "too_many_open_orders");
    const units = await tx.query<{ number: number; productId: string; versionId: number; amountMinor: number }>(
      `select number, product_id as "productId", version_id as "versionId", amount_minor as "amountMinor" from esim.quote_units where quote_id = $1 order by number`, [quoteId]);
    // The price stands until the quote ends, even if a new price list has none. A plan that was withdrawn, stopped or changed meanwhile is not sold.
    const versions = new Map((await publishedAt(tx, at, [...new Set(units.map(({ productId }) => productId))])).map((offer) => [offer.productId, offer.versionId]));
    if (units.some(({ productId }) => !versions.has(productId))) return refused(409, "plan_unavailable");
    if (units.some(({ productId, versionId }) => versions.get(productId) !== versionId)) return refused(409, "plan_changed");
    // What proves that a plan works on the ship may have been withdrawn.
    if (!(await shipPlansIn(tx, at, [...versions.values()], quote.cruise)).areProven) return refused(409, "plan_unavailable");
    let worth = 0;
    if (points > 0) {
      const found = await pointsLimits({ ...services, db: tx }, customerId, quote);
      const problem = found.ok ? pointsProblem(found.limits, points) : found.code;
      if (problem) return refused(409, problem);
      worth = worthOfPoints(quote, points);
    }
    if (toPay !== undefined && toPay !== (quote.totalMinor - worth) / scale) return refused(409, "total_mismatch");
    const amounts = units.map(({ amountMinor }) => amountMinor);
    const [values, shares] = [share(worth, amounts), share(points, amounts)];
    const inAud = share(points === 0 ? 0 : toCents(audFor(points, quote.pointsPerAud!)), shares);
    const rows = units.map(({ number, amountMinor }, index) => ({ id: uuidv7(at), number, money: amountMinor - values[index]!, worth: values[index]!, points: shares[index]!, cents: inAud[index]! }));
    const id = uuidv7(at);
    // Nothing is left to pay: no payment is asked for, and the eSIMs can be delivered.
    const status = worth === quote.totalMinor ? "Paid" : "AwaitingPayment";
    await tx.run("insert into esim.orders (id, reference, quote_id, customer_id, locale, status, created_at, pay_until) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [id, newReference(), quoteId, customerId, locale, status, at, new Date(at.getTime() + orderWaitsMs)]);
    await tx.run(
      `insert into esim.order_units (id, order_id, number, money_minor, points_minor, points, points_aud) select u.id, $1, u.number, u.money, u.worth, u.points, u.cents / 100.0
         from jsonb_to_recordset($2::jsonb) as u (id uuid, number integer, money bigint, worth bigint, points bigint, cents bigint)`, [id, JSON.stringify(rows)]);
    await addEvent(tx, id, status, status === "Paid" ? "paid_with_points" : "placed", "customer", at);
    await holdForUnits(tx, customerId, rows.map((row) => ({ unitId: row.id, points: row.points })), at);
    if (!(await holdFunds(tx, id, supply.validation))) throw new FundsShort();
    return { ok: true, id, isNew: true };
  }).catch((error: unknown): Made => {
    if (!(error instanceof FundsShort)) throw error;
    isShort = true;
    return supplyRefused("funds_short");
  });
  if (isShort && supply?.ok) await reportShortage(services, supply.validation.accountId);
  return made;
}
/** Takes back everything that was done for the order. */
class FundsShort extends Error {}
/** Customers do not hear why. */
const supplyRefused = (problem: SupplyProblem): Refusal => refused(409, concernsPlan(problem) ? "plan_unavailable" : "supply_unavailable");

/** Ends an order that still waits for its payment, and gives its points back. False when it does not wait any more, or may still be paid. */
async function endOrder(services: PaymentServices, orderId: string, customerId: string, status: "Cancelled" | "Expired", reason: EventReason, by: string): Promise<boolean> {
  const { db, now } = services;
  if (await closePayment(services, orderId) !== "closed") return false;
  return db.transaction(async (tx) => {
    await lockMember(tx, customerId);
    await tx.one("select id from esim.orders where id = $1 for update", [orderId]);
    // Another tab has opened one since.
    if (await tx.one("select 1 from esim.payments where order_id = $1 and status <> 'Cancelled'", [orderId])) return false;
    if (await tx.run("update esim.orders set status = $2 where id = $1 and status = 'AwaitingPayment'", [orderId, status]) === 0) return false;
    const at = now();
    await addEvent(tx, orderId, status, reason, by, at);
    await releaseFunds(tx, orderId, at);
    await releaseUnits(tx, customerId, await tx.query(`select id as "unitId", points from esim.order_units where order_id = $1 order by number`, [orderId]), at);
    return true;
  });
}
/** Null when it is cancelled now. */
export async function cancelOrder(services: PaymentServices, customerId: string, id: string): Promise<Refusal | null> {
  const find = () => services.db.one<{ status: OrderStatus }>("select status from esim.orders where id = $1 and customer_id = $2", [id, customerId]);
  if (!(await find())) return refused(404, "order_not_found");
  await endOrder(services, id, customerId, "Cancelled", "customer_cancelled", "customer");
  const { status } = (await find())!;
  return status === "Cancelled" ? null : refused(409, status === "AwaitingPayment" ? "payment_in_progress" : "order_not_cancellable");
}
/** Ends the orders that nobody paid for in time. One that still waits for its bank goes to the back, so that it never keeps others from their turn. */
export async function expireOrders(services: PaymentServices, atOnce = 100): Promise<void> {
  const { db, now } = services;
  const late = await db.query<{ id: string; customerId: string }>(
    `select o.id, o.customer_id as "customerId" from esim.orders o left join esim.order_expiry_tries t on t.order_id = o.id
      where o.status = 'AwaitingPayment' and o.pay_until <= $1 order by coalesce(t.tried_at, o.pay_until), o.id limit $2`, [now(), atOnce]);
  for (const { id, customerId } of late) {
    await db.run("insert into esim.order_expiry_tries (order_id, tried_at) values ($1, $2) on conflict (order_id) do update set tried_at = excluded.tried_at", [id, now()]);
    await endOrder(services, id, customerId, "Expired", "not_paid_in_time", "system").catch((error: unknown) =>
      console.error(JSON.stringify({ message: "an eSIM order could not be ended", orderId: id, ...causeOf(error) })));
  }
}

interface OrderRow { id: string; reference: string; quoteId: string; status: OrderStatus; createdAt: Date; payUntil: Date; currency: string; totalMinor: number; checkoutId: string | null; tripId: string | null; topUpOf: string | null; cruise: SavedCruise | null; isPaymentProcessing: boolean }
const ordersAtOnce = 50;
/** A customer's newest orders, or every one that is paid. Or one of them, or all of a trip, or the top-ups of an eSIM. */
export async function findOrders(db: Db, customerId: string, locale: string, { id = null, tripId = null, topUpOf = null, isPaid = false }: { id?: string | null; tripId?: string | null; topUpOf?: string | null; isPaid?: boolean } = {}) {
  const rows = await db.query<OrderRow>(
    `select o.id, o.reference, o.quote_id as "quoteId", o.status, o.created_at as "createdAt", o.pay_until as "payUntil", q.currency, q.total_minor as "totalMinor", q.checkout_session_id as "checkoutId", q.trip_id as "tripId", q.top_up_of as "topUpOf", q.cruise,
            exists (select 1 from esim.payments p where p.order_id = o.id and p.status = 'Processing') as "isPaymentProcessing"
       from esim.orders o join esim.quotes q on q.id = o.quote_id where o.customer_id = $1 and ($2::uuid is null or o.id = $2) and ($4::boolean is false or o.status = 'Paid') and ($5::uuid is null or q.trip_id = $5) and ($6::uuid is null or q.top_up_of = $6) order by o.created_at desc, o.id desc limit $3`, [customerId, id, isPaid || tripId ? null : ordersAtOnce, isPaid, tripId, topUpOf]);
  const paid = await db.query<{ orderId: string; id: string; number: number; moneyMinor: number; pointsMinor: number; points: number; delivery: "Preparing" | "Ready" | "Failed" | null; moneyBack: number; pointsBack: number; isOnItsWay: boolean }>(
    `select u.order_id as "orderId", u.id, u.number, u.money_minor as "moneyMinor", u.points_minor as "pointsMinor", u.points,
            case when f.id is null then null when f.status = 'Delivered' then 'Ready' when f.status = 'Failed' then 'Failed' else 'Preparing' end as delivery,
            case when f.status = 'Failed' then u.money_minor else coalesce(r.money, 0) end as "moneyBack",
            case when f.status = 'Failed' then u.points else (select coalesce(sum(e.available), 0) from rewards.entries e where e.esim_unit_id = u.id and e.kind = 'Returned') + coalesce(r.points, 0) end as "pointsBack",
            coalesce(r."isOpen", false) or (f.status = 'Failed' and coalesce(r.money, 0) < u.money_minor) as "isOnItsWay"
       from esim.order_units u left join esim.fulfilments f on f.id = u.id
       left join lateral (select sum(r.money_minor) filter (where r.status <> 'Failed') as money, sum(r.points) filter (where r.ended_at is null) as points, bool_or(r.ended_at is null) as "isOpen" from esim.refunds r where r.unit_id = u.id) r on true
      where u.order_id = any($1::uuid[])`, [rows.map(({ id: orderId }) => orderId)]);
  const units = await unitsOf(db, rows.map(({ quoteId, currency }) => ({ id: quoteId, currency })), locale);
  return rows.map(({ quoteId, totalMinor, ...order }) => {
    const scale = 10 ** digitsOf(order.currency);
    const own = paid.filter(({ orderId }) => orderId === order.id);
    const sum = (part: "moneyMinor" | "points") => own.reduce((total, unit) => total + unit[part], 0);
    return {
      ...order, total: totalMinor / scale, toPay: sum("moneyMinor") / scale, points: sum("points"),
      units: units.get(quoteId)!.map((unit) => {
        const { id: unitId, moneyMinor, pointsMinor, points, delivery, moneyBack, pointsBack, isOnItsWay } = own.find(({ number }) => number === unit.number)!;
        return { ...unit, id: unitId, money: moneyMinor / scale, pointsValue: pointsMinor / scale, points, delivery,
          refund: moneyBack + pointsBack === 0 ? null : { money: moneyBack / scale, points: pointsBack, isComplete: !isOnItsWay } };
      }),
    };
  });
}
