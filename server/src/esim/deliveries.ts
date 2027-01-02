import { caseKey, openCase } from "../booking/cases.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import type { Services } from "../lib/api.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import type { Db } from "../lib/db.ts";
import { keyedHash, seal, unseal } from "../lib/protect.ts";
import { claimNext, retryAt } from "../lib/queue.ts";
import { lockMember } from "../rewards/members.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { InstallDetails, SupplierOrder } from "./esim-go.ts";
import { concernsPlan, fundSettings, recheckProduct, recheckSupply, takeFromHold } from "./funds.ts";
import { accountOf, lastPriceCheck } from "./imports.ts";
import { refundUndelivered } from "./refunds.ts";
import { redeemUnits, releaseUnits } from "./points.ts";
import { findTopUp, readState, saveTopUp } from "./states.ts";
import { isCompatible } from "./top-ups.ts";

// Gets every paid eSIM from the supplier, each with an order of its own. The supplier takes no number of ours and does not notice a repeat,
// so after a lost answer we look for the order there. We never just order again.

export type DeliveryServices = Pick<Services, "db" | "now" | "esims" | "payments">;
const minute = 60_000;
/** Staff hear of an eSIM that is not there after this long. */
const tellAfterMs = 15 * minute;
/** An order is looked for around the time that we asked: their clock can be a little off, and they may have been slow. */
const before = 2 * minute;
const after = 10 * minute;
/** So two orders of the same product are never looked for in the same minutes. */
const apartMs = before + after + 3 * minute;
const lookForMs = 2 * 60 * minute;
const detailsWithinMs = 30 * minute;
/** With these the supplier has surely not ordered anything. */
const refusals = new Set([400, 401, 403, 404, 422, 429]);
const mostRefusals = 3;
const runsForMs = 45_000;
/** After this long staff decide whether the customer still has to wait. */
const givesUpAfterMs = 24 * 60 * minute;

interface Item { id: string; order_id: string; attempts: number; created_at: Date }
interface Unit extends Item {
  reference: string; customerId: string; quoteId: string; productId: string; sku: string; points: number;
  attemptId: number | null; attemptStatus: "Started" | "Unclear" | "Ordered" | null; startedAt: Date | null; supplierReference: string | null; refused: number;
  /** The eSIM that this is a top-up for, and its number. */
  topUpOf: string | null; iccid: string | null;
}
const unitSql = `
  select f.id, f.order_id, f.attempts, f.created_at, o.reference, o.customer_id as "customerId", o.quote_id as "quoteId", p.id as "productId", p.sku, u.points,
         s.id as "attemptId", s.status as "attemptStatus", s.started_at as "startedAt", s.reference as "supplierReference",
         (select count(*) from esim.supplier_orders r where r.unit_id = f.id and r.status = 'Refused' and r.failure = 'refused') as refused, e.unit_id as "topUpOf", e.iccid
    from esim.fulfilments f join esim.orders o on o.id = f.order_id join esim.order_units u on u.id = f.id
    join esim.quote_units q on q.quote_id = o.quote_id and q.number = u.number join esim.products p on p.id = q.product_id
    join esim.quotes a on a.id = o.quote_id left join esim.delivered_esims e on e.unit_id = a.top_up_of
    left join esim.supplier_orders s on s.unit_id = f.id and s.status in ('Started', 'Unclear', 'Ordered')
   where f.id = $1`;
const findUnit = (db: Db, id: string) => db.one<Unit>(unitSql, [id]);

export async function deliverEsims(services: DeliveryServices, limit = 50): Promise<void> {
  const { db, now, esims } = services;
  await sealAgain(services);
  if (!esims.client || !esims.isBuyingOn) {
    // Customers have paid all the same.
    const reason = "esim_delivery_waiting";
    // Those that staff know of are left out, so that the next ones get their turn. The key is the one that `caseKey` makes.
    for (const unit of await db.query<{ id: string; order_id: string }>(
      `select f.id, f.order_id from esim.fulfilments f where f.ended_at is null and f.created_at <= $1 and not exists (select 1 from booking.operational_cases c where c.resolved_at is null
          and c.dedupe_key = 'esim-unit:' || upper(encode(sha256(convert_to(f.id::text || chr(31) || $2, 'UTF8')), 'hex'))) order by f.created_at, f.id limit $3`, [new Date(now().getTime() - tellAfterMs), reason, limit])) {
      await openCase(db, now(), unitCase(unit, reason));
    }
    return;
  }
  const startedAt = Date.now();
  for (let count = 0; count < limit && Date.now() - startedAt < runsForMs; count++) {
    const item = await claimNext<Item>(db, "esim.fulfilments", "next_attempt_at", now());
    if (!item) return;
    // Anything that nobody thought of leaves the claim to run out. What was asked for is saved by then.
    await deliver(services, (await findUnit(db, item.id))!).catch((error: unknown) =>
      console.error(JSON.stringify({ message: "eSIM delivery failed", unitId: item.id, orderId: item.order_id, error: error instanceof Error ? error.name : "unknown" })));
  }
}

const sameCase = (unitId: string, reason: string) => ({ scope: "esim-unit", key: [unitId], reason });
const unitCase = ({ id, order_id }: Pick<Unit, "id" | "order_id">, reason: string) => ({ ...sameCase(id, reason), componentId: null, esimOrderId: order_id, category: "EsimDelivery" });
/** Tries again later. */
async function wait({ db, now }: DeliveryServices, unit: Unit, reason: string, at: Date = retryAt(unit.attempts, now())): Promise<void> {
  await db.transaction(async (tx) => {
    const isOurs = await tx.run(
      "update esim.fulfilments set status = 'Retrying', reason = $3, next_attempt_at = $4, lease_owner = null, lease_expires_at = null where id = $1 and status = 'Processing' and attempts = $2", [unit.id, unit.attempts, reason, at]) > 0;
    if (isOurs && now().getTime() - unit.created_at.getTime() >= tellAfterMs) await openCase(tx, now(), unitCase(unit, "esim_delivery_waiting"));
  });
}
/** Waits for something that has nothing to do with this eSIM, such as money at the supplier. */
const waitForSupply = (services: DeliveryServices, unit: Unit, reason: string): Promise<void> =>
  (services.now().getTime() - unit.created_at.getTime() >= givesUpAfterMs ? hold(services, unit, "esim_delivery_waiting") : wait(services, unit, reason));
/** Leaves it to staff. */
async function hold({ db, now }: DeliveryServices, unit: Unit, reason: string): Promise<void> {
  await db.transaction(async (tx) => {
    const isOurs = await tx.run(
      "update esim.fulfilments set status = 'Held', reason = $3, next_attempt_at = null, lease_owner = null, lease_expires_at = null where id = $1 and status = 'Processing' and attempts = $2", [unit.id, unit.attempts, reason]) > 0;
    if (isOurs) await openCase(tx, now(), unitCase(unit, reason));
  });
}

/** Whether the customer's money is still ours, or staff have seen that it is not and deliver all the same. */
const isStillPaid = async (tx: Db, { id, order_id }: Pick<Unit, "id" | "order_id">): Promise<boolean> => !(await tx.one(
  `select 1 from (select greatest((select max(p.updated_at) from esim.payments p where p.order_id = $1), (select max(r.created_at) from esim.refunds r where r.unit_id = $2)) as at) changed
    where (not esim.payment_is_sound($1) or exists (select 1 from esim.refunds r where r.unit_id = $2 and r.status <> 'Failed'))
      and not exists (select 1 from esim.fulfilment_actions a where a.unit_id = $2 and a.action = 'Retry' and a.created_at >= changed.at)`, [order_id, id]));

async function deliver(services: DeliveryServices, unit: Unit): Promise<void> {
  const { db, now } = services;
  if (unit.attemptStatus === "Ordered") return readDetails(services, unit);
  if (unit.attemptStatus) return findOrder(services, unit);
  if (!(await isStillPaid(db, unit))) return hold(services, unit, "esim_payment_reversed");

  const problem = await supplyProblem(services, unit);
  if (problem === "not_orderable") return refused(services, unit, null);
  if (problem) return waitForSupply(services, unit, problem);

  if (unit.iccid) {
    // So that its first plan is known apart from this one. And it may have changed since this was paid for.
    await readState(services, unit.topUpOf!);
    const fits = await isCompatible(services, unit.iccid, unit.sku);
    if (fits === null) return waitForSupply(services, unit, "supplier_unavailable");
    if (!fits) return db.transaction((tx) => giveUp(tx, unit.id, "top_up_incompatible", now()));
  }

  const accountId = await accountOf(db, services.esims, now());
  const attemptId = await db.transaction(async (tx) => {
    await tx.one("select id from esim.supplier_accounts where id = $1 for update", [accountId]);
    // The bank may have asked for the money back while we looked.
    await tx.one("select id from esim.payments where order_id = $1 and status = 'Succeeded' for update", [unit.order_id]);
    if (!(await isStillPaid(tx, unit))) return null;
    const at = now();
    const isBusy = await tx.one("select 1 from esim.supplier_orders where account_id = $1 and sku = $2 and status in ('Started', 'Unclear') and started_at > $3", [accountId, unit.sku, new Date(at.getTime() - apartMs)]);
    if (isBusy) return undefined;
    return (await tx.one<{ id: number }>(
      `insert into esim.supplier_orders (unit_id, account_id, sku, status, started_at) select $1, $2, $3, 'Started', $4
         where exists (select 1 from esim.fulfilments where id = $1 and status = 'Processing' and attempts = $5)
       on conflict (unit_id) where status in ('Started', 'Unclear', 'Ordered') do nothing returning id`, [unit.id, accountId, unit.sku, at, unit.attempts]))?.id;
  });
  if (attemptId === null) return hold(services, unit, "esim_payment_reversed");
  if (attemptId === undefined) return wait(services, unit, "supplier_busy", new Date(now().getTime() + minute));

  let order: SupplierOrder;
  try {
    order = await services.esims.client!.buy(unit.sku, unit.iccid ?? undefined);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    if (error.status !== null && refusals.has(error.status)) return refused(services, { ...unit, attemptId }, error);
    await db.run("update esim.supplier_orders set status = 'Unclear', failure = 'no_answer' where id = $1 and status = 'Started'", [attemptId]);
    return wait(services, unit, "order_unclear", new Date(now().getTime() + minute));
  }
  return keepOrder(services, { ...unit, attemptId, startedAt: now() }, order);
}

/** Whether the supplier would still deliver what is left of the order. That is asked once for all its eSIMs, and for this one alone when one of them cannot be had. */
async function supplyProblem(services: DeliveryServices, { order_id, quoteId, sku }: Unit): Promise<string | null> {
  const { db, now, esims } = services;
  // Staff may have stopped everything since.
  if ((await fundSettings(db, await accountOf(db, esims, now())))[0]?.isStopped) return "stopped";
  const isFresh = await services.db.one(
    `select 1 from esim.fund_holds h join esim.validations v on v.id = h.validation_id
      where h.order_id = $1 and h.outcome is null and v.quote_id = $2 and v.purpose = 'Procurement' and v.problem is null and v.created_at > $3 and (v.sku is null or v.sku = $4)`,
    [order_id, quoteId, new Date(services.now().getTime() - 5 * minute), sku]);
  if (isFresh) return null;
  const problem = await recheckSupply(services, order_id, "Procurement");
  if (!problem || !concernsPlan(problem)) return problem;
  return recheckProduct(services, order_id, quoteId, sku);
}

/** The supplier said no, so nothing was bought. After a few times the customer does not get it. */
async function refused(services: DeliveryServices, unit: Unit, error: SupplierError | null): Promise<void> {
  const { db, now } = services;
  const isAboutUs = error !== null && [401, 403, 429].includes(error.status!);
  const failure = isAboutUs ? (error.status === 429 ? "supplier_unavailable" : "supplier_unauthorised") : "refused";
  const at = now();
  if (unit.attemptId) await db.run("update esim.supplier_orders set status = 'Refused', failure = $2, ended_at = $3 where id = $1 and status = 'Started'", [unit.attemptId, failure, at]);
  else {
    await db.run("insert into esim.supplier_orders (unit_id, account_id, sku, status, failure, started_at, ended_at) values ($1, $2, $3, 'Refused', $4, $5, $5)",
      [unit.id, await accountOf(db, services.esims, at), unit.sku, failure, at]);
  }
  if (isAboutUs) return waitForSupply(services, unit, failure);
  const times = unit.refused + 1;
  if (times < mostRefusals) return wait(services, unit, "refused", new Date(at.getTime() + times * 15 * minute));
  await db.transaction((tx) => giveUp(tx, unit.id, "refused", at));
}

/** Writes down what the supplier made, and passes it on once it can be installed. */
async function keepOrder(services: DeliveryServices, unit: Unit, order: SupplierOrder, spentAt: Date = services.now()): Promise<void> {
  const { db, now } = services;
  const { reference } = order;
  if (!reference) {
    await db.run("update esim.supplier_orders set status = 'Unclear', failure = 'no_reference' where id = $1 and status = 'Started'", [unit.attemptId]);
    return wait(services, unit, "order_unclear", new Date(now().getTime() + minute));
  }
  const cost = await costOf(services, order);
  await db.transaction((tx) => markOrdered(tx, unit, { reference, ...cost, spentAt }, now()));
  if (unit.iccid) {
    if (order.lines.some(({ esims }) => esims.some(({ iccid }) => iccid !== null && iccid !== unit.iccid))) return hold(services, unit, "esim_topped_up_elsewhere");
    return confirmTopUp(services, { ...unit, supplierReference: reference });
  }
  const details = detailsIn(order, unit.sku);
  return details ? handOver(services, unit, details) : notReady(services, unit);
}
/** From now on the eSIM counts as spent money, and its order no longer holds any for it. */
async function markOrdered(tx: Db, { order_id, productId, attemptId }: Unit, { reference, currency, cost, spentAt }: { reference: string; currency: string | null; cost: number | null; spentAt: Date }, at: Date): Promise<void> {
  const asked = await tx.one<{ accountId: number }>(`select account_id as "accountId" from esim.supplier_orders where id = $1 and status in ('Started', 'Unclear') for update`, [attemptId]);
  if (!asked) return;
  const held = await takeFromHold(tx, order_id, asked.accountId, productId, at);
  await tx.run("update esim.supplier_orders set status = 'Ordered', reference = $2, currency = $3, cost = $4, held = $5, spent_at = $6, ended_at = $7, failure = null where id = $1",
    [attemptId, reference, currency, cost, held, spentAt, at]);
}
/** When the supplier took the money for an order that we only saw later. Its clock can be a little off. */
const spentAtOf = ({ createdAt }: SupplierOrder, at: Date): Date => (createdAt ? new Date(Math.min(createdAt.getTime() + before, at.getTime())) : at);
/** What the supplier took for it. Nothing when it cannot be read. */
async function costOf({ db, now, esims }: DeliveryServices, { currency, total }: SupplierOrder): Promise<{ currency: string | null; cost: number | null }> {
  const prices = await lastPriceCheck(db, await accountOf(db, esims, now()));
  if (currency === null || !isCurrency(currency) || total === null || total < 0 || !prices?.unit || prices.currency !== currency) return { currency: null, cost: null };
  return { currency, cost: total / (prices.unit === "Minor" ? 10 ** digitsOf(currency) : 1) };
}
const isWhole = ({ iccid, matchingId, smdpAddress }: InstallDetails): boolean => /^\d{18,22}$/.test(iccid ?? "") && !!matchingId && !!smdpAddress;
/** Only when the order is for one of this product, with one eSIM. */
function detailsIn({ lines }: SupplierOrder, sku: string): InstallDetails | null {
  const [line, ...others] = lines;
  const [esim, ...more] = line?.esims ?? [];
  return line && others.length === 0 && line.sku === sku && line.quantity === 1 && esim && more.length === 0 && isWhole(esim) ? esim : null;
}
/** An eSIM can take some minutes until it is there. */
const notReady = (services: DeliveryServices, unit: Unit) =>
  (services.now().getTime() - unit.startedAt!.getTime() >= detailsWithinMs ? hold(services, unit, "esim_details_missing") : wait(services, unit, "esim_not_ready", new Date(services.now().getTime() + minute)));

/** A top-up only counts once the supplier shows it on the customer's own eSIM. */
async function confirmTopUp(services: DeliveryServices, unit: Unit): Promise<void> {
  const { db, esims } = services;
  let plan: Awaited<ReturnType<typeof findTopUp>>;
  try {
    plan = await findTopUp(esims.client!, db, { esimUnitId: unit.topUpOf!, iccid: unit.iccid!, sku: unit.sku, reference: unit.supplierReference!, since: unit.startedAt! });
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    plan = null;
  }
  return plan ? handOver(services, unit, plan) : notReady(services, unit);
}
async function readDetails(services: DeliveryServices, unit: Unit): Promise<void> {
  if (unit.iccid) return confirmTopUp(services, unit);
  const client = services.esims.client!;
  let details: InstallDetails | null;
  try {
    details = detailsIn(await client.order(unit.supplierReference!), unit.sku);
    if (!details) {
      const [only, ...others] = await client.installDetails(unit.supplierReference!);
      details = only && others.length === 0 && isWhole(only) ? only : null;
    }
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    details = null;
  }
  return details ? handOver(services, unit, details) : notReady(services, unit);
}

/** Looks among the supplier's orders for one that could be ours. Only a single one that is nobody else's is taken. */
async function findOrder(services: DeliveryServices, unit: Unit): Promise<void> {
  const { db, now } = services;
  await db.run("update esim.supplier_orders set status = 'Unclear', failure = 'no_answer' where id = $1 and status = 'Started'", [unit.attemptId]);
  const started = unit.startedAt!.getTime();
  let found: SupplierOrder[] | null;
  try {
    const answer = await services.esims.client!.orders(new Date(started - before), new Date(started + after));
    found = answer === "too_many" ? null : answer;
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    found = null;
  }
  if (found) {
    const taken = new Set((await db.query<{ iccid: string }>("select iccid from esim.delivered_esims where iccid = any($1::text[])", [found.flatMap(({ lines }) => lines.flatMap(({ esims }) => esims.flatMap(({ iccid }) => iccid ?? [])))])).map(({ iccid }) => iccid));
    const alike = found.filter(({ reference, createdAt, lines: [line, ...others] }) =>
      reference && createdAt && createdAt.getTime() >= started - before && createdAt.getTime() <= started + after && line && others.length === 0 && line.sku === unit.sku && line.quantity === 1
      // One for another eSIM is not ours, and a new eSIM is none that somebody has already.
      && line.esims.every(({ iccid }) => iccid === null || (unit.iccid ? iccid === unit.iccid : !taken.has(iccid))));
    const known = new Set((await db.query<{ reference: string }>("select reference from esim.supplier_orders where reference = any($1::text[])", [alike.map(({ reference }) => reference)])).map(({ reference }) => reference));
    const ours = alike.filter(({ reference }) => !known.has(reference!));
    if (ours.length === 1) return keepOrder(services, unit, ours[0]!, spentAtOf(ours[0]!, now()));
    if (ours.length > 1) return hold(services, unit, "esim_order_unclear");
  }
  // Not seeing it is no proof that it was not made. Staff look in the supplier's portal before anything is bought again.
  return now().getTime() - started >= lookForMs ? hold(services, unit, "esim_order_unclear") : wait(services, unit, "order_unclear");
}

type TopUp = NonNullable<Awaited<ReturnType<typeof findTopUp>>>;
const purpose = "esim-install";
/** Tells which key something was encrypted with. */
export const markOf = (secret: string): string => keyedHash(secret, "esim-key", "mark").slice(0, 16);
async function saveEsim(tx: Db, { id, attemptId }: Unit, { iccid, matchingId, smdpAddress }: InstallDetails, at: Date, key: string): Promise<boolean> {
  return await tx.run("insert into esim.delivered_esims (unit_id, supplier_order_id, iccid, protected_details, key_mark, delivered_at) values ($1, $2, $3, $4, $5, $6) on conflict (iccid) do nothing",
    [id, attemptId, iccid, seal(key, purpose, id, { matchingId, smdpAddress }), markOf(key), at]) > 0;
}
/** Hands the eSIM or the top-up over, takes its points and settles what was held for it, all at once and once. */
async function handOver(services: DeliveryServices, claimed: Unit, found: InstallDetails | TopUp): Promise<void> {
  const { db, now, payments: { dataKeys } } = services;
  const unitId = claimed.id;
  const problem = await db.transaction(async (tx) => {
    const unit = await lockUnit(tx, unitId);
    if (unit.endedAt || unit.attemptStatus !== "Ordered") return null;
    // It is bought, but nobody has it yet, so the supplier may still take it back.
    if (!(await isStillPaid(tx, unit))) return "esim_payment_reversed";
    const at = now();
    const isOurs = "assignment" in found ? await saveTopUp(tx, { unitId, esimUnitId: unit.topUpOf!, supplierOrderId: unit.attemptId! }, found, at) : await saveEsim(tx, unit, found, at, dataKeys[0]);
    if (!isOurs) return "esim_given_twice";
    await tx.run("update esim.fulfilments set status = 'Delivered', reason = null, next_attempt_at = null, lease_owner = null, lease_expires_at = null, ended_at = $2 where id = $1", [unitId, at]);
    await redeemUnits(tx, unit.customerId, [{ unitId, points: unit.points }], at);
    await settleFunds(tx, unit.order_id, at);
    await endCases(tx, unitId, at);
    return null;
  });
  if (problem) await hold(services, claimed, problem);
}
/** The customer does not get this one. Its points go back now, and its money follows. Nothing happens when it may have been bought, unless staff know that it was. */
async function giveUp(tx: Db, unitId: string, reason: string, at: Date, isWithdrawn = false): Promise<void> {
  const unit = await lockUnit(tx, unitId);
  if (unit.endedAt || (unit.attemptStatus && !isWithdrawn)) return;
  await tx.run("update esim.fulfilments set status = 'Failed', reason = $2, next_attempt_at = null, lease_owner = null, lease_expires_at = null, ended_at = $3 where id = $1", [unitId, reason, at]);
  await releaseUnits(tx, unit.customerId, [{ unitId, points: unit.points }], at);
  await settleFunds(tx, unit.order_id, at);
  await endCases(tx, unitId, at);
  await refundUndelivered(tx, unitId, at);
}
async function lockUnit(tx: Db, unitId: string): Promise<Unit & { endedAt: Date | null }> {
  const { customerId, order_id } = (await findUnit(tx, unitId))!;
  await lockMember(tx, customerId);
  await tx.one("select id from esim.orders where id = $1 for update", [order_id]);
  const { ended_at } = (await tx.one<{ ended_at: Date | null }>("select ended_at from esim.fulfilments where id = $1 for update", [unitId]))!;
  return { ...(await findUnit(tx, unitId))!, endedAt: ended_at };
}
/** Once nothing of an order is left to buy, only what it really cost counts. */
const settleFunds = (tx: Db, orderId: string, at: Date) => tx.run(
  `update esim.fund_holds h set amount = b.cost, outcome = case when b.bought > 0 then 'Spent' else 'Released' end, ended_at = $2
     from (select coalesce(sum(coalesce(s.cost, s.held, 0)), 0) as cost, count(*) as bought from esim.fulfilments f join esim.supplier_orders s on s.unit_id = f.id and s.status = 'Ordered' where f.order_id = $1) b
    where h.order_id = $1 and h.outcome is null and not exists (select 1 from esim.fulfilments f where f.order_id = $1 and f.ended_at is null)`, [orderId, at]);
/** What staff were told about a delivery no longer needs them. */
const endCases = (tx: Db, unitId: string, at: Date) => tx.run(
  "update booking.operational_cases set resolved_at = $2 where category = 'EsimDelivery' and resolved_at is null and dedupe_key = any($1)",
  [["esim_delivery_waiting", "esim_order_unclear", "esim_details_missing", "esim_payment_reversed", "esim_given_twice", "esim_topped_up_elsewhere"].map((reason) => caseKey(sameCase(unitId, reason))), at]);

/** Encrypts with the newest key what an older one still protects, so that the older one can go. */
async function sealAgain({ db, payments: { dataKeys } }: DeliveryServices): Promise<void> {
  const mark = markOf(dataKeys[0]);
  for (const { id, details } of await db.query<{ id: string; details: string }>("select unit_id as id, protected_details as details from esim.delivered_esims where key_mark <> $1 limit 500", [mark])) {
    try {
      const open = unseal(dataKeys, purpose, id, details);
      await db.run("update esim.delivered_esims set protected_details = $2, key_mark = $3 where unit_id = $1 and protected_details = $4", [id, seal(dataKeys[0], purpose, id, open), mark, details]);
    } catch {
      console.error(JSON.stringify({ message: "an eSIM cannot be opened with the keys that are set", unitId: id }));
    }
  }
}
/** What installs an eSIM. Only for whoever may have it, and never for a log. */
export const installDetailsOf = (dataKeys: Services["payments"]["dataKeys"], unitId: string, details: string): { matchingId: string; smdpAddress: string } => unseal(dataKeys, purpose, unitId, details);

export type StaffAction = { action: "Retry" } | { action: "NotOrdered" } | { action: "GiveUp" } | { action: "Withdraw" } | { action: "Link"; reference: string };
export type StaffProblem = "not_held" | "may_be_ordered" | "not_ordered" | "not_unclear" | "reference_used" | "reference_unknown" | "does_not_fit" | "not_connected" | "supplier_failed";
/** Staff decide about a delivery that is held. What they say is checked where it can be. Null when it is done. */
export async function decide(services: DeliveryServices, unitId: string, asked: StaffAction, { id, reason, by }: { id: string; reason: string; by: string }): Promise<StaffProblem | "unknown" | null> {
  const { db, now, esims } = services;
  if (await db.one("select 1 from esim.fulfilment_actions where id = $1", [id])) return null;
  let order: SupplierOrder | null = null;
  const unit = await findUnit(db, unitId);
  if (!unit) return "unknown";
  if (asked.action === "Link") {
    if (!esims.client) return "not_connected";
    try {
      order = await esims.client.order(asked.reference);
    } catch (error) {
      if (!(error instanceof SupplierError)) throw error;
      logSupplierFailure(error);
      return error.kind === "NotFound" || error.kind === "Rejected" ? "reference_unknown" : "supplier_failed";
    }
    const [line, ...others] = order.lines;
    if (order.reference !== asked.reference || !line || others.length > 0 || line.sku !== unit.sku || line.quantity !== 1 || (unit.iccid && line.esims.some(({ iccid }) => iccid !== unit.iccid))) return "does_not_fit";
  }
  const bought = order && await costOf(services, order);
  return db.transaction(async (tx): Promise<StaffProblem | null> => {
    const { endedAt, attemptStatus, attemptId } = await lockUnit(tx, unitId);
    const { status } = (await tx.one<{ status: string }>("select status from esim.fulfilments where id = $1", [unitId]))!;
    // One that waits for something else can be given up as well.
    if (endedAt || (status !== "Held" && !(asked.action === "GiveUp" && ["Pending", "Retrying"].includes(status)))) return "not_held";
    const isUnclear = attemptStatus === "Started" || attemptStatus === "Unclear";
    if (asked.action === "GiveUp" && attemptStatus) return "may_be_ordered";
    if (asked.action === "Withdraw" && attemptStatus !== "Ordered") return "not_ordered";
    if ((asked.action === "NotOrdered" || asked.action === "Link") && !isUnclear) return "not_unclear";
    if (asked.action === "Link" && await tx.one("select 1 from esim.supplier_orders where reference = $1", [asked.reference])) return "reference_used";
    const at = now();
    await tx.run("insert into esim.fulfilment_actions (id, unit_id, action, reference, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
      [id, unitId, asked.action, asked.action === "Link" ? asked.reference : null, reason, by, at]);
    if (asked.action === "NotOrdered") await tx.run("update esim.supplier_orders set status = 'NotMade', ended_at = $2 where id = $1", [attemptId, at]);
    if (asked.action === "Link") {
      await markOrdered(tx, { ...unit, attemptId }, { reference: asked.reference, ...bought!, spentAt: spentAtOf(order!, at) }, at);
    }
    if (asked.action === "GiveUp" || asked.action === "Withdraw") await giveUp(tx, unitId, asked.action === "GiveUp" ? "given_up" : "withdrawn", at, asked.action === "Withdraw");
    else await tx.run("update esim.fulfilments set status = 'Pending', attempts = 0, reason = null, next_attempt_at = $2 where id = $1", [unitId, at]);
    await endCases(tx, unitId, at);
    return null;
  });
}
