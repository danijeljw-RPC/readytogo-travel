import type { Services } from "../lib/api.ts";
import { isDate } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import type { Suppliers } from "../suppliers/index.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { type Capability, type Environment, takesPayment } from "./capabilities.ts";
import { openQuestions } from "./launch.ts";
import type { IssuedOffer } from "./offers.ts";

// What we may sell from hotel and flight suppliers right now. A supplier has to be connected, and staff have to have switched the product on with what proves that our account may.
// This is only asked before money is taken. Bookings that are paid for, and all that comes after, go on without it.

export const environments = ["Sandbox", "Production"] as const;
/** Where we sell. */
export const markets = ["AU"] as const;
/** What a supplier offers that we have to be allowed to use. What is not built can be on for nobody. */
export const features = {
  Hotels: { name: "Hotels", providers: [LITEAPI], isBuilt: true },
  Flights: { name: "Flights", providers: [LITEAPI, DUFFEL], isBuilt: true },
  Experiences: { name: "Tours and activities", providers: [LITEAPI], isBuilt: true },
  HotelPayLater: { name: "Hotels, paid later by card", providers: [LITEAPI], isBuilt: false },
  FlightPayLater: { name: "Flights, paid later by card", providers: [LITEAPI], isBuilt: false },
  PrivateRates: { name: "Private rates for signed-in customers, and savings", providers: [LITEAPI], isBuilt: true },
  Perks: { name: "Perks at hotels", providers: [LITEAPI], isBuilt: true },
  Receipts: { name: "Receipts from the supplier for hotel payments", providers: [LITEAPI], isBuilt: true },
  StayRequests: { name: "Requests to hotels", providers: [LITEAPI], isBuilt: true },
  GuestNames: { name: "Corrected names on hotel bookings", providers: [LITEAPI], isBuilt: true },
  StayChanges: { name: "Other dates or guests for booked hotels", providers: [LITEAPI], isBuilt: true },
  HotelEsims: { name: "eSIMs from the supplier with hotels", providers: [LITEAPI], isBuilt: true },
  HotelRides: { name: "Uber vouchers with hotels", providers: [LITEAPI], isBuilt: true },
  FlightRequests: { name: "Assistance, meal and equipment requests on flights", providers: [LITEAPI], isBuilt: true },
  LoyaltyNumbers: { name: "Loyalty numbers sent to airlines", providers: [LITEAPI], isBuilt: true },
  FlexibleDates: { name: "Flight prices for nearby dates", providers: [LITEAPI], isBuilt: true },
  SeatMaps: { name: "Seats on flights", providers: [LITEAPI], isBuilt: true },
  LaterSeatsAndBags: { name: "Seats and bags after ticketing", providers: [LITEAPI], isBuilt: true },
  Extras: { name: "Extra bags on flights", providers: [LITEAPI], isBuilt: true },
  Margin: { name: "Our own margin", providers: [LITEAPI], isBuilt: true },
  MarginReports: { name: "Commission reports from the supplier", providers: [LITEAPI], isBuilt: true },
} as const satisfies Record<string, { name: string; providers: readonly string[]; isBuilt: boolean }>;
export type Feature = keyof typeof features;
export const isFeature = (value: string): value is Feature => Object.hasOwn(features, value);
/** Suppliers that take no payment from customers can be tried out, and never sell for real. */
export const canBeSwitched = (feature: Feature, provider: string, environment: Environment): boolean =>
  features[feature].isBuilt && (features[feature].providers as readonly string[]).includes(provider) && (environment === "Sandbox" || takesPayment(provider));

/** What staff switch on to sell a product at all. */
export const soldAs = { Accommodation: "Hotels", Flight: "Flights", Experience: "Experiences" } as const satisfies Record<Capability["product"], Feature>;

export interface Selling { environment: Environment; isStopped: boolean; capabilities: Capability[]; /** Written as "LiteAPI Airline QF". */ blocked: ReadonlySet<string>; /** Written as "LiteAPI AU Perks". */ on: ReadonlySet<string> }

const newestSwitches = "select distinct on (environment, market, provider, feature) * from booking.supplier_switches order by environment, market, provider, feature, id desc";
const newestBlocks = "select distinct on (environment, provider, kind, code) * from booking.supplier_blocks order by environment, provider, kind, code, id desc";

export async function sellingNow(db: Db, { environment, capabilities }: Pick<Suppliers, "environment" | "capabilities">): Promise<Selling> {
  const switches = await db.query<{ provider: string | null; market: string; feature: string; isOn: boolean }>(
    `select provider, market, feature, is_on as "isOn" from (${newestSwitches}) s where environment = $1`, [environment]);
  const blocks = await db.query<{ name: string }>(`select concat_ws(' ', provider, kind, code) as name from (${newestBlocks}) b where environment = $1 and is_blocked`, [environment]);
  const stoppedIn = new Set(switches.filter(({ feature, isOn }) => feature === "All" && !isOn).map(({ market }) => market));
  const on = new Set(switches.filter(({ isOn, market }) => isOn && !stoppedIn.has(market)).map(({ provider, market, feature }) => `${provider} ${market} ${feature}`));
  const open = environment === "Production" ? await openQuestions(db) : null;
  return {
    environment, isStopped: stoppedIn.size > 0, blocked: new Set(blocks.map(({ name }) => name)), on,
    capabilities: capabilities.map((capability) => {
      const feature = soldAs[capability.product];
      const enabled = capability.environment === environment && canBeSwitched(feature, capability.provider, environment) && on.has(`${capability.provider} ${capability.pointOfSale} ${feature}`)
        && !open?.[feature].length;
      return { ...capability, enabled, productionEnabled: enabled && environment === "Production" };
    }),
  };
}

/** Whether staff have switched on something that a supplier offers beside its plain flights and rooms. */
export const hasFeature = ({ on, environment }: Selling, feature: Feature, provider: string, market: string): boolean => canBeSwitched(feature, provider, environment) && on.has(`${provider} ${market} ${feature}`);

/** Whether we do not sell this airline or hotel. An airline counts wherever it flies a part of the way. */
export function isBlocked({ blocked }: Selling, { provider, product, hotelId, carrierCode, facts }: Pick<IssuedOffer, "provider" | "product" | "hotelId" | "carrierCode" | "facts">): boolean {
  if (product === "Hotel") return hotelId ? blocked.has(`${provider} Hotel ${hotelId}`) : [...blocked].some((name) => name.startsWith(`${provider} Hotel `));
  const flown = facts?.product === "Flight" ? facts.ways.flat().flatMap(({ marketingCarrier, operatingCarrier }) => [marketingCarrier, operatingCarrier]) : [];
  return [carrierCode, ...flown].some((code) => code !== null && blocked.has(`${provider} Airline ${code}`));
}

// What staff do with it.

interface Changed { id: number; environment: Environment; provider: string | null; reason: string; createdBy: string; createdAt: Date }
export interface Switch extends Changed { market: string; /** A name that is not known any more is on for nobody. */ feature: string; isOn: boolean; evidence: string | null; verifiedOn: string | null }
export interface Block extends Changed { kind: "Airline" | "Hotel"; code: string; isBlocked: boolean }
const changed = `id, environment, provider, reason, created_by as "createdBy", created_at as "createdAt"`;
const switchColumns = `${changed}, market, feature, is_on as "isOn", evidence, verified_on::text as "verifiedOn"`;
const blockColumns = `${changed}, kind, code, is_blocked as "isBlocked"`;
export const currentSwitches = (db: Db): Promise<Switch[]> => db.query(`select ${switchColumns} from (${newestSwitches}) s`);
export const currentBlocks = (db: Db): Promise<Block[]> => db.query(`select ${blockColumns} from (${newestBlocks}) b where is_blocked order by environment, kind, code`);
export const pastSwitches = (db: Db, limit: number): Promise<Switch[]> => db.query(`select ${switchColumns} from booking.supplier_switches order by id desc limit $1`, [limit]);
export const pastBlocks = (db: Db, limit: number): Promise<Block[]> => db.query(`select ${blockColumns} from booking.supplier_blocks order by id desc limit $1`, [limit]);

type ChangeServices = Pick<Services, "db" | "now">;
interface By { requestId: string; subject: string; reason: string }
const reasonProblem = (reason: string) => (reason.trim() && reason.length <= 500 ? null : "reason_invalid");

export interface SwitchInput { environment: Environment; market: string; /** Null for the emergency stop. */ target: { provider: string; feature: Feature } | null; isOn: boolean; evidence: string; verifiedOn: string; /** The newest line that they saw, or 0. */ seen: number }
export const setSwitch = ({ db, now }: ChangeServices, { environment, market, target, isOn, evidence, verifiedOn, seen }: SwitchInput, { requestId, subject, reason }: By): Promise<string | null> => db.transaction(async (tx) => {
  const problem = reasonProblem(reason);
  if (problem) return problem;
  if (target && isOn) {
    if (!canBeSwitched(target.feature, target.provider, environment)) return "feature_unavailable";
    if (!evidence.trim() || evidence.length > 500) return "evidence_invalid";
    if (!isDate(verifiedOn) || verifiedOn > now().toISOString().slice(0, 10)) return "verified_invalid";
  }
  if (isOn && target && environment === "Production" && (target.feature === "Hotels" || target.feature === "Flights") && (await openQuestions(tx))[target.feature].length > 0) return "answers_missing";
  await tx.run("lock table booking.supplier_switches in share row exclusive mode");
  if (await tx.one("select 1 from booking.supplier_switches where request_id = $1", [requestId])) return null;
  const [provider, feature] = target ? [target.provider, target.feature] : [null, "All"];
  const newest = await tx.one<{ id: number; isOn: boolean }>(
    `select id, is_on as "isOn" from booking.supplier_switches where environment = $1 and market = $2 and provider is not distinct from $3 and feature = $4 order by id desc limit 1`, [environment, market, provider, feature]);
  // Whoever stops everything does so whatever somebody else has just done.
  if ((target || isOn) && (newest?.id ?? 0) !== seen) return "switch_changed";
  await tx.run(
    `insert into booking.supplier_switches (request_id, environment, provider, market, feature, is_on, evidence, verified_on, reason, created_by, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [requestId, environment, provider, market, feature, isOn, target && isOn ? evidence.trim() : null, target && isOn ? verifiedOn : null, reason.trim(), subject, now()]);
  return null;
});

export interface BlockInput { environment: Environment; provider: string; kind: string; code: string; isBlocked: boolean }
export const setBlock = ({ db, now }: ChangeServices, { environment, provider, kind, code, isBlocked: wanted }: BlockInput, { requestId, subject, reason }: By): Promise<string | null> => db.transaction(async (tx) => {
  const problem = reasonProblem(reason);
  if (problem) return problem;
  const isKnown = kind === "Airline" ? /^[A-Z0-9]{2}$/.test(code) : kind === "Hotel" && provider === LITEAPI && /^[A-Za-z0-9_-]{1,100}$/.test(code);
  if (!isKnown || ![LITEAPI, DUFFEL].includes(provider)) return "block_invalid";
  await tx.run("lock table booking.supplier_blocks in share row exclusive mode");
  // Doing it twice adds nothing.
  await tx.run(
    `insert into booking.supplier_blocks (request_id, environment, provider, kind, code, is_blocked, reason, created_by, created_at) select $1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::boolean, $7::varchar, $8::varchar, $9::timestamptz
      where coalesce((select is_blocked from booking.supplier_blocks where environment = $2 and provider = $3 and kind = $4 and code = $5 order by id desc limit 1), false) <> $6 on conflict (request_id) do nothing`,
    [requestId, environment, provider, kind, code, wanted, reason.trim(), subject, now()]);
  return null;
});
