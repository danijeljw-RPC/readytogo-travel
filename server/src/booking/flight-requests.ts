import { z } from "zod";
import type { DataKeys, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { markUsed, wasUsed } from "../lib/idempotency.ts";
import { uuidv7 } from "../lib/ids.ts";
import { seal, unseal } from "../lib/protect.ts";
import { putAside } from "../retention/aside.ts";
import { notHeldFor } from "../retention/policies.ts";
import { parseBinding } from "../search/offers.ts";
import { type Feature, hasFeature, markets, sellingNow } from "../search/selling.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { caseKey, openCase } from "./cases.ts";
import type { Checkout, Component } from "./checkout.ts";
import { isBooked } from "./customer-messages.ts";
import { loadCheckout } from "./store.ts";
import type { BookingSegment } from "./suppliers.ts";

// Help, meals and equipment for one traveller on each of their flights. Nuitée documents no way to send these, so staff pass them on and record what the airline says.
// Nothing here costs anything or promises anything: each flight has an answer of its own.

export const flightRequestKinds = {
  Wheelchair: "Wheelchair", Mobility: "Help with walking or stairs", Vision: "Help for low vision", Hearing: "Help for hearing loss", MedicalEquipment: "Medical equipment",
  Bassinet: "Bassinet", Meal: "Meal", Pet: "Pet", SportsEquipment: "Sports equipment", Other: "Other",
} as const;
export const meals = { Vegetarian: "vegetarian", Vegan: "vegan", Halal: "halal", Kosher: "kosher", GlutenFree: "gluten-free", Diabetic: "diabetic", LowLactose: "low lactose", Child: "for a child" } as const;
type Kind = keyof typeof flightRequestKinds;
type Meal = keyof typeof meals;
const keysOf = <T extends string>(names: Record<T, string>) => Object.keys(names) as [T, ...T[]];
export const flightAnswers = ["Confirmed", "Declined"] as const;

const mostRequests = 60;
const category = "FlightRequests";

export const flightRequestBody = z.strictObject({
  travellerId: z.guid().toLowerCase(), flights: z.array(z.string().min(1).max(100)).min(1).max(20), kind: z.enum(keysOf(flightRequestKinds)), meal: z.enum(keysOf(meals)).nullish(),
  note: z.string().max(300).nullish(), hasConsent: z.boolean(),
});
type Asked = { kind: Kind; meal: Meal | null; note: string | null };
interface Row { id: string; componentId: string; travellerId: string; flight: string; request: string; status: "Requested" | (typeof flightAnswers)[number]; createdAt: Date }
export type FlightRequest = Omit<Row, "request"> & Asked;

const purpose = "flight-requests";
/** One whose key is gone cannot be read any more and is left out. */
export async function flightRequestsOf(db: Db, keys: DataKeys, componentIds: readonly string[]): Promise<FlightRequest[]> {
  const rows = await db.query<Row>(
    `select id, component_booking_id as "componentId", traveller_id as "travellerId", flight, protected_request as request, status, created_at as "createdAt"
       from booking.flight_requests where component_booking_id = any($1::uuid[]) and withdrawn_at is null order by right(flight, 8), flight, created_at, id`, [componentIds]);
  return rows.flatMap(({ request, ...row }) => {
    try {
      return [{ ...row, ...unseal<Asked>(keys, purpose, row.componentId, request) }];
    } catch {
      console.error(JSON.stringify({ message: "a flight request cannot be read", requestId: row.id }));
      return [];
    }
  });
}

const flightsOf = (checkout: Checkout, component: Component): BookingSegment[] =>
  (component.product === "Flight" && checkout.trips.find(({ componentId }) => componentId === component.id)?.latest?.flights) || [];
/** The flight as it was when it was asked about, which stays readable when the airline changes it. */
export function flightNamed(flight: string) {
  const [number = "", origin = "", destination = "", date = ""] = flight.split("-");
  return { number, origin, destination, date: date.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3") };
}

type RequestServices = Pick<Services, "db" | "suppliers" | "payments" | "now">;
/** The flights that have not left yet, as long as the booking stands and staff have switched the feature on. */
export async function flightsAhead({ db, suppliers, now }: RequestServices, checkout: Checkout, component: Component, feature: Feature): Promise<BookingSegment[]> {
  const ahead = flightsOf(checkout, component).filter(({ scheduledDeparture }) => Date.parse(scheduledDeparture) > now().getTime());
  if (ahead.length === 0 || !isBooked(component.status) || parseBinding(component.providerBinding)?.provider !== LITEAPI) return [];
  const selling = await sellingNow(db, suppliers);
  return markets.some((market) => hasFeature(selling, feature, LITEAPI, market)) ? ahead : [];
}
const openFlights = (services: RequestServices, checkout: Checkout, component: Component) => flightsAhead(services, checkout, component, "FlightRequests");

export async function shownFlightRequests(services: RequestServices, checkout: Checkout, component: Component) {
  const [requests, flights] = await Promise.all([flightRequestsOf(services.db, services.payments.dataKeys, [component.id]), openFlights(services, checkout, component)]);
  return {
    flights: requests.length >= mostRequests ? [] : flights.map(({ identity }) => ({ id: identity, ...flightNamed(identity) })),
    requests: requests.map(({ id, travellerId, flight, kind, meal, note, status, createdAt }) => ({ id, travellerId, flight: { id: flight, ...flightNamed(flight) }, kind, meal, note, status, createdAt })),
  };
}

const lock = (tx: Db, component: Component) => tx.one<{ status: Component["status"] }>(
  `select c.status from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id where c.id = $1 for update of s`, [component.id]);
const tell = (db: Db, now: Date, componentId: string, reason: "flight_request_waiting" | "flight_request_flight_changed") =>
  openCase(db, now, { scope: "flight-request", key: [componentId], componentId, category, reason });

/** Returns why it was refused, or null. */
export async function askAirline(services: RequestServices, checkout: Checkout, component: Component, body: z.output<typeof flightRequestBody>, key: string): Promise<string | null> {
  const note = body.note?.replace(/\s+/g, " ").trim() || null;
  const meal = body.meal ?? null;
  const isOurs = checkout.travellers.some(({ travellerId, offerId }) => travellerId === body.travellerId && offerId === component.offerId);
  if (!body.hasConsent) return "flight_request_consent_required";
  if (!isOurs || new Set(body.flights).size !== body.flights.length || (body.kind === "Meal") !== (meal !== null) || (body.kind === "Other" && !note)) return "flight_request_invalid";
  const open = await openFlights(services, checkout, component);
  const { db, payments: { dataKeys } } = services;
  const now = services.now();
  const used = { customerId: checkout.customerId, operation: `AskAirline:${component.id}`, key };
  return db.transaction(async (tx) => {
    const locked = await lock(tx, component);
    // Its own rows may be gone, and a late repeat must not undo what the customer did since.
    if (await wasUsed(tx, used) || await tx.one("select 1 from booking.flight_requests where component_booking_id = $1 and request_key = $2", [component.id, key])) return null;
    // The airline may have changed the flights since the checkout was read. Whoever does that has saved it before we got the lock.
    const booked = flightsOf((await loadCheckout(tx, checkout.id))!, component);
    const isOpen = (flight: string) => [open, booked].every((list) => list.some(({ identity }) => identity === flight));
    if (!locked || !isBooked(locked.status) || !body.flights.every(isOpen)) return "flight_request_not_possible";
    const before = await flightRequestsOf(tx, dataKeys, [component.id]);
    if (before.length + body.flights.length > mostRequests) return "flight_request_not_possible";
    if (body.kind !== "Other" && before.some((request) => request.travellerId === body.travellerId && request.kind === body.kind && body.flights.includes(request.flight) && request.status !== "Declined")) return "flight_request_repeated";
    const endsOn = booked.at(-1)!.scheduledArrival.slice(0, 10);
    for (const flight of body.flights) {
      await tx.run(
        `insert into booking.flight_requests (id, component_booking_id, request_key, traveller_id, flight, protected_request, status, consented_at, created_at, trip_ends_on)
         values ($1, $2, $3, $4, $5, $6, 'Requested', $7, $7, $8)`,
        [uuidv7(now), component.id, key, body.travellerId, flight, seal(dataKeys[0], purpose, component.id, { kind: body.kind, meal, note } satisfies Asked), now, endsOn]);
    }
    await tell(tx, now, component.id, "flight_request_waiting");
    await markUsed(tx, now, used);
    return null;
  });
}

const withdrawnCase = (componentId: string) => ({ scope: "flight-request", key: [componentId], componentId, category, reason: "flight_request_withdrawn" });
/** The traveller's words are deleted at once. The airline may have them already, so staff take it up with them, and keep for that whose request it was and for which flight. Safe to repeat. */
export const withdrawFlightRequest = ({ db, now }: Pick<Services, "db" | "now">, component: Component, id: string): Promise<void> => db.transaction(async (tx) => {
  await lock(tx, component);
  const noted = await tx.run(
    `insert into booking.flight_request_withdrawals (request_id, component_booking_id, traveller_id, flight, status, asked_at, withdrawn_at, trip_ends_on)
     select id, component_booking_id, traveller_id, flight, status, created_at, $3, trip_ends_on from booking.flight_requests
      where id = $1 and component_booking_id = $2 and withdrawn_at is null and status <> 'Declined'`, [id, component.id, now()]);
  if (noted === 0) return;
  await remove(tx, now(), component.id, [id]);
  await openCase(tx, now(), withdrawnCase(component.id));
});

export interface FlightWithdrawal { id: string; componentId: string; travellerId: string; flight: string; status: Row["status"]; askedAt: Date; withdrawnAt: Date }
/** Those that the airline still has to be told of. */
export const openWithdrawals = (db: Db, componentIds: readonly string[]) => db.query<FlightWithdrawal>(
  `select request_id as id, component_booking_id as "componentId", traveller_id as "travellerId", flight, status, asked_at as "askedAt", withdrawn_at as "withdrawnAt"
     from booking.flight_request_withdrawals where component_booking_id = any($1::uuid[]) and done_at is null order by right(flight, 8), flight, withdrawn_at, request_id`, [componentIds]);
/** The airline knows. The case goes with the last one. Returns false when there is no such withdrawal. */
export const finishWithdrawal = ({ db, now }: Pick<Services, "db" | "now">, checkoutId: string, id: string, subject: string): Promise<boolean> => db.transaction(async (tx) => {
  const owner = await tx.one<{ componentId: string }>(
    `select c.id as "componentId" from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id
       join booking.flight_request_withdrawals w on w.component_booking_id = c.id where s.id = $1 and w.request_id = $2 for update of s`, [checkoutId, id]);
  if (!owner) return false;
  await tx.run("update booking.flight_request_withdrawals set done_at = $2, done_by = $3 where request_id = $1 and done_at is null", [id, now(), subject]);
  if ((await openWithdrawals(tx, [owner.componentId])).length === 0) {
    await tx.run("update booking.operational_cases set resolved_at = $2 where dedupe_key = $1 and resolved_at is null", [caseKey(withdrawnCase(owner.componentId)), now()]);
  }
  return true;
});

const remove = (tx: Db, now: Date, componentId: string, ids: readonly string[] | null) => putAside(tx, now, "FlightRequests", "booking.flight_requests", componentId, ids);
/** The flight is cancelled, so the airline needs to be told nothing either. */
export const forgetFlightRequests = async (tx: Db, now: Date, componentId: string): Promise<void> => {
  await remove(tx, now, componentId, null);
  await tx.run(`delete from booking.flight_request_withdrawals where component_booking_id = $1 and ${notHeldFor("FlightRequests", "$1")}`, [componentId]);
  await tx.run("update booking.flight_request_withdrawals set done_at = $2, done_by = 'flight-cancelled' where component_booking_id = $1 and done_at is null", [componentId, now]);
};

/** The airline's answer was for a flight that is no longer on the booking, so staff ask again for the new one. */
export async function checkFlightRequests(tx: Db, now: Date, componentId: string, flights: readonly BookingSegment[]): Promise<void> {
  const isStranded = await tx.one("select 1 from booking.flight_requests where component_booking_id = $1 and withdrawn_at is null and status <> 'Declined' and not (flight = any($2::text[])) limit 1", [componentId, flights.map(({ identity }) => identity)]);
  if (isStranded) await tell(tx, now, componentId, "flight_request_flight_changed");
}

/** What the airline said, as staff heard it. Returns why it was refused, or null. */
export async function answerFlightRequest({ db, now }: Pick<Services, "db" | "now">, checkoutId: string, id: string, answer: string, subject: string): Promise<"flight_request_not_found" | "flight_answer_invalid" | null> {
  if (!(flightAnswers as readonly string[]).includes(answer)) return "flight_answer_invalid";
  const changed = await db.run(
    `update booking.flight_requests r set status = $3, answered_at = $4, answered_by = $5
       from booking.component_bookings c where c.id = r.component_booking_id and r.id = $1 and c.checkout_session_id = $2 and r.withdrawn_at is null`, [id, checkoutId, answer, now(), subject]);
  return changed > 0 ? null : "flight_request_not_found";
}
