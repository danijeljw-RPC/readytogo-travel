import { artwork } from "./artwork.ts";
import { locales } from "../consumer/rules.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";

// Our own geography: the countries and territories that customers choose from, and the regions and collections that lead to them.

type PlaceServices = Pick<Services, "db" | "now">;
export type Names = Record<string, string>;
const english = "en-AU";
// The long names of these three say more about politics than about where to go.
const shortNamed = new Set(["HK", "MO", "PS"]);
const displays = new Map<string, Intl.DisplayNames>();
const displayOf = (locale: string, style: "long" | "short") => {
  const key = `${locale} ${style}`;
  const made = displays.get(key) ?? new Intl.DisplayNames([locale], { type: "region", style, fallback: "none" });
  displays.set(key, made);
  return made;
};
/** Our own name for it, otherwise the usual one in that language. */
export const placeName = (code: string, names: Names, locale: string): string =>
  names[locale] ?? (/^[A-Z]{2}$/.test(code) ? displayOf(locale, shortNamed.has(code) ? "short" : "long").of(code) : undefined) ?? names[english] ?? code;

export const placeCodePattern = /^[A-Z0-9-]{2,10}$/;
export const groupKeyPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const groupKinds = ["Region", "Collection"] as const;
export type GroupKind = (typeof groupKinds)[number];

export interface Place { code: string; names: Names; aliases: string[]; assetKey: string }
export interface Group { key: string; kind: GroupKind; names: Names; aliases: string[]; assetKey: string; sort: number; isShown: boolean; isEverywhere: boolean; /** In the order of their codes. */ places: string[] }

const placeColumns = `code, names, aliases, asset_key as "assetKey"`;
const groupColumns = `key, kind, names, aliases, asset_key as "assetKey", sort, is_shown as "isShown", is_everywhere as "isEverywhere", array(select place_code::text from esim.group_places where group_key = g.key order by place_code) as places`;
export const listPlaces = (db: Db): Promise<Place[]> => db.query(`select ${placeColumns} from esim.places order by code`);
export const listGroups = (db: Db): Promise<Group[]> => db.query(`select ${groupColumns} from esim.place_groups g order by sort, key`);
export const findPlace = (db: Db, code: string): Promise<Place | undefined> => db.one(`select ${placeColumns} from esim.places where code = $1`, [code]);
export const findGroup = (db: Db, key: string): Promise<Group | undefined> => db.one(`select ${groupColumns} from esim.place_groups g where key = $1`, [key]);

/** The places that can be bought for, each with the lowest price of a plan that works there. */
export const placesForSale = async (db: Db, at: Date, currency: string): Promise<Map<string, number>> => new Map((await db.query<{ code: string; amount: number }>(
  `select place_code as code, min(amount_minor) as amount from esim.reach_at($1, $2) group by place_code`, [at, currency])).map(({ code, amount }) => [code, amount]));
/** How many plans work in at least one place of each group. A plan counts once, however many of its places it has. */
export const plansInGroups = async (db: Db, at: Date, currency: string): Promise<Map<string, number>> => new Map((await db.query<{ key: string; plans: number }>(
  `with reach as materialized (select * from esim.reach_at($1, $2)), found as (select distinct g.group_key, r.reach_id, r.plans from reach r join esim.group_places g on g.place_code = r.place_code)
   select group_key as key, sum(plans)::bigint as plans from found group by group_key`, [at, currency])).map(({ key, plans }) => [key, plans]));

/** Codes of published products that we have no place for. Nobody can find what is sold there. */
export const unknownCodes = (db: Db, at: Date): Promise<{ code: string; name: string; products: number }[]> => db.query(
  `select c.code, min(c.name) as name, count(distinct n.product_id) as products from esim.products_at($1) n join esim.product_versions v on v.id = n.version_id join esim.coverage_countries c on c.coverage_id = v.coverage_id
    where not exists (select 1 from esim.places where code = c.code) and not exists (select 1 from esim.place_codes where supplier_code = c.code) group by c.code order by c.code`, [at]);
export const listCodes = (db: Db): Promise<{ supplierCode: string; placeCode: string }[]> => db.query(`select supplier_code as "supplierCode", place_code as "placeCode" from esim.place_codes order by supplier_code`);

type Subject = "Place" | "Code" | "Group" | "Port";
export interface PlaceChange { id: number; before: Record<string, unknown> | null; after: Record<string, unknown> | null; createdBy: string; createdAt: Date }
export const placeChanges = (db: Db, subject: Subject, key: string, limit: number): Promise<PlaceChange[]> => db.query(
  `select id, before, after, created_by as "createdBy", created_at as "createdAt" from esim.place_changes where subject = $1 and key = $2 order by id desc limit $3`, [subject, key, limit]);
const record = async (tx: Db, { now }: PlaceServices, by: string, subject: Subject, key: string, before: object | null, after: object | null) => {
  await tx.run("insert into esim.place_changes (subject, key, before, after, created_by, created_at) values ($1, $2, $3, $4, $5, $6)", [subject, key, before && JSON.stringify(before), after && JSON.stringify(after), by, now()]);
};
/** One change at a time, and only to what the person was looking at. */
const changing = <T>(services: PlaceServices, subject: Subject, key: string, seen: number | null, change: (tx: Db) => Promise<T>): Promise<T | "place_changed"> => services.db.transaction(async (tx) => {
  await tx.run("lock table esim.place_changes in share row exclusive mode");
  const [last] = await placeChanges(tx, subject, key, 1);
  return seen !== null && (last?.id ?? 0) !== seen ? "place_changed" : change(tx);
});

const isText = (text: string, most: number) => text.trim() === text && text.length > 0 && text.length <= most;
const problemIn = ({ names, aliases, assetKey }: Pick<Place, "names" | "aliases" | "assetKey">): string | null => {
  if (Object.entries(names).some(([locale, name]) => !locales.some(({ code }) => code === locale) || !isText(name, 100))) return "name_invalid";
  if (aliases.length > 100 || aliases.some((alias) => !isText(alias, 100))) return "aliases_invalid";
  return Object.hasOwn(artwork, assetKey) ? null : "asset_invalid";
};

/** Also adds one. `seen` is the last change that the person knew of. */
export const savePlace = (services: PlaceServices, by: string, place: Place, seen: number): Promise<string | null> => changing(services, "Place", place.code, seen, async (tx) => {
  const { code, names, aliases, assetKey } = place;
  if (!placeCodePattern.test(code)) return "code_invalid";
  const before = await findPlace(tx, code);
  const problem = problemIn(place);
  if (problem) return problem;
  // Without a usual name, it needs one of ours.
  if (placeName(code, names, english) === code) return "name_invalid";
  if (await tx.one("select 1 from esim.place_codes where supplier_code = $1", [code])) return "code_used";
  await tx.run("insert into esim.places (code, names, aliases, asset_key) values ($1, $2, $3, $4) on conflict (code) do update set names = excluded.names, aliases = excluded.aliases, asset_key = excluded.asset_key", [code, JSON.stringify(names), aliases, assetKey]);
  await record(tx, services, by, "Place", code, before ?? null, place);
  return null;
});

export const savePort = (services: PlaceServices, by: string, port: { key: string; name: string; aliases: string[]; place: string }, seen: number, isNew: boolean): Promise<string | null> => changing(services, "Port", port.key, seen, async (tx) => {
  const { key, name, aliases, place } = port;
  if (!groupKeyPattern.test(key) || key.length > 60) return "key_invalid";
  const before = await tx.one<Record<string, unknown>>("select name, aliases, place_code as place from esim.ports where key = $1", [key]);
  if (isNew !== (before === undefined)) return isNew ? "key_used" : "place_changed";
  if (!isText(name, 100)) return "name_invalid";
  if (aliases.length > 100 || aliases.some((alias) => !isText(alias, 100))) return "aliases_invalid";
  if (!await findPlace(tx, place)) return "place_unknown";
  await tx.run("insert into esim.ports (key, name, aliases, place_code) values ($1, $2, $3, $4) on conflict (key) do update set name = excluded.name, aliases = excluded.aliases, place_code = excluded.place_code", [key, name, aliases, place]);
  await record(tx, services, by, "Port", key, before ?? null, { name, aliases, place });
  return null;
});

/** Says which place a supplier's code is. Null is none. */
export const saveCode = (services: PlaceServices, by: string, supplierCode: string, placeCode: string | null): Promise<string | null> => changing(services, "Code", supplierCode, null, async (tx) => {
  if (!placeCodePattern.test(supplierCode)) return "code_invalid";
  if (await findPlace(tx, supplierCode)) return "code_used";
  if (placeCode !== null && !await findPlace(tx, placeCode)) return "place_unknown";
  const before = await tx.one<{ placeCode: string }>(`select place_code as "placeCode" from esim.place_codes where supplier_code = $1`, [supplierCode]);
  if ((before?.placeCode ?? null) === placeCode) return null;
  await tx.run(placeCode === null ? "delete from esim.place_codes where supplier_code = $1" : "insert into esim.place_codes (supplier_code, place_code) values ($1, $2) on conflict (supplier_code) do update set place_code = excluded.place_code", placeCode === null ? [supplierCode] : [supplierCode, placeCode]);
  await record(tx, services, by, "Code", supplierCode, before ?? null, placeCode === null ? null : { placeCode });
  return null;
});

export const saveGroup = (services: PlaceServices, by: string, group: Omit<Group, "isEverywhere">, seen: number, isNew: boolean): Promise<string | null> => changing(services, "Group", group.key, seen, async (tx) => {
  const { key, kind, names, aliases, assetKey, sort, isShown } = group;
  if (!groupKeyPattern.test(key) || key.length > 60) return "key_invalid";
  const before = await findGroup(tx, key);
  if (isNew !== (before === undefined)) return isNew ? "key_used" : "place_changed";
  const problem = names[english] ? problemIn(group) : "name_invalid";
  if (problem) return problem;
  if (!Number.isInteger(sort) || sort < 0 || sort > 100_000) return "sort_invalid";
  const places = [...new Set(group.places)].sort();
  const isEverywhere = before?.isEverywhere ?? false;
  if (!isEverywhere && (places.length === 0 || (await tx.query("select 1 from esim.places where code = any($1)", [places])).length !== places.length)) return "place_unknown";
  await tx.run(`insert into esim.place_groups (key, kind, names, aliases, asset_key, sort, is_shown) values ($1, $2, $3, $4, $5, $6, $7)
    on conflict (key) do update set kind = excluded.kind, names = excluded.names, aliases = excluded.aliases, asset_key = excluded.asset_key, sort = excluded.sort, is_shown = excluded.is_shown`, [key, kind, JSON.stringify(names), aliases, assetKey, sort, isShown]);
  if (!isEverywhere) {
    await tx.run("delete from esim.place_group_members where group_key = $1 and place_code <> all($2)", [key, places]);
    await tx.run("insert into esim.place_group_members (group_key, place_code) select $1, unnest($2::varchar[]) on conflict do nothing", [key, places]);
  }
  await record(tx, services, by, "Group", key, before ?? null, { ...group, places, isEverywhere });
  return null;
});
