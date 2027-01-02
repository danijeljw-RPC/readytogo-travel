import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import type { SupplierAccount } from "./catalogue.ts";
import type { Family } from "./items.ts";
import { isCurrency } from "../lib/currencies.ts";

// Drafts that staff copy and change before they publish them. A draft that a list was made from stays as it was, so that the list can be explained.

type DraftServices = Pick<Services, "db" | "now">;
export interface Draft { id: string; name: string; createdBy: string; createdAt: Date; isUsed: boolean; copiedFromId: number | null }
export const findDraft = (db: Db, id: string): Promise<Draft | undefined> => db.one(
  `select id, name, created_by as "createdBy", created_at as "createdAt", copied_from_id as "copiedFromId", exists (select 1 from esim.price_lists where draft_id = d.id) as "isUsed" from esim.price_drafts d where id = $1`, [id]);

/** Starts a draft from a list or another draft, with all of it or one currency. The same ID again changes nothing. */
export const copyPrices = ({ db, now }: DraftServices, subject: string, id: string, from: { listId: number } | { draftId: string }, currency: string | null): Promise<string | null> => db.transaction(async (tx) => {
  if (currency !== null && !isCurrency(currency)) return "currency_invalid";
  const isList = "listId" in from;
  const source = isList ? await tx.one<{ name: string }>("select 'List ' || id as name from esim.price_lists where id = $1", [from.listId]) : await tx.one<{ name: string }>("select name from esim.price_drafts where id = $1", [from.draftId]);
  if (!source) return "prices_not_found";
  const made = await tx.run("insert into esim.price_drafts (id, name, copied_from_id, created_by, created_at) values ($1, $2, $3, $4, $5) on conflict (id) do nothing",
    [id, `Copy of ${source.name}${currency ? `, ${currency}` : ""}`.slice(0, 200), isList ? from.listId : null, subject, now()]);
  if (made === 0) return null;
  const [table, column, value] = isList ? ["price_list_items", "list_id", from.listId] : ["price_draft_items", "draft_id", from.draftId];
  await tx.run(`insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) select $1, product_id, currency, amount_minor from esim.${table} where ${column} = $2 and ($3::varchar is null or currency = $3)`, [id, value, currency]);
  return null;
});

/** Which of the draft's prices. Null is any. */
export interface DraftScope { currency: string; family: Family | null; sku: string | null }
export type DraftEdit = { /** In the smallest unit. Also for products that are not in the draft yet. Null takes the price out. */ set: number | null } | { /** Up or down, rounded up to the smallest unit. */ percent: number };
/** Gives how many prices changed. Every change is kept with who made it. The same request again changes nothing more. */
export const editDraft = ({ db, now }: DraftServices, subject: string, id: string, requestId: string, { currency, family, sku }: DraftScope, edit: DraftEdit): Promise<number | string> => db.transaction(async (tx) => {
  if (!isCurrency(currency)) return "currency_invalid";
  const isSet = "set" in edit;
  if (isSet ? edit.set !== null && !(Number.isSafeInteger(edit.set) && edit.set > 0) : !(edit.percent > -100 && edit.percent <= 1000 && edit.percent !== 0)) return "amount_invalid";
  // Setting one price for everything at once is never meant.
  if (isSet && edit.set !== null && sku === null) return "sku_required";
  if (!await tx.one("select 1 from esim.price_drafts where id = $1 for update", [id])) return "prices_not_found";
  const earlier = (await tx.one<{ changes: number }>("select count(*) as changes from esim.price_draft_changes where request_id = $1", [requestId]))!.changes;
  if (earlier > 0) return earlier;
  if ((await findDraft(tx, id))!.isUsed) return "draft_used";
  // Two accounts can have the same SKU. The draft's own prices say which of them it is for.
  const named = sku === null ? null : (await tx.query<{ id: string; isOfDraft: boolean }>(
    `select id, account_id in (select o.account_id from esim.price_draft_items i join esim.products o on o.id = i.product_id where i.draft_id = $2) as "isOfDraft" from esim.products where sku = $1`, [sku, id]));
  const meant = named && named.length > 1 ? named.filter(({ isOfDraft }) => isOfDraft) : named;
  if (named && named.length > 1 && meant!.length !== 1) return "sku_ambiguous";
  const after = isSet ? "$5::bigint" : "greatest(1, ceil(round(i.amount_minor * (1 + $5::numeric / 100), 6)))::bigint";
  const changes = await tx.query<{ productId: string; after: number | null }>(
    `insert into esim.price_draft_changes (draft_id, product_id, currency, before_minor, after_minor, created_by, created_at, request_id)
     select $1, p.id, $2, i.amount_minor, ${after}, $6, $7, $8 from esim.products p left join esim.price_draft_items i on i.draft_id = $1 and i.product_id = p.id and i.currency = $2
      where ($3::varchar is null or (select family from esim.product_versions where product_id = p.id order by number desc limit 1) = $3) and ($4::uuid[] is null or p.id = any($4))
        and ${isSet ? "" : "i.amount_minor is not null and "}i.amount_minor is distinct from ${after}
     returning product_id as "productId", after_minor as after`, [id, currency, family, meant && meant.map((product) => product.id), isSet ? edit.set : edit.percent, subject, now(), requestId]);
  if (changes.length === 0) return 0;
  const json = JSON.stringify(changes);
  await tx.run(`delete from esim.price_draft_items i using jsonb_to_recordset($3::jsonb) as c ("productId" uuid, after bigint) where i.draft_id = $1 and i.currency = $2 and i.product_id = c."productId" and c.after is null`, [id, currency, json]);
  await tx.run(`insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) select $1, c."productId", $2, c.after from jsonb_to_recordset($3::jsonb) as c ("productId" uuid, after bigint) where c.after is not null
    on conflict (draft_id, product_id, currency) do update set amount_minor = excluded.amount_minor`, [id, currency, json]);
  return changes.length;
});

export interface DraftPrice { productId: string; sku: string; currency: string; amountMinor: number }
export const draftPrices = (db: Db, id: string, currency: string | null, offset: number, limit: number): Promise<DraftPrice[]> => db.query(
  `select i.product_id as "productId", p.sku, i.currency, i.amount_minor as "amountMinor" from esim.price_draft_items i join esim.products p on p.id = i.product_id
    where i.draft_id = $1 and ($2::varchar is null or i.currency = $2) order by p.sku, i.currency offset $3 limit $4`, [id, currency, offset, limit]);
/** Whether an upload for this account would give every price back to the product that it came from. */
export const isDraftOf = async (db: Db, id: string, { issuer, account, environment }: SupplierAccount): Promise<boolean> => !await db.one(
  `select 1 from esim.price_draft_items i join esim.products p on p.id = i.product_id join esim.supplier_accounts a on a.id = p.account_id
    where i.draft_id = $1 and (a.issuer, a.account, a.environment) is distinct from ($2, $3, $4) limit 1`, [id, issuer, account, environment]);
export interface DraftChange { sku: string; currency: string; before: number | null; after: number | null; createdBy: string; createdAt: Date }
export const draftChanges = (db: Db, id: string, limit: number): Promise<DraftChange[]> => db.query(
  `select p.sku, c.currency, c.before_minor as before, c.after_minor as after, c.created_by as "createdBy", c.created_at as "createdAt" from esim.price_draft_changes c join esim.products p on p.id = c.product_id where c.draft_id = $1 order by c.id desc limit $2`, [id, limit]);
