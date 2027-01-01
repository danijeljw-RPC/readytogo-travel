import { publish, saveItems } from "../src/esim/catalogue.ts";
import type { Allowance, CoveredCountry, Item } from "../src/esim/items.ts";
import type { Db } from "../src/lib/db.ts";

export const data: Allowance = { service: "Data", usedIn: null, amount: 1000, isUnlimited: false, description: null };
export const country = (code: string, kind: CoveredCountry["kind"] = "Base"): CoveredCountry => ({ code, kind, name: code, region: "Nonsense", networks: null });
export const clearShop = (db: Db) => db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists, esim.price_drafts, esim.sales_stops, esim.place_codes cascade");

let number = 0;
/** Puts a product on sale that works in these places, with prices in the smallest unit of each currency. */
export async function sell(db: Db, at: Date, base: string[], { roaming = [], prices = { AUD: 500 }, ...change }: { roaming?: string[]; prices?: Record<string, number> } & Partial<Item> = {}) {
  number += 1;
  const item: Item = {
    sku: `p_${number}`, name: `Plan ${number}`, description: null, groups: [], family: null, tier: null, profile: null, validityDays: 7, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null,
    allowances: [data], countries: [...base.map((code) => country(code)), ...roaming.map((code) => country(code, "Roaming"))], hasRoaming: roaming.length > 0, translations: [], ...change,
  };
  const known = await db.one<{ id: number }>("select id from esim.supplier_accounts limit 1");
  const account = (known ?? await db.one<{ id: number }>("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ('eSIM Go', 'main', 'Test', $1) returning id", [at]))!.id;
  const made = (await saveItems(db, account, [item], { source: "Staff", createdBy: "x", at })).get(item.sku)!;
  await publish(db, [{ productId: made.productId, versionId: made.versionId }], { startsAt: at, reason: "x", createdBy: "x", at });
  const last = await db.one<{ id: number }>("select id from esim.price_lists order by id desc limit 1");
  const list = last?.id ?? (await db.one<{ id: number }>("insert into esim.price_lists (request_id, mode, reason, created_by, created_at) values (gen_random_uuid(), 'Replace', 'x', 'x', $1) returning id", [at]))!.id;
  if (!last) await db.run("insert into esim.price_list_activations (request_id, list_id, starts_at, reason, created_by, created_at) values (gen_random_uuid(), $1, $2, 'x', 'x', $2)", [list, at]);
  for (const [currency, amount] of Object.entries(prices)) await db.run("insert into esim.price_list_items (list_id, product_id, currency, amount_minor) values ($1, $2, $3, $4)", [list, made.productId, currency, amount]);
  return { sku: item.sku, ...made };
}
