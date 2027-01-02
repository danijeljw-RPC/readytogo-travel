import { z } from "zod";
import type { Services } from "../lib/api.ts";
import { latestDay } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import type { Environment } from "../search/capabilities.ts";
import { parseBinding } from "../search/offers.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import type { Checkout, Component } from "./checkout.ts";
import { isBooked } from "./customer-messages.ts";

// Nuitée's own desk changes flights for our customers, and charges them itself. We show how to reach it, and remember only that somebody did:
// what the desk did comes back with the booking. Nothing here asks Nuitée for anything, so it works while Nuitée does not answer.

/** Those that the customer wants, and so pays for. */
const wishes = { Dates: "Other dates or flights", Name: "Correct a name", Cabin: "Better cabin", OneTraveller: "Cancel for one traveller", Cancellation: "Cancel the booking" } as const;
export const deskTopics = { ...wishes, AirlineChange: "The airline changed the flights", Assistance: "Special assistance", Urgent: "Urgent help at the airport", Other: "Other" } as const;
type Topic = keyof typeof deskTopics;
const channels = ["Email", "Phone"] as const;
export const deskContactBody = z.strictObject({ topic: z.enum(Object.keys(deskTopics) as [Topic, ...Topic[]]), channel: z.enum(channels) });

const hour = 60 * 60_000;
const day = 24 * hour;

export interface DeskInput {
  name: string; email: string; soonEmail: string; travellingEmail: string; urgentEmail: string; urgentPhone: string; hours: string; languages: string;
  feeAmount: string; feeCurrency: string; escalation: string; evidence: string; verifiedOn: string;
}
export type Desk = Omit<DeskInput, "urgentPhone" | "feeAmount" | "feeCurrency"> & {
  id: number; isShown: boolean; urgentPhone: string | null; feeAmount: number | null; feeCurrency: string | null; createdBy: string; createdAt: Date;
};
export const desksOf = (db: Db, environment: Environment, limit = 1): Promise<Desk[]> => db.query<Desk>(
  `select id, is_shown as "isShown", name, email, soon_email as "soonEmail", travelling_email as "travellingEmail", urgent_email as "urgentEmail", urgent_phone as "urgentPhone", hours, languages,
          fee_amount::float8 as "feeAmount", fee_currency as "feeCurrency", escalation, evidence, verified_on::text as "verifiedOn", created_by as "createdBy", created_at as "createdAt"
     from booking.service_desks where environment = $1 and provider = $2 order by id desc limit $3`, [environment, LITEAPI, limit]);
export const shownDesk = async (db: Db, environment: Environment): Promise<Desk | null> => {
  const [desk] = await desksOf(db, environment);
  return desk?.isShown ? desk : null;
};

const isEmail = (text: string) => text.length <= 254 && /^[^\s@<>"?&]+@[^\s@<>"?&]+\.[^\s@<>"?&]+$/.test(text);
const isText = (text: string, most: number) => text.length > 0 && text.length <= most;
const isDate = (text: string) => /^\d{4}-\d\d-\d\d$/.test(text) && !Number.isNaN(Date.parse(text));

/** Returns the code of what is wrong, or null. */
export const saveDesk = ({ db, now }: Pick<Services, "db" | "now">, environment: Environment, typed: DeskInput, { isShown, seen, requestId, subject }: { isShown: boolean; seen: number; requestId: string; subject: string }): Promise<string | null> =>
  db.transaction(async (tx) => {
    const input = Object.fromEntries(Object.entries(typed).map(([key, value]) => [key, value.trim()])) as unknown as DeskInput;
    const [phone, fee, currency] = [input.urgentPhone.replace(/[\s()-]/g, ""), input.feeAmount, input.feeCurrency.toUpperCase()];
    if (![input.email, input.soonEmail, input.travellingEmail, input.urgentEmail].every(isEmail)) return "desk_email_invalid";
    if (phone && !/^\+[1-9]\d{6,14}$/.test(phone)) return "desk_phone_invalid";
    if (!isText(input.name, 100) || !isText(input.hours, 200) || !isText(input.languages, 200) || !isText(input.escalation, 200)) return "desk_details_invalid";
    if ((fee || currency) && !(/^\d{1,6}(\.\d{1,2})?$/.test(fee) && Number(fee) > 0 && /^[A-Z]{3}$/.test(currency))) return "desk_fee_invalid";
    if (!isText(input.evidence, 500)) return "desk_evidence_invalid";
    if (!isDate(input.verifiedOn) || input.verifiedOn > latestDay(now())) return "verified_invalid";
    await tx.run("lock table booking.service_desks in share row exclusive mode");
    if (await tx.one("select 1 from booking.service_desks where request_id = $1", [requestId])) return null;
    if (((await desksOf(tx, environment))[0]?.id ?? 0) !== seen) return "switch_changed";
    await tx.run(
      `insert into booking.service_desks (request_id, environment, provider, is_shown, name, email, soon_email, travelling_email, urgent_email, urgent_phone, hours, languages,
                                          fee_amount, fee_currency, escalation, evidence, verified_on, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [requestId, environment, LITEAPI, isShown, input.name, input.email, input.soonEmail, input.travellingEmail, input.urgentEmail, phone || null, input.hours, input.languages,
        fee ? Number(fee) : null, fee ? currency : null, input.escalation, input.evidence, input.verifiedOn, subject, now()]);
    return null;
  });

/** Nuitée has an address of its own for flights that leave within two days, and for travellers on their way. */
export function deskEmail(desk: Desk, flights: readonly { scheduledDeparture: string }[], now: Date): string {
  const first = Math.min(...flights.map(({ scheduledDeparture }) => Date.parse(scheduledDeparture)));
  return now.getTime() >= first ? desk.travellingEmail : first - now.getTime() < 2 * day ? desk.soonEmail : desk.email;
}

export interface DeskContact { componentId: string; topic: Topic; channel: (typeof channels)[number]; contactedAt: Date }
export const deskContactsOf = (db: Db, componentIds: readonly string[]): Promise<DeskContact[]> => db.query<DeskContact>(
  `select component_booking_id as "componentId", topic, channel, contacted_at as "contactedAt" from booking.desk_contacts
    where component_booking_id = any($1::uuid[]) order by contacted_at desc, id desc`, [componentIds]);

type DeskServices = Pick<Services, "db" | "suppliers" | "now">;
/** The desk's way in for a booking that it can help with, and null for any other: our own support is there for all. */
async function deskFor({ db, suppliers, now }: DeskServices, checkout: Checkout, component: Component) {
  const latest = checkout.trips.find(({ componentId }) => componentId === component.id)?.latest;
  const reference = component.providerBookingReference;
  if (component.product !== "Flight" || !isBooked(component.status) || !reference || parseBinding(component.providerBinding)?.provider !== LITEAPI || !latest?.flights.length) return null;
  const [start, end] = [Math.min(...latest.flights.map((flight) => Date.parse(flight.scheduledDeparture))), Math.max(...latest.flights.map((flight) => Date.parse(flight.scheduledArrival)))];
  if (now().getTime() > end + day) return null;
  const desk = await shownDesk(db, suppliers.environment);
  if (!desk) return null;
  const isNear = start - now().getTime() < 2 * day;
  const usual = deskEmail(desk, latest.flights, now());
  return {
    name: desk.name, hours: desk.hours, languages: desk.languages,
    fee: desk.feeAmount === null ? null : { amount: desk.feeAmount, currency: desk.feeCurrency! },
    bookingId: reference, bookingReference: latest.confirmation ?? null, airlineReferences: latest.airlineReferences ?? [],
    topics: (Object.keys(deskTopics) as Topic[]).filter((topic) => topic !== "Urgent" || isNear).map((topic) => ({
      topic, email: topic === "Urgent" ? desk.urgentEmail : usual, phone: topic === "Urgent" ? desk.urgentPhone : null, hasFee: desk.feeAmount !== null && Object.hasOwn(wishes, topic),
    })),
  };
}
export async function shownServiceDesk(services: DeskServices, checkout: Checkout, component: Component) {
  const [desk, contacts] = [await deskFor(services, checkout, component), await deskContactsOf(services.db, [component.id])];
  return { desk, contacts: contacts.map(({ topic, channel, contactedAt }) => ({ topic, channel, contactedAt: contactedAt.toISOString() })) };
}

/** Keeps that a customer turned to the desk. Opening the same email again within a day is the same contact. Returns the code of what stopped it, or null. */
export async function keepDeskContact(services: DeskServices, checkout: Checkout, component: Component, { topic, channel }: z.infer<typeof deskContactBody>): Promise<string | null> {
  const offered = (await deskFor(services, checkout, component))?.topics.find((one) => one.topic === topic);
  if (!offered || (channel === "Phone" && !offered.phone)) return "service_desk_not_available";
  const now = services.now();
  await services.db.transaction(async (tx) => {
    await tx.run("select 1 from booking.component_bookings where id = $1 for update", [component.id]);
    await tx.run(
      `insert into booking.desk_contacts (id, component_booking_id, topic, channel, contacted_at) select $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::timestamptz
        where not exists (select 1 from booking.desk_contacts where component_booking_id = $2 and topic = $3 and channel = $4 and contacted_at > $5::timestamptz - interval '1 day')`,
      [uuidv7(now), component.id, topic, channel, now]);
    // What the desk changes should show soon, even if Nuitée's event about it is lost.
    await tx.run(
      `update booking.reconciliation_work set status = 'Pending', due_at = case when status = 'Completed' then $2 else least(due_at, $2) end
        where component_booking_id = $1 and status in ('Pending', 'Completed')`, [component.id, new Date(now.getTime() + hour)]);
  });
  return null;
}

/** Hourly for three days after a customer turned to the desk. */
export async function nextDeskCheck(db: Db, { id, product, status }: Component, now: Date): Promise<Date | null> {
  if (product !== "Flight" || !isBooked(status)) return null;
  return await db.one("select 1 from booking.desk_contacts where component_booking_id = $1 and contacted_at > $2", [id, new Date(now.getTime() - 3 * day)]) ? new Date(now.getTime() + hour) : null;
}
