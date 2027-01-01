import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { coverageChecksum, type Item, itemChecksum, normalised, problemsOf, type Source } from "./items.ts";

// The published eSIM catalogue and everything it came from. Rows are only ever added, so what an order points at stays as it was.

export interface SupplierAccount { issuer: "eSIM Go"; account: string; environment: "Test" | "Production" }
/** The ID of an account at a supplier, which is made the first time. The same SKU in two accounts is two products. */
export async function accountIdOf(db: Db, { issuer, account, environment }: SupplierAccount, now: Date): Promise<number> {
  const find = () => db.one<{ id: number }>("select id from esim.supplier_accounts where issuer = $1 and account = $2 and environment = $3", [issuer, account, environment]);
  const known = await find();
  if (known) return known.id;
  await db.run("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ($1, $2, $3, $4) on conflict do nothing", [issuer, account, environment, now]);
  return (await find())!.id;
}

export interface Saved { productId: string; versionId: number; /** Whether this differs from what was saved for the product last. */ isNew: boolean }
interface Origin { source: Source; createdBy: string | null; at: Date }

/**
 * Saves what a supplier says now, in the caller's transaction, by SKU. An item that is as it was last time gets no new version. Publishes nothing.
 * Items have to be without problems, and no SKU may come twice.
 */
export async function saveItems(tx: Db, accountId: number, given: Item[], { source, createdBy, at }: Origin): Promise<Map<string, Saved>> {
  // Always in one order, so that two imports wait for each other instead of blocking each other.
  const items = given.map(normalised).sort((left, right) => (left.sku < right.sku ? -1 : 1));
  for (const [index, item] of items.entries()) {
    if (problemsOf(item).length > 0) throw new RangeError(`item ${item.sku} has problems`);
    if (items[index - 1]?.sku === item.sku) throw new RangeError(`item ${item.sku} is given twice`);
  }
  if (items.length === 0) return new Map();
  await tx.run(
    `insert into esim.products (id, account_id, sku, created_at) select id, $1, sku, $2 from unnest($3::uuid[], $4::text[]) with ordinality as given (id, sku, number) order by number
     on conflict (account_id, sku) do nothing`, [accountId, at, items.map(() => uuidv7(at)), items.map(({ sku }) => sku)]);
  // Locked before the newest versions are read, in a statement of its own, so that this sees what another import has just saved.
  const products = await tx.query<{ id: string; sku: string }>(
    "select id, sku from esim.products where account_id = $1 and sku = any($2::text[]) order by sku for no key update", [accountId, items.map(({ sku }) => sku)]);
  const newest = new Map((await tx.query<{ productId: string; id: number; number: number; checksum: string }>(
    `select distinct on (product_id) product_id as "productId", id, number, checksum from esim.product_versions where product_id = any($1::uuid[]) order by product_id, number desc`,
    [products.map(({ id }) => id)])).map((version) => [version.productId, version]));
  const idOf = new Map(products.map(({ id, sku }) => [sku, id]));
  const saved = new Map<string, Saved>();
  const changed: { item: Item; productId: string; number: number; checksum: string }[] = [];
  for (const item of items) {
    const productId = idOf.get(item.sku)!;
    const last = newest.get(productId);
    const checksum = itemChecksum(item);
    if (last?.checksum === checksum) saved.set(item.sku, { productId, versionId: last.id, isNew: false });
    else changed.push({ item, productId, number: (last?.number ?? 0) + 1, checksum });
  }
  if (changed.length === 0) return saved;

  const coverageIds = await saveCoverages(tx, changed.map(({ item }) => item));
  const versions = new Map((await tx.query<{ productId: string; id: number }>(
    `insert into esim.product_versions (product_id, number, checksum, name, description, groups, family, tier, profile, validity_days, activation, high_speed_mb, high_speed_per, throttle_kbps,
                                        hotspot, technologies, coverage_id, has_roaming, source, created_by, created_at)
     select v.*, $2, $3, $4 from jsonb_to_recordset($1::jsonb) as v (product_id uuid, number integer, checksum text, name text, description text, groups text[], family text, tier text, profile text,
       validity_days integer, activation text, high_speed_mb integer, high_speed_per text, throttle_kbps integer, hotspot boolean, technologies text[], coverage_id bigint, has_roaming boolean)
     returning product_id as "productId", id`,
    [JSON.stringify(changed.map(({ item, productId, number, checksum }) => ({
      product_id: productId, number, checksum, name: item.name, description: item.description, groups: item.groups, family: item.family, tier: item.tier, profile: item.profile,
      validity_days: item.validityDays, activation: item.activation, high_speed_mb: item.highSpeed?.megabytes, high_speed_per: item.highSpeed?.per, throttle_kbps: item.throttleKbps,
      hotspot: item.hotspot, technologies: item.technologies, coverage_id: coverageIds.get(coverageChecksum(item)), has_roaming: item.hasRoaming,
    }))), source, createdBy, at])).map(({ productId, id }) => [productId, id]));
  const rows = <T>(of: (item: Item) => T[]) => JSON.stringify(changed.flatMap(({ item, productId }) => of(item).map((row, index) => ({ ...row, version_id: versions.get(productId), number: index + 1 }))));
  await tx.run(
    `insert into esim.version_allowances (version_id, number, service, used_in, amount, is_unlimited, description)
     select * from jsonb_to_recordset($1::jsonb) as a (version_id bigint, number integer, service text, "usedIn" text, amount numeric, "isUnlimited" boolean, description text)`,
    [rows(({ allowances }) => allowances)]);
  await tx.run(
    `insert into esim.version_translations (version_id, locale, name, description)
     select * from jsonb_to_recordset($1::jsonb) as t (version_id bigint, locale text, name text, description text)`, [rows(({ translations }) => translations)]);
  for (const { item, productId } of changed) saved.set(item.sku, { productId, versionId: versions.get(productId)!, isNew: true });
  return saved;
}

/** The IDs by checksum. A coverage that is known already is used again. */
async function saveCoverages(tx: Db, items: Item[]): Promise<Map<string, number>> {
  const byChecksum = new Map(items.map((item) => [coverageChecksum(item), item.countries]));
  const checksums = [...byChecksum.keys()].sort();
  const added = await tx.query<{ id: number; checksum: string }>(
    "insert into esim.coverages (checksum) select checksum from unnest($1::text[]) as checksum order by checksum on conflict do nothing returning id, checksum", [checksums]);
  const countries = added.flatMap(({ id, checksum }) => byChecksum.get(checksum)!.map((country) => ({ ...country, coverage_id: id })));
  await tx.run(
    `insert into esim.coverage_countries (coverage_id, code, kind, name, region, has_networks)
     select * from jsonb_to_recordset($1::jsonb) as c (coverage_id bigint, code text, kind text, name text, region text, has_networks boolean)`,
    [JSON.stringify(countries.map(({ networks, ...country }) => ({ ...country, has_networks: networks !== null })))]);
  await tx.run(
    `insert into esim.coverage_networks (coverage_id, country_code, country_kind, number, name, brand, tadig, mcc_mnc, technologies, certainty)
     select * from jsonb_to_recordset($1::jsonb) as n (coverage_id bigint, code text, kind text, number integer, name text, brand text, tadig text, "mccMnc" text[], technologies text[], certainty text)`,
    [JSON.stringify(countries.flatMap(({ coverage_id, code, kind, networks }) => (networks ?? []).map((network, index) => ({ ...network, coverage_id, code, kind, number: index + 1 }))))]);
  return new Map((await tx.query<{ id: number; checksum: string }>("select id, checksum from esim.coverages where checksum = any($1::text[])", [checksums])).map(({ id, checksum }) => [checksum, id]));
}

export interface Version extends Item { productId: string; versionId: number; number: number; createdAt: Date }
/** Versions in full, as they were saved, by their ID. */
export async function versionsOf(db: Db, versionIds: number[]): Promise<Map<number, Version>> {
  type Row = Omit<Version, "countries"> & { coverageId: number };
  const [rows, coverages] = await Promise.all([db.query<Row>(
    `select p.sku, v.name, v.description, v.groups, v.family, v.tier, v.profile, v.validity_days as "validityDays", v.activation,
            case when v.high_speed_mb is not null then jsonb_build_object('megabytes', v.high_speed_mb, 'per', v.high_speed_per) end as "highSpeed",
            v.throttle_kbps as "throttleKbps", v.hotspot, v.technologies, v.has_roaming as "hasRoaming", v.coverage_id as "coverageId",
            coalesce((select jsonb_agg(jsonb_build_object('service', a.service, 'usedIn', a.used_in, 'amount', a.amount, 'isUnlimited', a.is_unlimited, 'description', a.description) order by a.number)
                        from esim.version_allowances a where a.version_id = v.id), '[]') as allowances,
            coalesce((select jsonb_agg(jsonb_build_object('locale', t.locale, 'name', t.name, 'description', t.description) order by t.locale collate "C")
                        from esim.version_translations t where t.version_id = v.id), '[]') as translations,
            v.product_id as "productId", v.id as "versionId", v.number, v.created_at as "createdAt"
       from esim.product_versions v join esim.products p on p.id = v.product_id where v.id = any($1::bigint[])`, [versionIds]),
    db.query<{ id: number; countries: Item["countries"] }>(
      `select c.coverage_id as id, jsonb_agg(jsonb_build_object('code', c.code, 'kind', c.kind, 'name', c.name, 'region', c.region, 'networks', case when c.has_networks then coalesce(n.networks, '[]') end)
                                             order by (c.code || ' ' || c.kind) collate "C") as countries
         from esim.coverage_countries c
         left join lateral (
           select jsonb_agg(jsonb_build_object('name', w.name, 'brand', w.brand, 'tadig', w.tadig, 'mccMnc', w.mcc_mnc, 'technologies', w.technologies, 'certainty', w.certainty) order by w.number) as networks
             from esim.coverage_networks w where w.coverage_id = c.coverage_id and w.country_code = c.code and w.country_kind = c.kind
         ) n on true
        where c.coverage_id in (select coverage_id from esim.product_versions where id = any($1::bigint[])) group by c.coverage_id`, [versionIds])]);
  const countriesOf = new Map(coverages.map(({ id, countries }) => [id, countries]));
  return new Map(rows.map(({ coverageId, ...version }) => [version.versionId, { ...version, countries: countriesOf.get(coverageId)! }]));
}

export interface Publication { productId: string; /** Null withdraws the product. */ versionId: number | null }
/** Says which versions count from then on. Orders that were made before keep theirs. */
export const publish = (tx: Db, publications: Publication[], { startsAt, reason, createdBy, at }: { startsAt: Date; reason: string; createdBy: string; at: Date }): Promise<number> => tx.run(
  `insert into esim.publications (product_id, version_id, starts_at, reason, created_by, created_at)
   select product_id, version_id, $3, $4, $5, $6 from unnest($1::uuid[], $2::bigint[]) as given (product_id, version_id)`,
  [publications.map(({ productId }) => productId), publications.map(({ versionId }) => versionId), startsAt, reason, createdBy, at]);
/** The products that are published at a moment, which may have passed, with the version that counts then. */
export const publishedAt = (db: Db, at: Date): Promise<{ productId: string; versionId: number }[]> =>
  db.query(`select product_id as "productId", version_id as "versionId" from esim.products_at($1) order by product_id`, [at]);
/** The same for products that work in a country. `kind` says whether they have to be sold for it. */
export const publishedIn = (db: Db, at: Date, code: string, kind: "Base" | null = null): Promise<{ productId: string; versionId: number }[]> => db.query(
  `select n.product_id as "productId", n.version_id as "versionId" from esim.products_at($1) n join esim.product_versions v on v.id = n.version_id
    where v.coverage_id in (select coverage_id from esim.coverage_countries where code = $2 and ($3::text is null or kind = $3)) order by n.product_id`, [at, code, kind]);

export interface Cost { productId: string; currency: string; /** To six decimals. */ amount: number }
/** Saves what products cost us now, in the caller's transaction. A cost that is as it was last time is not saved again. Returns how many changed. */
export async function saveCosts(tx: Db, costs: Cost[], { source, createdBy, at }: Origin): Promise<number> {
  // Locked before the last costs are read, in a statement of its own, so that this sees what another import has just saved.
  await tx.query("select id from esim.products where id = any($1::uuid[]) order by sku, id for no key update", [costs.map(({ productId }) => productId)]);
  return tx.run(
    `insert into esim.wholesale_prices (product_id, currency, amount, source, created_by, observed_at)
     select g.product_id, g.currency, g.amount, $4, $5, $6 from unnest($1::uuid[], $2::text[], $3::numeric[]) as g (product_id, currency, amount)
      where g.amount is distinct from (select w.amount from esim.wholesale_prices w where w.product_id = g.product_id and w.currency = g.currency order by w.observed_at desc, w.id desc limit 1)`,
    [costs.map(({ productId }) => productId), costs.map(({ currency }) => currency), costs.map(({ amount }) => amount), source, createdBy, at]);
}
/** What these products cost us at a moment, in each currency that the supplier has given. For staff only. */
export const costsAt = (db: Db, productIds: string[], at: Date): Promise<(Cost & { id: number; observedAt: Date })[]> => db.query(
  `select distinct on (product_id, currency) id, product_id as "productId", currency, amount, observed_at as "observedAt"
     from esim.wholesale_prices where product_id = any($1::uuid[]) and observed_at <= $2 order by product_id, currency, observed_at desc, id desc`, [productIds, at]);

export interface RetailPrice { productId: string; currency: string; /** In the smallest unit of the currency. */ amountMinor: number; listId: number }
/** What we charge for these products at a moment. A product without a price in this currency is not in it: there is no other currency to fall back on. */
export const pricesAt = (db: Db, productIds: string[], currency: string, at: Date): Promise<RetailPrice[]> => db.query(
  `select product_id as "productId", currency, amount_minor as "amountMinor", list_id as "listId"
     from esim.price_list_items where list_id = esim.price_list_at($3) and product_id = any($1::uuid[]) and currency = $2 order by product_id`, [productIds, currency, at]);
