import { randomUUID } from "node:crypto";
import type { Services } from "../lib/api.ts";
import { causeOf, type Db, isUniqueViolation } from "../lib/db.ts";
import { sha256Hex, uuidv7 } from "../lib/ids.ts";
import { SheetError } from "../lib/sheets.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { Json } from "../suppliers/json.ts";
import { accountIdOf, publish, saveCosts, saveItems, type SupplierAccount, type Version, versionsOf } from "./catalogue.ts";
import { type EsimGoClient, keepingOurs, type Read, readBundle } from "./esim-go.ts";
import { type Family, type Item, itemChecksum, keepable, normalised } from "./items.ts";
import { fillingFrom, readRateSheets } from "./rate-sheets.ts";
import { readUpload, type Staged, type UploadFormat, type UploadKind } from "./uploads.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";

// Reads the supplier's catalogue page by page, compares it with ours, and publishes it once staff have seen what would change.

export interface EsimSettings {
  account: SupplierAccount;
  /** Null without a key. Files can be imported all the same. */
  client: EsimGoClient | null;
  /** How often the whole catalogue is read by itself. 0 is never, until the supplier has said how often it may be. */
  readEveryHours: number;
  /** Whether paid eSIMs are ordered there, which takes money from our balance. */
  isBuyingOn: boolean;
}
type ImportServices = Pick<Services, "db" | "now" | "esims" | "files">;
export type ImportStatus = "Reading" | "Comparing" | "Ready" | "Approved" | "Published" | "Failed" | "Discarded";

const minute = 60_000;
const hour = 60 * minute;
/** How long a run may say nothing before another takes over. */
const leaseMs = 5 * minute;
/** A run starts no new step after this, so that it ends before the next ones pile up. */
const runMs = 25_000;
const mostFailures = 8;
const mostPages = 1000;
/** Well below the ten requests a second that are allowed. */
const pauseMs = 250;
/** The whole catalogue is not read again within this time. */
const readAgainMs = hour;
const atOnce = 100;
/** A cost that moves further than this is more likely a mistake in its unit than a new price. */
export const strangeChange = 5;

export const accountOf = (db: Db, { account }: Pick<EsimSettings, "account">, now: Date): Promise<number> => accountIdOf(db, account, now);

export interface PriceCheck {
  id: number; sku: string; currency: string; expected: number; answered: number | null; organisation: string | null; organisationCurrency: string | null; unit: "Major" | "Minor" | null; createdBy: string; createdAt: Date;
}
/** The one that counts. Without a unit in it, nothing can be imported. */
export const lastPriceCheck = (db: Db, accountId: number): Promise<PriceCheck | undefined> => db.one(
  `select id, sku, currency, expected, answered, organisation, organisation_currency as "organisationCurrency", unit, created_by as "createdBy", created_at as "createdAt"
     from esim.price_checks where account_id = $1 order by id desc limit 1`, [accountId]);

const isSame = (left: number, right: number): boolean => Math.abs(left - right) < 5e-7;
/** Compares the supplier's price for one product with the rate staff know it has, and saves what came out, also when it does not fit. */
export async function checkPrices({ db, now, esims }: ImportServices, subject: string, { sku, currency, expected }: { sku: string; currency: string; expected: number }): Promise<PriceCheck | "not_connected"> {
  const { client } = esims;
  if (!client) return "not_connected";
  const [organisation, bundle] = [await client.organisation(), readBundle(await client.bundle(sku))];
  const answered = bundle.sku === sku ? bundle.price : null;
  const digits = digitsOf(currency);
  const fits = answered !== null && organisation.name !== null && organisation.currency === currency;
  const isMajor = fits && isSame(answered, expected);
  // Both can only be right without decimals, where they mean the same.
  const isMinor = fits && !isMajor && isSame(answered, expected * 10 ** digits);
  const accountId = await accountOf(db, esims, now());
  await db.run(
    `insert into esim.price_checks (account_id, sku, currency, expected, answered, organisation, organisation_currency, unit, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [accountId, sku, currency, expected, answered, organisation.name?.slice(0, 300), organisation.currency?.slice(0, 20), isMajor ? "Major" : isMinor ? "Minor" : null, subject, now()]);
  return (await lastPriceCheck(db, accountId))!;
}

export type StartRefusal = "not_connected" | "prices_unchecked" | "read_recently";
/** Asks for the whole catalogue, or for one exact SKU. Asking again while it is being read gives the same one. */
export async function startImport({ db, now, esims }: ImportServices, subject: string | null, sku: string | null): Promise<{ id: string } | StartRefusal> {
  if (!esims.client) return "not_connected";
  const at = now();
  const accountId = await accountOf(db, esims, at);
  const check = await lastPriceCheck(db, accountId);
  if (!check?.unit) return "prices_unchecked";
  const running = () => db.one<{ id: string }>(
    "select id from esim.imports where account_id = $1 and scope = $2 and sku is not distinct from $3 and status = 'Reading' and source = 'SupplierApi'", [accountId, sku === null ? "Catalogue" : "Product", sku]);
  const found = await running();
  if (found) return found;
  if (sku === null && await db.one("select 1 from esim.imports where account_id = $1 and scope = 'Catalogue' and source = 'SupplierApi' and status <> 'Failed' and created_at > $2", [accountId, new Date(at.getTime() - readAgainMs)])) {
    // Someone else may have asked between the two questions above.
    return await running() ?? "read_recently";
  }
  const id = uuidv7(at);
  try {
    await db.run(
      `insert into esim.imports (id, account_id, source, scope, sku, status, price_check_id, created_by, created_at, next_attempt_at) values ($1, $2, 'SupplierApi', $3, $4, 'Reading', $5, $6, $7, $7)`,
      [id, accountId, sku === null ? "Catalogue" : "Product", sku, check.id, subject, at]);
  } catch (error) {
    const other = isUniqueViolation(error) ? await running() : undefined;
    if (!other) throw error;
    return other;
  }
  return { id };
}

interface Claimed {
  id: string; accountId: number; source: "SupplierApi" | "Upload"; scope: "Catalogue" | "Product"; sku: string | null; status: ImportStatus; pagesRead: number; failures: number; lease: string;
  kind: UploadKind; format: UploadFormat | null; fileName: string | null; decidedBy: string | null; reason: string | null; unit: "Major" | "Minor" | null; currency: string | null; organisation: string | null;
}
const claimNext = (db: Db, at: Date): Promise<Claimed | undefined> => db.one(
  `with claimed as (
     update esim.imports set lease = $2, leased_until = $3
      where id = (select id from esim.imports where status in ('Reading', 'Comparing', 'Approved') and next_attempt_at <= $1 and (leased_until is null or leased_until <= $1)
                   order by next_attempt_at, id limit 1 for update skip locked)
     returning *
   )
   select i.id, i.account_id as "accountId", i.source, i.scope, i.sku, i.status, i.pages_read as "pagesRead", i.failures, i.lease, i.decided_by as "decidedBy", i.reason,
          i.kind, i.format, i.file_name as "fileName", c.unit, coalesce(i.currency, c.currency) as currency, c.organisation
     from claimed i left join esim.price_checks c on c.id = i.price_check_id`, [at, randomUUID(), new Date(at.getTime() + leaseMs)]);

class LeaseLost extends Error {}
/** Writes only while this run still has the import. */
const whileHeld = <T>({ db, now }: ImportServices, { id, lease }: Claimed, work: (tx: Db) => Promise<T>): Promise<T> => db.transaction(async (tx) => {
  const held = await tx.run("update esim.imports set leased_until = $3 where id = $1 and lease = $2", [id, lease, new Date(now().getTime() + leaseMs)]);
  if (held === 0) throw new LeaseLost("another run has this import");
  return work(tx);
});
/** Ends this run's part. */
interface Outcome { status?: ImportStatus; failure?: string | null; failures?: number; nextAttemptAt?: Date }
const letGoIn = (tx: Db, one: Claimed, changes: Outcome) => tx.run(
  `update esim.imports set status = coalesce($2, status), failure = $3, failures = $4, next_attempt_at = coalesce($5, next_attempt_at), lease = null, leased_until = null where id = $1`,
  [one.id, changes.status ?? null, changes.failure ?? null, changes.failures ?? 0, changes.nextAttemptAt ?? null]);
const letGo = (services: ImportServices, one: Claimed, changes: Outcome) => whileHeld(services, one, (tx) => letGoIn(tx, one, changes));

/** A cause that trying again does not take away. */
class CannotImport extends Error {
  readonly failure: string;
  constructor(failure: string) {
    super(failure);
    this.failure = failure;
  }
}

/** Runs each minute. Runs may overlap: an import is worked on by one of them. */
export async function runImports(services: ImportServices, wait = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); })): Promise<void> {
  const endAt = Date.now() + runMs;
  await startByItself(services);
  const mayGoOn = () => Date.now() < endAt;
  for (let one = await claimNext(services.db, services.now()); one; one = mayGoOn() ? await claimNext(services.db, services.now()) : undefined) {
    try {
      if (one.status === "Reading" && one.source === "Upload") await readFile(services, one);
      else if (one.status === "Reading") await read(services, one, mayGoOn, wait);
      else if (one.status === "Comparing") await compare(services, one, mayGoOn);
      else await apply(services, one);
    } catch (error) {
      if (error instanceof LeaseLost) continue;
      await fail(services, one, error);
    }
  }
}

async function startByItself(services: ImportServices): Promise<void> {
  const { db, now, esims } = services;
  if (!esims.client || esims.readEveryHours <= 0) return;
  const accountId = await accountOf(db, esims, now());
  const since = new Date(now().getTime() - Math.max(esims.readEveryHours * hour, readAgainMs));
  // Also counts one that failed, so that a broken answer is not asked for each minute.
  if (!await db.one("select 1 from esim.imports where account_id = $1 and scope = 'Catalogue' and source = 'SupplierApi' and created_at > $2", [accountId, since])) await startImport(services, null, null);
}

async function fail(services: ImportServices, one: Claimed, error: unknown): Promise<void> {
  const now = services.now();
  const failures = one.failures + 1;
  const cause = error instanceof CannotImport ? error.failure : error instanceof SheetError ? error.code : error instanceof SupplierError ? `supplier_${error.kind.toLowerCase()}` : "unexpected";
  const isFinal = error instanceof CannotImport || error instanceof SheetError || (error instanceof SupplierError && error.kind !== "Unavailable") || failures >= mostFailures;
  console.warn(JSON.stringify({ message: "eSIM import stopped", importId: one.id, step: one.status, page: one.pagesRead + 1, failures, isFinal, cause,
    ...(error instanceof SupplierError ? { operation: error.message } : error instanceof CannotImport || error instanceof SheetError ? {} : causeOf(error)) }));
  const asked = error instanceof SupplierError ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
  await letGo(services, one, isFinal ? { status: "Failed", failure: cause, failures }
    : { failure: cause, failures, nextAttemptAt: new Date(now.getTime() + Math.max(asked, Math.min(minute * 2 ** (failures - 1), hour))) }).catch((lost: unknown) => { if (!(lost instanceof LeaseLost)) throw lost; });
  if (isFinal && one.source === "Upload") await forgetFile(services, one.id);
}

async function read(services: ImportServices, one: Claimed, mayGoOn: () => boolean, wait: (ms: number) => Promise<void>): Promise<void> {
  const { client } = services.esims;
  if (!client || await accountOf(services.db, services.esims, services.now()) !== one.accountId) throw new CannotImport("not_connected");
  // Another organisation or currency would make every price wrong.
  const organisation = await client.organisation();
  if (organisation.name?.slice(0, 300) !== one.organisation || organisation.currency !== one.currency) throw new CannotImport("organisation_changed");
  if (one.scope === "Product") {
    const raw = await client.bundle(one.sku!);
    const row = readBundle(raw);
    if (row.sku !== one.sku) throw new CannotImport("another_product_answered");
    await whileHeld(services, one, async (tx) => {
      await addRows(tx, one, 1, 0, [row]);
      await endReading(tx, one, services.now(), false);
    });
    return;
  }
  for (let page = one.pagesRead + 1; ; page += 1) {
    await wait(pauseMs);
    const answer: Json[] | null = await client.catalogue(page);
    if (answer === null) throw new CannotImport("answer_not_a_list");
    if (page > mostPages) throw new CannotImport("too_many_pages");
    if (answer.length === 0) {
      // An account that may order nothing is more likely a mistake than an empty shop.
      if (page === 1) throw new CannotImport("catalogue_empty");
      return void await whileHeld(services, one, (tx) => endReading(tx, one, services.now(), true));
    }
    await whileHeld(services, one, async (tx) => {
      const rows = answer.map(readBundle);
      const skus = [...new Set(rows.map(({ sku }) => sku).filter((sku) => sku !== null))];
      const { last } = (await tx.one<{ last: number }>("select coalesce(max(number), 0) as last from esim.import_rows where import_id = $1", [one.id]))!;
      const { known } = (await tx.one<{ known: number }>("select count(distinct sku) as known from esim.import_rows where import_id = $1 and sku = any($2::text[])", [one.id, skus]))!;
      // The supplier ignores the page that was asked for, and would go on for ever.
      if (skus.length > 0 && known === skus.length) throw new CannotImport("pages_repeat");
      await addRows(tx, one, page, last, rows);
      await tx.run("update esim.imports set pages_read = $2, failures = 0, failure = null where id = $1", [one.id, page]);
    });
    one.pagesRead = page;
    one.failures = 0;
    if (!mayGoOn()) return void await letGo(services, one, {});
  }
}

const addRows = (tx: Db, { id, unit, currency }: Claimed, page: number, last: number, rows: Read[]) => tx.run(
  `insert into esim.import_rows (import_id, number, page, sku, checksum, item, cost, currency, problems)
   select $1, r.* from jsonb_to_recordset($2::jsonb) as r (number integer, page integer, sku text, checksum text, item jsonb, cost numeric, currency text, problems text[])`,
  [id, JSON.stringify(rows.map(({ sku, item, price, checksum, problems }, index) => {
    const cost = price === null ? null : Number((unit === "Minor" ? price / 10 ** digitsOf(currency!) : price).toFixed(6));
    const isCost = cost !== null && cost > 0 && cost < 1e12;
    return { number: last + index + 1, page, sku, checksum, item: keepable(item), cost: isCost ? cost : null, currency, problems: [...problems, ...(isCost ? [] : ["cost_missing"])] };
  }))]);

/** Two that are the same are one. Two that differ cannot both be right. Either way the pages moved, so something may have been missed. */
async function endReading(tx: Db, one: Claimed, at: Date, isWhole: boolean): Promise<void> {
  const { id } = one;
  // Sorted once, because comparing each row with all others takes minutes for a large file.
  const same = await tx.run(
    `delete from esim.import_rows where import_id = $1 and number = any(array(select number from (
       select number, row_number() over (partition by sku, currency, checksum order by number) as copy from esim.import_rows where import_id = $1 and sku is not null) c where copy > 1))`, [id]);
  // A price is for one currency, but a product is there once whatever it costs.
  const differing = await tx.run(
    `update esim.import_rows set problems = problems || '{sku_repeated}' where import_id = $1 and number = any(array(select number from (
       select number, count(*) over (partition by sku, case when $2 then null else currency end) as copies from esim.import_rows where import_id = $1 and sku is not null) c where copies > 1))`, [id, one.kind === "Items"]);
  // A row without a SKU may be the very product that seems to be missing.
  await tx.run("update esim.imports set read_at = $2, is_complete = $3 and not exists (select 1 from esim.import_rows where import_id = $1 and sku is null) where id = $1", [id, at, isWhole && same === 0 && differing === 0]);
  // At once with the rows, because doing this again after a break would find nothing that is there twice.
  await letGoIn(tx, one, { status: "Comparing" });
}

interface Row { number: number; sku: string; item: Item; cost: number | null; currency: string | null }
/** Says of each row whether it is new, and keeps in it what only we know. Rows that have been done are not done again after a break. */
async function compare(services: ImportServices, one: Claimed, mayGoOn: () => boolean): Promise<void> {
  // Here and not at the end of reading, so that a break in between does not leave it behind.
  if (one.source === "Upload") await forgetFile(services, one.id);
  if (one.kind !== "Items") {
    await whileHeld(services, one, (tx) => comparePrices(tx, one, services.now()));
    return void await letGo(services, one, { status: "Ready" });
  }
  for (;;) {
    const done = await whileHeld(services, one, async (tx) => {
      const rows = await tx.query<Row>(
        `select number, sku, coalesce(given, item) as item, cost, currency from esim.import_rows where import_id = $1 and action is null and problems = '{}' order by number limit ${atOnce}`, [one.id]);
      if (rows.length === 0) return true;
      const last = new Map((await tx.query<{ sku: string; versionId: number; lastCost: number | null }>(
        `select p.sku, v.id as "versionId", c.amount as "lastCost" from unnest($2::text[], $3::text[]) as g (sku, currency)
           join esim.products p on p.account_id = $1 and p.sku = g.sku
           cross join lateral (select id from esim.product_versions where product_id = p.id order by number desc limit 1) v
           left join lateral (select amount from esim.wholesale_prices where product_id = p.id and currency = g.currency order by observed_at desc, id desc limit 1) c on true`,
        [one.accountId, rows.map(({ sku }) => sku), rows.map(({ currency }) => currency)])).map((found) => [found.sku, found]));
      const versions = await versionsOf(tx, [...last.values()].map(({ versionId }) => versionId));
      await tx.run(
        `update esim.import_rows r set given = case when $3 then coalesce(r.given, r.item) end, item = g.item, action = g.action, base_version_id = g.base, last_cost = g.last_cost, problems = g.problems
           from jsonb_to_recordset($2::jsonb) as g (number integer, item jsonb, action text, base bigint, last_cost numeric, problems text[]) where r.import_id = $1 and r.number = g.number`,
        [one.id, JSON.stringify(rows.map((row) => {
          const { versionId, lastCost } = last.get(row.sku) ?? { versionId: null, lastCost: null };
          const version = versionId === null ? undefined : versions.get(versionId);
          const item = normalised(!version ? row.item : one.source === "SupplierApi" ? keepingOurs(row.item, version) : one.format === "xlsx" ? fillingFrom(row.item, version) : row.item);
          const isStrange = row.cost !== null && lastCost !== null && lastCost > 0 && (row.cost / lastCost > strangeChange || lastCost / row.cost > strangeChange);
          return { number: row.number, item, action: !version ? "New" : itemChecksum(item) === itemChecksum(itemOf(version)) ? "Same" : "Changed", base: versionId, last_cost: lastCost, problems: isStrange ? ["cost_far_from_last"] : [] };
        })), one.format === "xlsx"]);
      return false;
    });
    if (done) return void await letGo(services, one, { status: "Ready" });
    if (!mayGoOn()) return void await letGo(services, one, {});
  }
}
/** All at once in the database, because a file can have a price for every product in every currency. */
async function comparePrices(tx: Db, { id, kind, accountId }: Claimed, at: Date): Promise<void> {
  await tx.run(
    `update esim.import_rows r set last_cost = g.cost, last_amount_minor = g.amount, problems = g.problems,
            action = case when g.problems <> '{}' then null when g.cost is null and g.amount is null then 'New' when g.cost is not distinct from r.cost and g.amount is not distinct from r.amount_minor then 'Same' else 'Changed' end
       from (select o.number, c.amount as cost, p.amount_minor as amount,
                    case when s.id is null then '{sku_unknown}'::varchar[] when c.amount > 0 and (o.cost / c.amount > $5 or c.amount / o.cost > $5) then '{cost_far_from_last}' else '{}' end as problems
               from esim.import_rows o
               left join esim.products s on s.account_id = $2 and s.sku = o.sku
               left join lateral (select amount from esim.wholesale_prices where $3 = 'Costs' and product_id = s.id and currency = o.currency order by observed_at desc, id desc limit 1) c on true
               left join esim.price_list_items p on $3 = 'Retail' and p.list_id = esim.price_list_at($4) and p.product_id = s.id and p.currency = o.currency
              where o.import_id = $1 and o.action is null and o.problems = '{}') g
      where r.import_id = $1 and r.number = g.number`, [id, accountId, kind, at, strangeChange]);
}
const itemOf = ({ productId: _, versionId: __, number: ___, createdAt: ____, ...item }: Version): Item => normalised(item);

export type DecideRefusal = "import_not_ready" | "import_changed";
/** One value for everything that staff saw, so that what they approve is what they saw. */
export const previewKey = async (db: Db, importId: string): Promise<string> => (await db.one<{ key: string }>(
  `select md5(coalesce(string_agg(concat_ws('|', number, sku, currency, coalesce(action, ''), coalesce(base_version_id, 0), coalesce(cost, 0), coalesce(last_cost, 0), coalesce(amount_minor, 0), coalesce(last_amount_minor, 0), problems::text, md5(item::text)), ',' order by number), '')) as key from esim.import_rows where import_id = $1`, [importId]))!.key;

/** Approves the rows without a problem. They are saved and published together, or not at all. */
export async function approveImport(services: ImportServices, subject: string, importId: string, { reason, key }: { reason: string; key: string }): Promise<DecideRefusal | null> {
  const { db, now } = services;
  return db.transaction(async (tx): Promise<DecideRefusal | null> => {
    const found = await tx.one<{ status: ImportStatus }>("select status from esim.imports where id = $1 for update", [importId]);
    if (found?.status !== "Ready") return "import_not_ready";
    if (await previewKey(tx, importId) !== key) return "import_changed";
    await tx.run("update esim.imports set status = 'Approved', decided_by = $2, reason = $3, decided_at = $4, next_attempt_at = $4, failures = 0 where id = $1", [importId, subject, reason, now()]);
    return null;
  });
}
/** Nothing of it is used. An import that failed cannot be used either way. */
export async function discardImport(services: ImportServices, subject: string, importId: string, reason: string): Promise<DecideRefusal | null> {
  const discarded = await services.db.one<{ source: string }>(
    `update esim.imports set status = 'Discarded', decided_by = $2, reason = $3, decided_at = $4, lease = null, leased_until = null where id = $1 and status in ('Reading', 'Comparing', 'Ready') returning source`,
    [importId, subject, reason, services.now()]);
  if (discarded?.source === "Upload") await forgetFile(services, importId);
  return discarded ? null : "import_not_ready";
}

/** Saves and publishes what was approved in one go. Products that staff took out of the shop stay out. Retail prices are not touched. */
async function apply(services: ImportServices, one: Claimed): Promise<void> {
  const isApplied = await whileHeld(services, one, async (tx) => {
    // One at a time for an account, so that nothing changes between the comparison below and the end.
    await tx.one("select 1 from esim.supplier_accounts where id = $1 for no key update", [one.accountId]);
    const at = services.now();
    const origin = { source: one.source, createdBy: one.decidedBy, at };
    const stale = await tx.one(
      `select 1 from esim.import_rows r left join esim.products p on p.account_id = $2 and p.sku = r.sku
         left join lateral (select id from esim.product_versions where product_id = p.id order by number desc limit 1) v on true
         left join lateral (select amount from esim.wholesale_prices where product_id = p.id and currency = r.currency order by observed_at desc, id desc limit 1) c on true
        where r.import_id = $1 and r.problems = '{}' and (($3 = 'Items' and r.base_version_id is distinct from v.id) or ($3 <> 'Retail' and r.last_cost is distinct from c.amount)) limit 1`, [one.id, one.accountId, one.kind]);
    if (stale) {
      // What staff saw is out of date, so they have to see it again.
      await tx.run("update esim.import_rows set action = null, base_version_id = null, last_cost = null where import_id = $1 and problems = '{}'", [one.id]);
      await tx.run("update esim.imports set status = 'Comparing', decided_by = null, reason = null, decided_at = null where id = $1", [one.id]);
      return false;
    }
    if (one.kind !== "Items") {
      await (one.kind === "Costs" ? applyCosts(tx, one, origin) : makeDraft(tx, one, at));
      await tx.run("update esim.imports set status = 'Published' where id = $1", [one.id]);
      return true;
    }
    for (let after = 0; ;) {
      const rows = await tx.query<Row>(
        `select number, sku, item, cost, currency from esim.import_rows where import_id = $1 and number > $2 and problems = '{}' order by number limit ${atOnce}`, [one.id, after]);
      if (rows.length === 0) break;
      const saved = await saveItems(tx, one.accountId, rows.map(({ item }) => item), origin);
      await saveCosts(tx, rows.flatMap(({ sku, cost, currency }) => (cost === null || currency === null ? [] : [{ productId: saved.get(sku)!.productId, currency, amount: cost }])), origin);
      const counted = new Map((await tx.query<{ productId: string; versionId: number | null }>(
        `select distinct on (product_id) product_id as "productId", version_id as "versionId" from esim.publications where product_id = any($1::uuid[]) order by product_id, starts_at desc, id desc`,
        [[...saved.values()].map(({ productId }) => productId)])).map(({ productId, versionId }) => [productId, versionId]));
      const due = [...saved.values()].filter(({ productId, versionId }) => counted.get(productId) !== null && counted.get(productId) !== versionId);
      if (due.length > 0) await publish(tx, due, { startsAt: at, reason: one.reason!, createdBy: one.decidedBy!, at });
      after = rows.at(-1)!.number;
    }
    await tx.run("update esim.imports set status = 'Published' where id = $1", [one.id]);
    return true;
  });
  await letGo(services, one, isApplied ? {} : { failure: "changed_since_preview" });
}

const applyCosts = (tx: Db, { id, accountId }: Claimed, { source, createdBy, at }: { source: string; createdBy: string | null; at: Date }) => tx.run(
  `insert into esim.wholesale_prices (product_id, currency, amount, source, created_by, observed_at)
   select p.id, r.currency, r.cost, $3, $4, $5 from esim.import_rows r join esim.products p on p.account_id = $2 and p.sku = r.sku where r.import_id = $1 and r.problems = '{}' order by r.number`, [id, accountId, source, createdBy, at]);
/** Selling prices from a file are only a draft. Nobody is charged them until a price list is published from it. */
async function makeDraft(tx: Db, { id, accountId, fileName, decidedBy }: Claimed, at: Date): Promise<void> {
  const draft = uuidv7(at);
  await tx.run("insert into esim.price_drafts (id, import_id, name, created_by, created_at) values ($1, $2, $3, $4, $5)", [draft, id, fileName!.slice(0, 200), decidedBy, at]);
  await tx.run(
    `insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor)
     select $3, p.id, r.currency, r.amount_minor from esim.import_rows r join esim.products p on p.account_id = $2 and p.sku = r.sku where r.import_id = $1 and r.problems = '{}'`, [id, accountId, draft]);
}

export interface Upload { kind: UploadKind; format: UploadFormat; fileName: string; currency: string | null; families: Family[] | null; file: Uint8Array }
export type UploadRefusal = "upload_invalid" | "upload_currency_required" | "upload_too_large" | "upload_empty";
/** A file is held in memory while it is taken in, and JSON and Excel files also while they are read. */
export const mostBytes: Record<UploadFormat, number> = { csv: 20_000_000, json: 10_000_000, xlsx: 10_000_000 };
const fileKey = (importId: string): string => `esim-imports/${importId}`;
/** Takes in a file, to be read in the background. The same file again gives the import that there is. */
export async function startUpload({ db, now, esims, files }: ImportServices, subject: string, { kind, format, fileName, currency, families: whole, file }: Upload): Promise<{ id: string } | UploadRefusal> {
  if (format === "xlsx" ? kind !== "Items" : currency !== null) return "upload_invalid";
  if (whole !== null && (kind !== "Items" || whole.length === 0)) return "upload_invalid";
  if (format === "xlsx" && (currency === null || !isCurrency(currency))) return "upload_currency_required";
  if (file.length === 0) return "upload_empty";
  if (file.length > mostBytes[format]) return "upload_too_large";
  const at = now();
  const accountId = await accountOf(db, esims, at);
  const scope = whole && [...new Set(whole)].sort();
  const checksum = sha256Hex(file);
  const same = () => db.one<{ id: string }>(
    `select id from esim.imports where account_id = $1 and kind = $2 and file_checksum = $3 and currency is not distinct from $4 and families is not distinct from $5::varchar[] and source = 'Upload' and status not in ('Failed', 'Discarded')`,
    [accountId, kind, checksum, currency, scope]);
  const found = await same();
  if (found) return found;
  const id = uuidv7(at);
  // First, so that an import never waits for a file that is not there.
  await files.put(fileKey(id), file);
  try {
    await db.run(
      `insert into esim.imports (id, account_id, source, scope, status, kind, format, file_name, file_checksum, currency, families, created_by, created_at, next_attempt_at) values ($1, $2, 'Upload', 'Catalogue', 'Reading', $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [id, accountId, kind, format, fileName.trim().slice(0, 255) || "file", checksum, currency, scope, subject, at]);
  } catch (error) {
    await files.delete(fileKey(id)).catch(() => {});
    const other = isUniqueViolation(error) ? await same() : undefined;
    if (!other) throw error;
    return other;
  }
  return { id };
}

/** How many rows are saved at once. */
const rowsAtOnce = 1000;
async function readFile(services: ImportServices, one: Claimed): Promise<void> {
  const stored = await services.files.get(fileKey(one.id));
  if (!stored) throw new CannotImport("file_gone");
  // A run that was cut off starts again, because a file cannot be entered half way.
  await whileHeld(services, one, (tx) => tx.run("delete from esim.import_rows where import_id = $1", [one.id]));
  let waiting: Staged[] = [];
  let saved = 0;
  const save = async () => {
    const rows = waiting;
    waiting = [];
    await whileHeld(services, one, async (tx) => {
      await tx.run(
        `insert into esim.import_rows (import_id, number, page, sheet, sku, checksum, item, cost, amount_minor, currency, problems)
         select $1, r.* from jsonb_to_recordset($2::jsonb) as r (number integer, page integer, sheet text, sku text, checksum text, item jsonb, cost numeric, amount_minor bigint, currency text, problems text[])`,
        [one.id, JSON.stringify(rows.map(({ line, amountMinor, item, problems, ...row }, index) => ({ ...row, item: keepable(item), number: saved + index + 1, page: line, amount_minor: amountMinor, problems: problems.map((problem) => problem.slice(0, 50)) })))]);
    });
    saved += rows.length;
  };
  let warnings: string[] = [];
  const read = async function* (): AsyncGenerator<Staged> {
    if (one.format !== "xlsx") return yield* readUpload(one.kind, one.format!, stored.body as ReadableStream<Uint8Array>);
    const sheets = await readRateSheets(new Uint8Array(await new Response(stored.body).arrayBuffer()), one.currency!);
    warnings = sheets.warnings;
    yield* sheets.rows;
  };
  for await (const row of read()) if (waiting.push(row) >= rowsAtOnce) await save();
  await save();
  if (saved === 0) throw new CannotImport("file_empty");
  await whileHeld(services, one, async (tx) => {
    await tx.run("update esim.imports set warnings = $2 where id = $1", [one.id, warnings]);
    await endReading(tx, one, services.now(), true);
  });
}
/** Rate sheets are confidential, and are not kept once they are read or not wanted. */
const forgetFile = ({ files }: ImportServices, importId: string): Promise<void> => files.delete(fileKey(importId)).catch((error: unknown) =>
  console.warn(JSON.stringify({ message: "uploaded eSIM file was not deleted", importId, ...causeOf(error) })));

export interface Import {
  id: string; scope: "Catalogue" | "Product"; source: "SupplierApi" | "Upload"; sku: string | null; status: ImportStatus; createdBy: string | null; createdAt: Date; pagesRead: number; isComplete: boolean; failure: string | null;
  kind: UploadKind; fileName: string | null; families: Family[] | null; warnings: string[]; rows: number;
  readAt: Date | null; decidedBy: string | null; decidedAt: Date | null; reason: string | null; added: number; changed: number; same: number; held: number; recosted: number;
}
const importSql = `select i.id, i.scope, i.source, i.sku, i.status, i.created_by as "createdBy", i.created_at as "createdAt", i.pages_read as "pagesRead", i.is_complete as "isComplete", i.failure, i.read_at as "readAt",
  i.kind, i.file_name as "fileName", i.families, i.warnings,
  i.decided_by as "decidedBy", i.decided_at as "decidedAt", i.reason, r.* from esim.imports i cross join lateral (
    select count(*) as rows, count(*) filter (where action = 'New' and problems = '{}') as added, count(*) filter (where action = 'Changed' and problems = '{}') as changed, count(*) filter (where action = 'Same' and problems = '{}') as same,
           count(*) filter (where problems <> '{}') as held, count(*) filter (where problems = '{}' and last_cost <> cost) as recosted from esim.import_rows where import_id = i.id) r`;
export const listImports = (db: Db, offset: number, limit: number): Promise<Import[]> => db.query(`${importSql} order by i.created_at desc, i.id desc offset $1 limit $2`, [offset, limit]);
export const findImport = (db: Db, id: string): Promise<Import | undefined> => db.one(`${importSql} where i.id = $1`, [id]);

export const rowGroups = { new: "r.action = 'New' and r.problems = '{}'", changed: "r.action = 'Changed' and r.problems = '{}'", costs: "r.problems = '{}' and r.last_cost <> r.cost", held: "r.problems <> '{}'" } as const;
export interface ImportRow { number: number; sku: string | null; page: number; item: Item | null; cost: number | null; lastCost: number | null; amountMinor: number | null; lastAmountMinor: number | null; sheet: string | null; currency: string | null; problems: string[]; action: string | null; baseVersionId: number | null; checksum: string }
const rowSql = `select r.number, r.sku, r.page, r.item, r.cost, r.last_cost as "lastCost", r.amount_minor as "amountMinor", r.last_amount_minor as "lastAmountMinor", r.sheet, r.currency, r.problems, r.action, r.base_version_id as "baseVersionId", r.checksum from esim.import_rows r where r.import_id = $1`;
export const rowsOf = (db: Db, id: string, group: keyof typeof rowGroups, offset: number, limit: number, withItem = true): Promise<ImportRow[]> =>
  db.query(`${withItem ? rowSql : rowSql.replace("r.item", "null as item")} and ${rowGroups[group]} order by r.number offset $2 limit $3`, [id, offset, limit]);
export const findRow = (db: Db, id: string, number: number): Promise<ImportRow | undefined> => db.one(`${rowSql} and r.number = $2`, [id, number]);

/** Products we offer that a complete reading did not have. They are only shown: an import never takes anything out of the shop. */
export const missingFrom = (db: Db, id: string, at: Date): Promise<{ productId: string; sku: string; name: string }[]> => db.query(
  `select p.id as "productId", p.sku, v.name from esim.imports i join esim.products p on p.account_id = i.account_id join esim.products_at($2) n on n.product_id = p.id join esim.product_versions v on v.id = n.version_id
    where i.id = $1 and i.scope = 'Catalogue' and i.is_complete and i.kind = 'Items' and (i.source = 'SupplierApi' or v.family = any(i.families)) and p.created_at <= i.read_at and not exists (select 1 from esim.import_rows r where r.import_id = i.id and r.sku = p.sku) order by p.sku`, [id, at]);
