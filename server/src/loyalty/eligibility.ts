import { z } from "zod";
import { type Checkout, type Component, currentRevision } from "../booking/checkout.ts";
import type { Services } from "../lib/api.ts";
import { latestDay } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import type { FlownBy, OfferFacts } from "../search/facts.ts";
import { findOffer, type IssuedOffer, parseBinding } from "../search/offers.ts";
import { hasFeature, sellingNow } from "../search/selling.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import type { Choice } from "./memberships.ts";
import { findProgramme, folded, listProgrammes, type Programme } from "./programmes.ts";

// Which programmes fit the flights of a booking. Only an airline's own programme and written rules count: what nobody has checked is unknown.
// Whether points are credited is up to the airline, so nothing here is a promise.

export interface PartnerRule {
  id: string; programmeKey: string; marketingCarrier: string; operatingCarrier: string;
  /** Null for any. */
  provider: string | null; bookingCodes: string[] | null; fareFamilies: string[] | null;
  isEligible: boolean;
  /** Where it is written, and when somebody read it. */
  source: string; checkedOn: string;
  startsOn: string; endsOn: string | null; createdBy: string; createdAt: Date; endedBy: string | null;
}
const selected = `select id, programme_key as "programmeKey", marketing_carrier as "marketingCarrier", operating_carrier as "operatingCarrier", provider,
  booking_codes as "bookingCodes", fare_families as "fareFamilies", is_eligible as "isEligible", source, to_char(checked_on, 'YYYY-MM-DD') as "checkedOn",
  to_char(starts_on, 'YYYY-MM-DD') as "startsOn", to_char(ends_on, 'YYYY-MM-DD') as "endsOn", created_by as "createdBy", created_at as "createdAt", ended_by as "endedBy" from loyalty.partner_rules`;
export const rulesFor = (db: Db, programmeKey: string): Promise<PartnerRule[]> =>
  db.query<PartnerRule>(`${selected} where programme_key = $1 order by marketing_carrier, operating_carrier, starts_on desc, id desc`, [programmeKey]);

/** Of a whole journey. "Some" also covers flights nobody knows about beside one that fits. */
export type Fit = "All" | "Some" | "None" | "Unknown";
export interface Flight extends FlownBy { date: string }

const among = (wanted: readonly string[] | null, actual: string | null): boolean | null => (wanted === null ? true : actual === null ? null : wanted.some((each) => folded(each) === folded(actual)));
function fitsFlight(programme: Programme, rules: readonly PartnerRule[], provider: string, { marketing, operating, bookingCode, fareFamily, date }: Flight): boolean | null {
  if (operating === null) return null;
  const verdicts = rules.flatMap((rule): (boolean | null)[] => {
    const isAbout = rule.programmeKey === programme.key && rule.marketingCarrier === marketing && rule.operatingCarrier === operating
      && (rule.provider === null || rule.provider === provider) && rule.startsOn <= date && (rule.endsOn === null || rule.endsOn >= date);
    const conditions = [among(rule.bookingCodes, bookingCode), among(rule.fareFamilies, fareFamily)];
    if (!isAbout || conditions.includes(false)) return [];
    return [conditions.includes(null) ? null : rule.isEligible];
  });
  // Two rules that say the opposite tell nothing.
  if (verdicts.length > 0) return verdicts.every((verdict) => verdict === verdicts[0]) ? verdicts[0]! : null;
  return programme.airlines.includes(marketing) && programme.airlines.includes(operating) ? true : null;
}
export function fitOf(programme: Programme, rules: readonly PartnerRule[], provider: string, flights: readonly Flight[]): Fit {
  const found = flights.map((flight) => fitsFlight(programme, rules, provider, flight));
  if (found.length === 0) return "Unknown";
  if (found.every((fits) => fits === true)) return "All";
  return found.includes(true) ? "Some" : found.includes(null) ? "Unknown" : "None";
}

type FlightFacts = Extract<OfferFacts, { product: "Flight" }>;
/** The flights as they were when the supplier was last asked about the offer. */
function flightsOf({ ways, passengers }: FlightFacts, provider: string): Flight[] {
  const flown = passengers?.loyalty?.flights;
  return ways.flat().map(({ departure, marketingCarrier, operatingCarrier }, index) => ({
    // Without a word about who flies it, our own record repeats the airline that sells it.
    ...(flown?.[index] ?? { marketing: marketingCarrier, operating: provider === DUFFEL || operatingCarrier !== marketingCarrier ? operatingCarrier : null, bookingCode: null, fareFamily: null }),
    date: departure.slice(0, 10),
  }));
}
type FitServices = Pick<Services, "db" | "suppliers">;
interface Found { programme: Programme; fit: Fit; /** What the supplier calls it, when a number would go to the airline. */ code: string | null }
/** Every airline programme that can be chosen, for flights from this supplier. */
async function findFits({ db, suppliers }: FitServices, facts: FlightFacts, provider: string, market: string): Promise<Found[]> {
  const flights = flightsOf(facts, provider);
  const [programmes, rules, selling] = await Promise.all([
    listProgrammes(db), db.query<PartnerRule>(`${selected} where marketing_carrier = any($1::text[])`, [flights.map(({ marketing }) => marketing)]), sellingNow(db, suppliers)]);
  // Only where the supplier says that it passes numbers on with this very offer.
  const isSending = facts.passengers?.loyalty?.isForwarded === true && hasFeature(selling, "LoyaltyNumbers", provider, market);
  return programmes.filter(({ kind, retiredOn }) => kind === "Airline" && !retiredOn).map((programme) => {
    const fit = fitOf(programme, rules, provider, flights);
    const code = programme.supplierCodes.find((each) => each.provider === provider && each.product === "Flight")?.code ?? null;
    return { programme, fit, code: isSending && fit !== "None" ? code : null };
  });
}
/** For the customer, the best first. */
export async function programmesFor(services: FitServices, checkout: Checkout, { offerId, providerBinding }: Component) {
  const facts = currentRevision(checkout).components.find((component) => component.offerId === offerId)?.facts;
  if (facts?.product !== "Flight") return [];
  const offer = await findOffer(services.db, offerId);
  const order: Fit[] = ["All", "Some", "Unknown", "None"];
  return (await findFits(services, facts, parseBinding(providerBinding)?.provider ?? "", offer?.pointOfSale ?? ""))
    .map(({ programme: { key, kind, name }, fit, code }) => ({ programme: { key, kind, name }, fit, isSent: code !== null })).sort((a, b) => order.indexOf(a.fit) - order.indexOf(b.fit));
}
/** What goes to the supplier with a flight, by traveller. The rest is only kept by us. */
export async function numbersToSend(services: FitServices, { facts, provider, pointOfSale }: IssuedOffer, choices: readonly Choice[]): Promise<Map<string, { code: string; number: string }>> {
  const wanted = choices.filter(({ mayBeSent, programme }) => mayBeSent && programme.key !== null);
  if (wanted.length === 0 || facts?.product !== "Flight") return new Map();
  const fits = await findFits(services, facts, provider, pointOfSale);
  return new Map(wanted.flatMap(({ travellerId, programme, number }) => {
    const code = fits.find((each) => each.programme.key === programme.key)?.code;
    return code ? [[travellerId, { code, number }]] : [];
  }));
}

const day = z.iso.date();
const carrier = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2}$/);
/** Codes or names, one in each line or after a comma. Empty for any. */
const list = (most: number, upper: boolean) => z.string().transform((text) => [...new Set(text.split(/[\n,]/).map((part) => (upper ? part.trim().toUpperCase() : part.trim())).filter(Boolean))])
  .refine((parts) => parts.length <= 40 && parts.every((part) => part.length <= most)).transform((parts) => (parts.length === 0 ? null : parts));
const ruleForm = z.object({
  marketing: carrier, operating: carrier, provider: z.enum(["", LITEAPI, DUFFEL]), codes: list(2, true), families: list(100, false), verdict: z.enum(["eligible", "not-eligible"]),
  source: z.string().trim().min(1).max(500), checked: day, starts: day, ends: day.or(z.literal("")),
}).refine(({ starts, ends }) => ends === "" || ends >= starts);
export type RuleForm = z.input<typeof ruleForm>;

type RuleServices = Pick<Services, "db" | "now">;
/** Returns what is wrong, or null. */
export async function addRule({ db, now }: RuleServices, by: string, programmeKey: string, form: RuleForm): Promise<string | null> {
  const read = ruleForm.safeParse(form);
  if (!read.success) return `${String(read.error.issues[0]?.path[0] ?? "ends")}_invalid`;
  const rule = read.data;
  if (rule.checked > latestDay(now())) return "checked_invalid";
  if ((await findProgramme(db, programmeKey))?.kind !== "Airline") return "programme_unknown";
  await db.run(
    `insert into loyalty.partner_rules (id, programme_key, marketing_carrier, operating_carrier, provider, booking_codes, fare_families, is_eligible, source, checked_on, starts_on, ends_on, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [uuidv7(now()), programmeKey, rule.marketing, rule.operating, rule.provider || null, rule.codes, rule.families, rule.verdict === "eligible", rule.source, rule.checked, rule.starts, rule.ends || null, by, now()]);
  return null;
}
/** Yesterday becomes its last day. One that has not started yet never applies. */
export const endRule = ({ db, now }: RuleServices, by: string, programmeKey: string, id: string): Promise<number> => db.run(
  "update loyalty.partner_rules set ends_on = $3::date - 1, ended_by = $4 where id = $1 and programme_key = $2 and ended_by is null and (ends_on is null or ends_on >= $3::date)",
  [id, programmeKey, now().toISOString().slice(0, 10), by]);
