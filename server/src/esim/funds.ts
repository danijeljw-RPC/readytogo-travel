import type { Services } from "../lib/api.ts";
import { digitsOf } from "../lib/currencies.ts";
import type { Db } from "../lib/db.ts";
import { SupplierError } from "../suppliers/http.ts";
import { saveCosts } from "./catalogue.ts";
import type { EsimGoClient, Organisation, ValidatedOrder } from "./esim-go.ts";
import { accountOf, lastPriceCheck, strangeChange } from "./imports.ts";

// What we have at the supplier, and whether an order can be delivered with it. We pay in advance, and nothing here ever pays anything in.

type FundServices = Pick<Services, "db" | "now" | "esims">;
const minute = 60_000;
/** What the supplier said counts this long. Money is never taken, and nothing ordered, on older word. */
export const validationLastsMs = 5 * minute;
const readEveryMs = 30 * minute;

export interface BalanceCheck { id: number; currency: string; expected: number; answered: number | null; unit: "Major" | "Minor" | null; createdBy: string; createdAt: Date }
/** The one that counts. Without a unit in it, the balance says nothing. */
export const lastBalanceCheck = (db: Db, accountId: number): Promise<BalanceCheck | undefined> => db.one(
  `select id, currency, expected, answered, unit, created_by as "createdBy", created_at as "createdAt" from esim.balance_checks where account_id = $1 order by id desc limit 1`, [accountId]);

export interface FundSettings { id: number; isStopped: boolean; lowBalance: number | null; countsTestCredit: boolean; reason: string; createdBy: string; createdAt: Date }
export const fundSettings = (db: Db, accountId: number, limit = 1): Promise<FundSettings[]> => db.query(
  `select id, is_stopped as "isStopped", low_balance as "lowBalance", counts_test_credit as "countsTestCredit", reason, created_by as "createdBy", created_at as "createdAt"
     from esim.fund_settings where account_id = $1 order by id desc limit $2`, [accountId, limit]);

/** As exact as the database keeps money, so that what it adds up to can be compared. */
const kept = (amount: number): number => Math.round(amount * 1e6) / 1e6;
const fundsLeft = async (db: Db, accountId: number): Promise<number | null> => (await db.one<{ left: number | null }>("select esim.funds_left($1) as left", [accountId]))!.left;
const lockAccount = (tx: Db, accountId: number) => tx.one("select id from esim.supplier_accounts where id = $1 for update", [accountId]);

/** Compares the balance that the supplier's system gives with the one that staff see in its portal, and saves what came out, also when it does not fit. */
export async function checkBalance({ db, now, esims }: FundServices, subject: string, { currency, expected }: { currency: string; expected: number }): Promise<BalanceCheck | "not_connected"> {
  if (!esims.client) return "not_connected";
  const { balance: answered, currency: theirs } = await esims.client.organisation();
  // The balance is documented as a whole number, so what is behind the point may be missing. An empty one fits every unit.
  const fits = (amount: number) => answered !== null && answered > 0 && theirs === currency && Math.abs(answered - amount) < (Number.isInteger(answered) ? 1 : 0.005);
  const [isMajor, isMinor] = [fits(expected), fits(expected * 10 ** digitsOf(currency))];
  const accountId = await accountOf(db, esims, now());
  await db.run("insert into esim.balance_checks (account_id, currency, expected, answered, unit, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
    // So small that it fits as both says nothing, unless the currency has no smaller unit.
    [accountId, currency, expected, answered, isMajor && (!isMinor || digitsOf(currency) === 0) ? "Major" : isMinor && !isMajor ? "Minor" : null, subject, now()]);
  return (await lastBalanceCheck(db, accountId))!;
}

/** What the supplier's answer says in words that we save. Null when it fits what staff have checked. */
async function saveReading(db: Db, accountId: number, organisation: Organisation, at: Date): Promise<string | null> {
  const [balances, prices] = [await lastBalanceCheck(db, accountId), await lastPriceCheck(db, accountId)];
  const problem = !balances?.unit ? "balance_unchecked" : organisation.currency !== balances.currency || (prices?.unit && organisation.name !== prices.organisation) ? "organisation_changed" : organisation.balance === null ? "balance_missing" : null;
  const scale = balances?.unit === "Minor" ? 10 ** digitsOf(balances.currency) : 1;
  await db.run("insert into esim.balance_readings (account_id, currency, balance, test_credit, failure, created_at) values ($1, $2, $3, $4, $5, $6)",
    [accountId, problem ? null : balances!.currency, problem ? null : organisation.balance! / scale, problem || organisation.testCredit === null ? null : organisation.testCredit / scale, problem, at]);
  return problem;
}
const failureOf = (error: SupplierError): string => `supplier_${error.kind.toLowerCase()}`;

/** Opens an alert when too little is left, and ends it when there is enough again. */
async function watchBalance(db: Db, accountId: number, at: Date, isShort = false): Promise<void> {
  const [left, [settings]] = [await fundsLeft(db, accountId), await fundSettings(db, accountId)];
  if (isShort || (left !== null && left < (settings?.lowBalance ?? 0))) await db.run("insert into esim.balance_alerts (account_id, created_at) values ($1, $2) on conflict do nothing", [accountId, at]);
  // Not at once, so that staff get no email for each order that is refused.
  else if (left !== null) await db.run("update esim.balance_alerts set ended_at = $2 where account_id = $1 and ended_at is null and created_at <= $3", [accountId, at, new Date(at.getTime() - readEveryMs)]);
}

/** Reads the balance now and then, so that staff hear of a low one before customers do. */
export async function readBalance({ db, now, esims }: FundServices, isAsked = false): Promise<void> {
  if (!esims.client) return;
  const at = now();
  const accountId = await accountOf(db, esims, at);
  if (!(await lastBalanceCheck(db, accountId))?.unit) return;
  // Orders read it too.
  const isNew = !isAsked && await db.one("select 1 from esim.balance_readings where account_id = $1 and created_at > $2", [accountId, new Date(at.getTime() - readEveryMs)]) !== undefined;
  if (isNew) return watchBalance(db, accountId, at);
  try {
    await saveReading(db, accountId, await esims.client.organisation(), at);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    await db.run("insert into esim.balance_readings (account_id, failure, created_at) values ($1, $2, $3)", [accountId, failureOf(error), at]);
  }
  await watchBalance(db, accountId, at);
}

interface Wanted { productId: string; sku: string; quantity: number; amounts: number[]; units: string[] }
/** Units of the same product are one line in the supplier's order. Those that were bought or given up are left out. */
const wantedFor = async (db: Db, quoteId: string): Promise<Wanted[]> => db.query(
  `select p.id as "productId", p.sku, count(*) as quantity, array_agg(distinct u.amount_minor)::float8[] as amounts, array_remove(array_agg(b.id), null)::text[] as units
     from esim.quote_units u join esim.products p on p.id = u.product_id
     left join esim.orders o on o.quote_id = u.quote_id left join esim.order_units b on b.order_id = o.id and b.number = u.number
    where u.quote_id = $1 and not exists (select 1 from esim.fulfilments f where f.id = b.id and f.ended_at is not null)
      and not exists (select 1 from esim.supplier_orders s where s.unit_id = b.id and s.status = 'Ordered') group by p.id, p.sku order by p.sku`, [quoteId]);

/** What a whole order costs. Null when the answer is not for what was asked. */
function costsIn(answer: ValidatedOrder, wanted: Wanted[], currency: string, scale: number): Map<string, number> | null {
  const { lines, total } = answer;
  if (answer.currency !== currency || total === null || lines.length !== wanted.length) return null;
  const costs = new Map<string, number>();
  let sum = 0;
  for (const { productId, sku, quantity } of wanted) {
    const line = lines.find((one) => one.sku === sku);
    if (!line || line.quantity !== quantity || line.price === null || line.price < 0) return null;
    costs.set(productId, line.price / scale);
    sum += line.price * quantity;
  }
  // Rounded once for each unit at most.
  const units = wanted.reduce((count, { quantity }) => count + quantity, 0);
  return Math.abs(sum - total) <= 0.01 * scale * units ? costs : null;
}

export type Purpose = "Order" | "Payment" | "Procurement";
/** Why an order cannot go on now. Customers only hear whether the plan or everything is affected. */
export type SupplyProblem =
  | "not_connected" | "stopped" | "prices_unchecked" | "balance_unchecked" | "organisation_changed" | "balance_missing" | "supplier_unavailable" | "supplier_unauthorised" | "supplier_conflict"
  | "answer_unexpected" | "cost_strange" | "cost_not_comparable" | "cost_too_high" | "not_orderable" | "funds_short";
export const concernsPlan = (problem: SupplyProblem): boolean => ["cost_strange", "cost_not_comparable", "cost_too_high", "not_orderable"].includes(problem);
/** `units` are those of the order that it was about, if there was an order yet, and `isPart` says that it left some out. */
export interface Validation { id: number; accountId: number; currency: string; cost: number; at: Date; units: string[]; isPart: boolean }
export type Validated = { ok: true; validation: Validation } | { ok: false; problem: SupplyProblem };

/** Asks the supplier whether it would deliver a quote, or one product of it, at which cost, and how much we have there. It orders nothing. */
export async function validateSupply({ db, now, esims }: FundServices, quoteId: string, purpose: Purpose, onlySku: string | null = null): Promise<Validated> {
  const { client } = esims;
  if (!client) return { ok: false, problem: "not_connected" };
  const at = now();
  const accountId = await accountOf(db, esims, at);
  const save = async (problem: string | null, currency: string | null = null, cost: number | null = null) => (await db.one<{ id: number }>(
    "insert into esim.validations (account_id, quote_id, purpose, problem, currency, cost, created_at, sku) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id", [accountId, quoteId, purpose, problem, currency, cost, at, onlySku]))!.id;
  const refuse = async (problem: SupplyProblem, currency: string | null = null, cost: number | null = null): Promise<Validated> => {
    await save(problem, currency, cost);
    return { ok: false, problem };
  };
  const [[settings], prices, balances] = [await fundSettings(db, accountId), await lastPriceCheck(db, accountId), await lastBalanceCheck(db, accountId)];
  if (settings?.isStopped) return refuse("stopped");
  if (!prices?.unit) return refuse("prices_unchecked");
  if (!balances?.unit) return refuse("balance_unchecked");
  const wanted = (await wantedFor(db, quoteId)).filter(({ sku }) => onlySku === null || sku === onlySku);
  let answers: [ValidatedOrder, Organisation];
  try {
    const topUp = await db.one<{ iccid: string }>("select d.iccid from esim.quotes q join esim.delivered_esims d on d.unit_id = q.top_up_of where q.id = $1", [quoteId]);
    answers = await ask(client, wanted, topUp?.iccid);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    console.warn(JSON.stringify({ message: "eSIM order could not be validated", quoteId, purpose, kind: error.kind, status: error.status }));
    return refuse(error.kind === "Rejected" || error.kind === "NotFound" ? "not_orderable" : failureOf(error) as SupplyProblem);
  }
  const [answer, organisation] = answers;
  const unreadable = await saveReading(db, accountId, organisation, at);
  if (unreadable) return refuse(unreadable as SupplyProblem);
  if (answer.isValid === false) return refuse("not_orderable");
  // Its prices are in the unit of its catalogue, which staff have compared with the rate sheet.
  const costs = answer.isValid ? costsIn(answer, wanted, prices.currency, prices.unit === "Minor" ? 10 ** digitsOf(prices.currency) : 1) : null;
  if (!costs) return refuse("answer_unexpected");
  const cost = kept(wanted.reduce((sum, { productId, quantity }) => sum + costs.get(productId)! * quantity, 0));
  const problem = await costProblem(db, wanted, costs, prices.currency, quoteId, at);
  if (problem) return refuse(problem, prices.currency, cost);
  return { ok: true, validation: { id: await save(null, prices.currency, cost), accountId, currency: prices.currency, cost, at, units: wanted.flatMap(({ units }) => units), isPart: onlySku !== null } };
}
const ask = (client: EsimGoClient, wanted: Wanted[], iccid?: string): Promise<[ValidatedOrder, Organisation]> =>
  Promise.all([client.validate(wanted.map(({ sku, quantity }) => ({ sku, quantity, ...(iccid === undefined ? {} : { iccid }) }))), client.organisation()]);

/** Whether we may sell at the quoted prices for these costs. New costs are saved first, so that staff see the same margins as this. */
async function costProblem(db: Db, wanted: Wanted[], costs: Map<string, number>, currency: string, quoteId: string, at: Date): Promise<SupplyProblem | null> {
  const known = new Map((await db.query<{ productId: string; amount: number | null }>(
    `select p.id as "productId", c.converted as amount from unnest($1::uuid[]) as p (id) left join lateral esim.cost_in(p.id, $2, $3) c on true`, [wanted.map(({ productId }) => productId), currency, at]))
    .map(({ productId, amount }) => [productId, amount]));
  const moved = wanted.filter(({ productId }) => { const last = known.get(productId); return last == null || Math.abs(last - costs.get(productId)!) >= 5e-7; });
  const isStrange = ({ productId }: Wanted) => { const [last, cost] = [known.get(productId), costs.get(productId)!]; return last != null && last > 0 && (cost > last * strangeChange || cost * strangeChange < last); };
  // More likely a mistake in the unit than a new price. An import with it waits for staff too.
  if (moved.some(isStrange)) return "cost_strange";
  await saveCosts(db, moved.map(({ productId }) => ({ productId, currency, amount: costs.get(productId)! })), { source: "SupplierApi", createdBy: null, at });
  const margins = await db.query<{ isLow: boolean | null; isAccepted: boolean | null }>(
    `select m.is_low as "isLow", m.is_accepted as "isAccepted"
       from (select w.product_id, w.amount_minor, q.currency from unnest($3::uuid[], $4::bigint[]) as w (product_id, amount_minor) join esim.quotes q on q.id = $1) u
       left join lateral esim.margin_at(u.product_id, u.currency, u.amount_minor, $2) m on true`,
    // Only what was asked about: one that costs too much does not keep back the others.
    [quoteId, at, wanted.flatMap(({ productId, amounts }) => amounts.map(() => productId)), wanted.flatMap(({ amounts }) => amounts)]);
  return margins.some(({ isLow }) => isLow === null) ? "cost_not_comparable" : margins.some(({ isLow, isAccepted }) => isLow && !isAccepted) ? "cost_too_high" : null;
}

/** Keeps the cost of an order apart from our balance. False when there is not enough left, and then nothing has changed. Call it last: others wait until this transaction ends. */
export async function holdFunds(tx: Db, orderId: string, { id, accountId, currency, cost: asked, at, units, isPart }: Validation): Promise<boolean> {
  await lockAccount(tx, accountId);
  // Some of them may have been bought since the supplier was asked.
  const { bought } = (await tx.one<{ bought: number }>("select coalesce(sum(held), 0) as bought from esim.supplier_orders where status = 'Ordered' and unit_id = any($1::uuid[])", [units]))!;
  const cost = Math.max(kept(asked - bought), 0);
  const own = await tx.one<{ amount: number }>("select amount from esim.fund_holds where order_id = $1 and outcome is null", [orderId]);
  const left = await fundsLeft(tx, accountId);
  if (left === null || kept(left + (own?.amount ?? 0)) < cost) return false;
  await tx.run(
    `insert into esim.fund_holds (order_id, account_id, currency, amount, validation_id, created_at) values ($1, $2, $3, $4, $5, $6)
       on conflict (order_id) do update set currency = excluded.currency, amount = excluded.amount, validation_id = excluded.validation_id, outcome = null, ended_at = null`,
    // What is held for the rest of the order stays.
    [orderId, accountId, currency, isPart ? Math.max(cost, own?.amount ?? 0) : cost, id, at]);
  return true;
}
/** Tells staff that an order could not be made for want of money. */
export const reportShortage = ({ db, now }: Pick<Services, "db" | "now">, accountId: number): Promise<void> => watchBalance(db, accountId, now(), true);

export const releaseFunds = (tx: Db, orderId: string, at: Date): Promise<number> =>
  tx.run("update esim.fund_holds set outcome = 'Released', ended_at = $2 where order_id = $1 and outcome is null", [orderId, at]);

/** Keeps them while anybody can still pay. The order has to be locked. */
export const releaseUnpaidFunds = (tx: Db, orderId: string, at: Date): Promise<number> => tx.run(
  `update esim.fund_holds set outcome = 'Released', ended_at = $2 where order_id = $1 and outcome is null
     and not exists (select 1 from esim.payments where order_id = $1 and status <> 'Cancelled')`, [orderId, at]);

/**
 * Asks again before money is taken for an order, or before the order goes to the supplier. What customers pay never changes here.
 * One that is not paid lets go of its money when it cannot be delivered. One that is paid keeps it, because we still owe the eSIMs,
 * and so does one with a payment that may still go through.
 */
export async function recheckSupply(services: FundServices, orderId: string, purpose: "Payment" | "Procurement"): Promise<SupplyProblem | null> {
  const { db, now } = services;
  const order = (await db.one<{ quoteId: string; validatedAt: Date | null }>(
    `select o.quote_id as "quoteId", v.created_at as "validatedAt" from esim.orders o left join esim.fund_holds h on h.order_id = o.id and h.outcome is null left join esim.validations v on v.id = h.validation_id where o.id = $1`, [orderId]))!;
  const isFresh = order.validatedAt !== null && now().getTime() - order.validatedAt.getTime() < validationLastsMs;
  // Staff may have stopped everything since.
  const isStopped = async () => (await fundSettings(db, await accountOf(db, services.esims, now())))[0]?.isStopped ?? false;
  if (isFresh && purpose === "Payment" && services.esims.client && !(await isStopped())) return null;
  const validated = await validateSupply(services, order.quoteId, purpose);
  let problem = validated.ok ? null : validated.problem;
  await db.transaction(async (tx) => {
    const { status } = (await tx.one<{ status: string }>("select status from esim.orders where id = $1 for update", [orderId]))!;
    if (!["AwaitingPayment", "Paid"].includes(status)) return;
    if (validated.ok && !(await holdFunds(tx, orderId, validated.validation))) problem = "funds_short";
    if (problem && status === "AwaitingPayment") await releaseUnpaidFunds(tx, orderId, now());
  });
  if (problem === "funds_short" && validated.ok) await reportShortage(services, validated.validation.accountId);
  return problem;
}

/** Asks about one product of a paid order, when the whole of it cannot be had, and keeps the money for it. */
export async function recheckProduct(services: FundServices, orderId: string, quoteId: string, sku: string): Promise<SupplyProblem | null> {
  const validated = await validateSupply(services, quoteId, "Procurement", sku);
  if (!validated.ok) return validated.problem;
  const isHeld = await services.db.transaction(async (tx) => {
    await tx.one("select id from esim.orders where id = $1 for update", [orderId]);
    return holdFunds(tx, orderId, validated.validation);
  });
  if (isHeld) return null;
  await reportShortage(services, validated.validation.accountId);
  return "funds_short";
}

/** Takes what was held for an eSIM out of what its order holds, and says how much that was. Call it when the eSIM is bought, and before that is written down. */
export async function takeFromHold(tx: Db, orderId: string, accountId: number, productId: string, at: Date): Promise<number | null> {
  await lockAccount(tx, accountId);
  const hold = await tx.one<{ amount: number; cost: number | null }>(
    "select h.amount, c.converted as cost from esim.fund_holds h left join lateral esim.cost_in($2, h.currency, $3) c on true where h.order_id = $1", [orderId, productId, at]);
  if (!hold || hold.cost === null) return null;
  const share = kept(hold.cost);
  await tx.run("update esim.fund_holds set amount = greatest(amount - $2, 0) where order_id = $1 and outcome is null", [orderId, share]);
  return share;
}

export interface Funds {
  reading: { balance: number; testCredit: number | null; currency: string; createdAt: Date } | null;
  failure: { failure: string; createdAt: Date } | null;
  held: number; left: number | null;
}
export async function fundsNow(db: Db, accountId: number): Promise<Funds> {
  const reading = await db.one<NonNullable<Funds["reading"]>>(
    `select balance, test_credit as "testCredit", currency, created_at as "createdAt" from esim.balance_readings where account_id = $1 and balance is not null order by created_at desc, id desc limit 1`, [accountId]);
  const newest = await db.one<{ failure: string | null; createdAt: Date }>(`select failure, created_at as "createdAt" from esim.balance_readings where account_id = $1 order by created_at desc, id desc limit 1`, [accountId]);
  const { held } = (await db.one<{ held: number }>("select coalesce(sum(amount), 0) as held from esim.fund_holds where account_id = $1 and outcome is null", [accountId]))!;
  return { reading: reading ?? null, failure: newest?.failure ? { failure: newest.failure, createdAt: newest.createdAt } : null, held, left: await fundsLeft(db, accountId) };
}

export const saveFundSettings = (db: Db, accountId: number, requestId: string, { isStopped, lowBalance, countsTestCredit, reason }: Pick<FundSettings, "isStopped" | "lowBalance" | "countsTestCredit" | "reason">, by: string, at: Date) => db.run(
  `insert into esim.fund_settings (request_id, account_id, is_stopped, low_balance, counts_test_credit, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (request_id) do nothing`,
  [requestId, accountId, isStopped, lowBalance, countsTestCredit, reason, by, at]);

export interface Replenishment { id: number; currency: string; amount: number; paidOn: string; reference: string; reason: string; createdBy: string; createdAt: Date }
export const replenishments = (db: Db, accountId: number, limit: number): Promise<Replenishment[]> => db.query(
  `select id, currency, amount, paid_on as "paidOn", reference, reason, created_by as "createdBy", created_at as "createdAt" from esim.replenishments where account_id = $1 order by id desc limit $2`, [accountId, limit]);
export const saveReplenishment = (db: Db, accountId: number, requestId: string, { currency, amount, paidOn, reference, reason }: Pick<Replenishment, "currency" | "amount" | "paidOn" | "reference" | "reason">, by: string, at: Date) => db.run(
  `insert into esim.replenishments (request_id, account_id, currency, amount, paid_on, reference, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (request_id) do nothing`,
  [requestId, accountId, currency, amount, paidOn, reference, reason, by, at]);

export interface PastValidation { id: number; purpose: Purpose; problem: string | null; currency: string | null; cost: number | null; orderReference: string | null; createdAt: Date }
export const validations = (db: Db, accountId: number, limit: number): Promise<PastValidation[]> => db.query(
  `select v.id, v.purpose, v.problem, v.currency, v.cost, o.reference as "orderReference", v.created_at as "createdAt"
     from esim.validations v left join esim.orders o on o.quote_id = v.quote_id where v.account_id = $1 order by v.id desc limit $2`, [accountId, limit]);
