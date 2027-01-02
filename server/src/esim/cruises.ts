import { z } from "zod";
import type { Services } from "../lib/api.ts";
import { digitsOf } from "../lib/currencies.ts";
import { isDate, latestDay } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { daysFrom, mostDays } from "./matching.ts";
import { listPlaces, placeName } from "./places.ts";
import { factsOut, type VersionRow, versionsOf } from "./shop-plans.ts";

// Cruises. Ashore, each port is somewhere in a country. At sea a phone only finds the ship's own network, so nothing is offered there
// unless staff have recorded a provider's word for that very ship, service and time.

export interface Port { key: string; name: string; aliases: string[]; place: string }
const portColumns = `key, name, aliases, place_code as place`;
export const listPorts = (db: Db): Promise<Port[]> => db.query(`select ${portColumns} from esim.ports order by name, key`);
export const findPort = (db: Db, key: string): Promise<Port | undefined> => db.one(`select ${portColumns} from esim.ports where key = $1`, [key]);

/** A name as it is compared: without case, accents, signs and "MS" or "MV" in front. Null when nothing is left. */
const plain = (name: string): string => name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/^(ms|mv|ss) (?=\S)/, "");
export const shipKey = (line: string, ship: string): string | null => (plain(line) && plain(ship) ? `${plain(line)}|${plain(ship)}` : null);

const dayMs = 86_400_000;
const day = z.string().refine(isDate);
const name = z.string().trim().min(1).max(100);
/** The cruise that a quote is for. Without a port that we know, the country is enough. */
export const cruiseBody = z.strictObject({
  /** Where the customer wants to be online. */ service: z.enum(["InPort", "AtSea", "Combined"]).default("InPort"),
  line: name.optional(), ship: name.optional(), from: day.optional(), to: day.optional(),
  calls: z.array(z.strictObject({ port: z.string().max(60).optional(), place: z.string().max(10).optional(), from: day.optional(), to: day.optional() })
    .refine(({ port, place, from, to }) => !port !== !place && (from === undefined) === (to === undefined) && (from === undefined || from <= to!))).min(1).max(100),
}).refine(({ from, to, calls }) => (from === undefined) === (to === undefined) && (from === undefined || (from <= to! && Date.parse(to!) - Date.parse(from) < mostDays * dayMs))
  && calls.every((call) => call.from === undefined || (from !== undefined && call.from >= from && call.to! <= to!)));
export interface Call { /** Null for a port that is not in our list. */ port: string | null; place: string; from: string | null; to: string | null }
export interface Cruise { service: "InPort" | ShipService; line: string | null; ship: string | null; from: string | null; to: string | null; /** Null as long as a call has no dates. */ seaDays: number | null; calls: Call[] }

/** Days without a port. */
export function seaDaysOf(from: string | null, to: string | null, calls: Pick<Call, "from" | "to">[]): number | null {
  if (!from || !to || calls.some((call) => !call.from || !call.to)) return null;
  let days = 0;
  for (let time = Date.parse(from); time <= Date.parse(to); time += dayMs) if (!calls.some((call) => Date.parse(call.from!) <= time && Date.parse(call.to!) >= time)) days += 1;
  return days;
}
/** Null when it names a port or a country that we do not have. */
export async function readCruise(db: Db, { calls, ...given }: z.output<typeof cruiseBody>): Promise<Cruise | null> {
  const [line, ship, from, to] = [given.line ?? null, given.ship ?? null, given.from ?? null, given.to ?? null];
  const [ports, places] = [new Map((await listPorts(db)).map((port) => [port.key, port])), new Set((await listPlaces(db)).map(({ code }) => code))];
  const read = calls.map(({ port, place, from: first, to: last }) => {
    const known = port === undefined ? undefined : ports.get(port);
    const code = port === undefined ? place! : known?.place;
    return code !== undefined && places.has(code) ? { port: known?.name ?? null, place: code, from: first ?? null, to: last ?? null } : null;
  });
  if (read.includes(null)) return null;
  return { service: given.service, line, ship, from, to, seaDays: seaDaysOf(from, to, read as Call[]), calls: read as Call[] };
}

export type ShipService = "AtSea" | "Combined";
export const shipServices = ["AtSea", "Combined"] as const;
/** A record counts while its proof stands, and only for a cruise that is over before it ends. */
const standsSql = (days: { at: string; from: string; to: string }) => `s.withdrawn_at is null and s.recheck_on >= ${days.at} and s.starts_on <= ${days.from} and s.ends_on >= ${days.to}`;
const today = (at: Date): string => at.toISOString().slice(0, 10);

const daysBetween = (first: string, last: string): number => (Date.parse(last) - Date.parse(first)) / dayMs;
/** Whether one of a plan lasts from the first day of a cruise to the last. */
function lasts({ validityDays, activation }: Pick<VersionRow, "validityDays" | "activation">, at: Date, { from, to }: { from: string; to: string }): boolean {
  const days = validityDays === null ? null : daysFrom({ validityDays, activation }, Math.max(0, daysBetween(today(at), from)));
  return days !== null && days > daysBetween(from, to);
}

/** What is for sale for use on this ship during the whole cruise. Null when the ship or the dates are not known. */
export async function plansAtSea(db: Db, at: Date, currency: string, { line, ship, from, to }: Pick<Cruise, "line" | "ship" | "from" | "to">, locale: string) {
  const key = line && ship ? shipKey(line, ship) : null;
  if (!key || !from || !to) return null;
  const rows = await db.query<{ productId: string; versionId: number; amountMinor: number; service: ShipService; provider: string }>(
    `select distinct on (o.amount_minor, o.product_id) o.product_id as "productId", o.version_id as "versionId", o.amount_minor as "amountMinor", s.service, s.provider
       from esim.ship_services s join esim.offers_at($1, $2) o on o.product_id = s.product_id
      where s.ship_key = $3 and ${standsSql({ at: "$4", from: "$5", to: "$6" })} order by o.amount_minor, o.product_id, s.id desc`, [at, currency, key, today(at), from, to]);
  const long = (await versionsOf(db, rows.map(({ versionId }) => versionId), locale)).filter((row) => lasts(row, at, { from, to }));
  const facts = new Map(long.map((row) => [row.versionId, factsOut(row)]));
  return rows.filter(({ versionId }) => facts.has(versionId)).map(({ productId, versionId, amountMinor, service, provider }) => ({
    service, provider, plan: { id: productId, versionId, amount: amountMinor / 10 ** digitsOf(currency), ...facts.get(versionId)!, places: [] as string[], roamingPlaces: [] as string[], placeCount: 0 },
  }));
}
/** Whether any of these plans is for use on a ship, and whether each that is so is proven for this cruise and lasts for all of it. */
export async function shipPlansIn(db: Db, at: Date, versionIds: number[], cruise: Cruise | null): Promise<{ hasAny: boolean; areProven: boolean }> {
  const key = cruise?.line && cruise.ship ? shipKey(cruise.line, cruise.ship) : null;
  const found = await db.query<{ isProven: boolean } & Pick<VersionRow, "validityDays" | "activation">>(
    `select v.validity_days as "validityDays", v.activation, coalesce(bool_or(s.ship_key = $2 and ${standsSql({ at: "$3::date", from: "$4::date", to: "$5::date" })}), false) as "isProven" from esim.ship_services s join esim.product_versions v on v.product_id = s.product_id
      where v.id = any($1::bigint[]) and not s.is_mistake group by v.id`,
    [versionIds, key, today(at), cruise?.from ?? null, cruise?.to ?? null]);
  return { hasAny: found.length > 0, areProven: found.every((one) => one.isProven && lasts(one, at, { from: cruise!.from!, to: cruise!.to! })) };
}

/** A cruise as its customer sees it. */
export type SavedCruise = Cruise & { isInPortOnly: boolean };

export interface ShipRecord {
  id: number; line: string; ship: string; service: ShipService; productId: string; sku: string; provider: string; evidence: string; startsOn: string; endsOn: string; verifiedOn: string; recheckOn: string;
  createdBy: string; createdAt: Date; withdrawnAt: Date | null; withdrawnBy: string | null; withdrawReason: string | null;
}
export const shipRecords = (db: Db, offset: number, limit: number): Promise<ShipRecord[]> => db.query(
  `select s.id, s.line, s.ship, s.service, s.product_id as "productId", p.sku, s.provider, s.evidence, s.starts_on as "startsOn", s.ends_on as "endsOn", s.verified_on as "verifiedOn", s.recheck_on as "recheckOn",
          s.created_by as "createdBy", s.created_at as "createdAt", s.withdrawn_at as "withdrawnAt", s.withdrawn_by as "withdrawnBy", s.withdraw_reason as "withdrawReason"
     from esim.ship_services s join esim.products p on p.id = s.product_id order by s.withdrawn_at is not null, s.recheck_on, s.id desc offset $1 limit $2`, [offset, limit]);

type CruiseServices = Pick<Services, "db" | "now">;
export type NewShipRecord = Pick<ShipRecord, "line" | "ship" | "service" | "sku" | "provider" | "evidence" | "startsOn" | "endsOn" | "verifiedOn" | "recheckOn">;
const isText = (text: string, most: number): boolean => text.trim() === text && text.length > 0 && text.length <= most;
/** From now on the plan is only sold for cruises on ships that are proven. Null when it is saved. */
export async function addShipRecord({ db, now }: CruiseServices, requestId: string, by: string, record: NewShipRecord): Promise<string | null> {
  const { line, ship, service, sku, provider, evidence, startsOn, endsOn, verifiedOn, recheckOn } = record;
  const key = shipKey(line, ship);
  if (!key || !isText(line, 100) || !isText(ship, 100)) return "ship_invalid";
  if (!isText(provider, 100) || !isText(evidence, 500)) return "evidence_invalid";
  if (![startsOn, endsOn, verifiedOn, recheckOn].every(isDate) || startsOn > endsOn || verifiedOn > recheckOn || verifiedOn > latestDay(now())) return "dates_invalid";
  // Two accounts can have the same SKU. Then the one on sale is meant.
  const named = await db.query<{ id: string; isPublished: boolean }>(`select id, id in (select product_id from esim.products_at($2)) as "isPublished" from esim.products where sku = $1`, [sku, now()]);
  if (named.length === 0) return "sku_unknown";
  const [product, ...others] = named.length > 1 ? named.filter(({ isPublished }) => isPublished) : named;
  if (!product || others.length > 0) return "sku_ambiguous";
  await db.run(
    `insert into esim.ship_services (request_id, line, ship, ship_key, service, product_id, provider, evidence, starts_on, ends_on, verified_on, recheck_on, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict (request_id) do nothing`,
    [requestId, line, ship, key, service, product.id, provider, evidence, startsOn, endsOn, verifiedOn, recheckOn, by, now()]);
  return null;
}
/** A plan that was recorded by mistake is sold for countries again. All others stay off sale until they are proven again. False when it was withdrawn before. */
export const withdrawShipRecord = async ({ db, now }: CruiseServices, id: number, by: string, reason: string, isMistake: boolean): Promise<boolean> =>
  await db.run("update esim.ship_services set withdrawn_at = $2, withdrawn_by = $3, withdraw_reason = $4, is_mistake = $5 where id = $1 and withdrawn_at is null", [id, now(), by, reason, isMistake]) > 0;

export const portsOut = async (db: Db, locale: string) => {
  const names = new Map((await listPlaces(db)).map(({ code, names: own }) => [code, placeName(code, own, locale)]));
  return (await listPorts(db)).map((port) => ({ ...port, country: names.get(port.place) ?? port.place }));
};
