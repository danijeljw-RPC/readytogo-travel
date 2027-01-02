import { z } from "zod";
import type { DataKeys, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { markUsed, wasUsed } from "../lib/idempotency.ts";
import { uuidv7 } from "../lib/ids.ts";
import { parseBinding } from "../search/offers.ts";
import { putAside } from "../retention/aside.ts";
import { hasFeature, markets, sellingNow } from "../search/selling.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { seal, unseal } from "../lib/protect.ts";
import { SupplierError } from "../suppliers/http.ts";
import { openCase } from "./cases.ts";
import { type Checkout, type Component, currentRevision } from "./checkout.ts";
import { isBooked } from "./customer-messages.ts";
import type { BookingServices } from "./payment.ts";
import { logSupplierFailure, supplierCheckout } from "./suppliers.ts";

// What guests ask a hotel for. The hotel need not agree, and nobody at Nuitée tells us by itself whether it did, so staff record its answer.
// A request made before payment goes out with the booking. A later one changes the remarks of its room and nothing else.

export const requestKinds = { QuietRoom: "Quiet room", OneBed: "One large bed", SeparateBeds: "Separate beds", HighFloor: "High floor", LowFloor: "Low floor", ConnectingRoom: "Connecting rooms", AccessibleRoom: "Accessible room", Cot: "Cot", ExtraBed: "Extra bed", ArrivalTime: "Arrival time", Parking: "Parking", Other: "Note" } as const;
export type RequestKind = keyof typeof requestKinds;
/** Nobody can have both in one room. */
const opposites: readonly (readonly [RequestKind, RequestKind])[] = [["OneBed", "SeparateBeds"], ["HighFloor", "LowFloor"]];
export const contradicts = (one: RequestKind, other: RequestKind): boolean => opposites.some((pair) => one !== other && pair.includes(one) && pair.includes(other));
const kinds = Object.keys(requestKinds) as [RequestKind, ...RequestKind[]];
export const answers = ["Accepted", "Declined", "AwaitingQuote"] as const;
export type RequestAnswer = (typeof answers)[number];

const mostRequests = 20;
const mostAttempts = 4;
/** The number of attempts of one that was given up on, and that staff have been told of. */
const withStaff = mostAttempts + 1;
const retryMs = 10 * 60_000;
/** Longer than all that is asked of the supplier for one booking can take. */
const longestRunMs = 10 * 60_000;

export const stayRequestBody = z.strictObject({
  roomNumber: z.int().min(1).max(99), kind: z.enum(kinds), arrivalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullish(), note: z.string().max(300).nullish(),
});
type Asked = { kind: RequestKind; arrivalTime: string | null; note: string | null };

interface Row {
  id: string; componentId: string; roomNumber: number; request: string; status: "Requested" | RequestAnswer; charge: number | null; chargeCurrency: string | null;
  createdAt: Date; sentAt: Date | null; answeredAt: Date | null;
}
const columns = `id, component_booking_id as "componentId", room_number as "roomNumber", protected_request as request, status, charge::float8 as charge, charge_currency as "chargeCurrency",
  created_at as "createdAt", sent_at as "sentAt", answered_at as "answeredAt"`;
const purpose = "stay-requests";
export type StayRequest = Omit<Row, "request"> & Asked;

/** What was asked for, oldest first. One whose key is gone cannot be read any more and is left out. */
export async function stayRequestsOf(db: Db, keys: DataKeys, componentIds: readonly string[]): Promise<StayRequest[]> {
  const rows = await db.query<Row>(`select ${columns} from booking.stay_requests where component_booking_id = any($1::uuid[]) and withdrawn_at is null order by room_number, created_at, id`, [componentIds]);
  return rows.flatMap(({ request, ...row }) => {
    try {
      return [{ ...row, ...unseal<Asked>(keys, purpose, row.componentId, request) }];
    } catch {
      console.error(JSON.stringify({ message: "a stay request cannot be read", requestId: row.id }));
      return [];
    }
  });
}

/** In English, which hotels and Nuitée's staff read. What the hotel has turned down is not asked for again. */
export function remarksOf(requests: readonly StayRequest[]): Map<number, string> {
  const rooms = new Map<number, string>();
  for (const { roomNumber, kind, arrivalTime, note, status } of requests) {
    if (status === "Declined") continue;
    const words = kind === "Other" ? note! : [requestKinds[kind], ...(arrivalTime ? [arrivalTime] : [])].join(" ") + (note ? ` (${note})` : "");
    rooms.set(roomNumber, [...(rooms.has(roomNumber) ? [rooms.get(roomNumber)!] : []), words].join("; "));
  }
  return rooms;
}

const stayIn = (checkout: Checkout, component: Component) => {
  const facts = currentRevision(checkout).components.find(({ offerId }) => offerId === component.offerId)?.facts;
  const hotel = checkout.trips.find(({ componentId }) => componentId === component.id)?.latest?.hotel;
  return facts?.product === "Hotel" ? { checkIn: hotel?.checkIn ?? facts.checkIn, checkOut: hotel?.checkOut ?? facts.checkOut } : null;
};
const roomsOf = (checkout: Checkout, { offerId }: Component) => Math.max(1, ...checkout.travellers.filter((traveller) => traveller.offerId === offerId).map(({ roomNumber }) => roomNumber ?? 1));
const isBeforePayment = ({ status }: Checkout) => status === "AwaitingAcceptance" || status === "ReadyForPayment";

async function mayAsk({ db, suppliers, now }: Pick<Services, "db" | "suppliers" | "now">, checkout: Checkout, component: Component): Promise<boolean> {
  const stay = stayIn(checkout, component);
  if (!stay || parseBinding(component.providerBinding)?.provider !== LITEAPI || !(isBeforePayment(checkout) || isBooked(component.status))) return false;
  if (now().toISOString().slice(0, 10) >= stay.checkIn) return false;
  return isSwitchedOn({ db, suppliers });
}
async function isSwitchedOn({ db, suppliers }: Pick<Services, "db" | "suppliers">): Promise<boolean> {
  const selling = await sellingNow(db, suppliers);
  return markets.some((market) => hasFeature(selling, "StayRequests", LITEAPI, market));
}

type RequestServices = Pick<Services, "db" | "suppliers" | "payments" | "now">;
export async function shownRequests(services: RequestServices, checkout: Checkout, component: Component) {
  const requests = await stayRequestsOf(services.db, services.payments.dataKeys, [component.id]);
  return {
    canAsk: requests.length < mostRequests && await mayAsk(services, checkout, component), roomCount: roomsOf(checkout, component),
    requests: requests.map(({ id, roomNumber, kind, arrivalTime, note, status, charge, chargeCurrency, createdAt }) => ({
      id, roomNumber, kind, arrivalTime, note, status, charge: charge === null ? null : { amount: charge, currency: chargeCurrency! }, canWithdraw: isBeforePayment(checkout), createdAt,
    })),
  };
}

const lock = (tx: Db, component: Component) => tx.one<{ status: Component["status"]; checkoutStatus: Checkout["status"] }>(
  `select c.status, s.status as "checkoutStatus" from booking.component_bookings c join booking.checkout_sessions s on s.id = c.checkout_session_id where c.id = $1 for update of s`, [component.id]);

/** Returns why it was refused, or null. */
export async function askHotel(services: RequestServices, checkout: Checkout, component: Component, body: z.output<typeof stayRequestBody>, key: string): Promise<string | null> {
  const note = body.note?.replace(/\s+/g, " ").trim() || null;
  const arrivalTime = body.arrivalTime ?? null;
  if (body.roomNumber > roomsOf(checkout, component) || (body.kind === "Other" && !note) || (body.kind === "ArrivalTime") !== (arrivalTime !== null)) return "stay_request_invalid";
  const isOpen = await mayAsk(services, checkout, component);
  const { db, payments: { dataKeys }, now } = services;
  const used = { customerId: checkout.customerId, operation: `AskHotel:${component.id}`, key };
  return db.transaction(async (tx) => {
    const locked = await lock(tx, component);
    // Its own row may be gone, and a late repeat must not undo what the customer did since.
    if (await wasUsed(tx, used) || await tx.one("select 1 from booking.stay_requests where component_booking_id = $1 and request_key = $2", [component.id, key])) return null;
    // What goes out with the booking is settled once the customer pays.
    if (!isOpen || !locked || locked.status !== component.status || locked.checkoutStatus !== checkout.status) return "stay_request_not_possible";
    const before = await stayRequestsOf(tx, dataKeys, [component.id]);
    const same = before.filter((request) => request.roomNumber === body.roomNumber && request.kind === body.kind && body.kind !== "Other");
    if (body.kind !== "ArrivalTime" && same.length > 0) return "stay_request_repeated";
    if (before.some((request) => request.roomNumber === body.roomNumber && request.status !== "Declined" && contradicts(request.kind, body.kind))) return "stay_request_conflict";
    if (before.length - same.length >= mostRequests) return "stay_request_not_possible";
    // Somebody arrives once, so a new time takes the place of the old one.
    await remove(tx, now(), component.id, same.map(({ id }) => id));
    await tx.run(
      `insert into booking.stay_requests (id, component_booking_id, request_key, room_number, protected_request, status, created_at, stay_ends_on) values ($1, $2, $3, $4, $5, 'Requested', $6, $7)`,
      [uuidv7(now()), component.id, key, body.roomNumber, seal(dataKeys[0], purpose, component.id, { kind: body.kind, arrivalTime, note } satisfies Asked), now(), stayIn(checkout, component)!.checkOut]);
    await markUsed(tx, now(), used);
    return null;
  });
}

/** Only before payment. After that the hotel may have read it. Safe to repeat. */
export const withdrawRequest = ({ db, now }: Pick<Services, "db" | "now">, component: Component, id: string): Promise<boolean> => db.transaction(async (tx) => {
  const locked = await lock(tx, component);
  if (!locked || !["AwaitingAcceptance", "ReadyForPayment"].includes(locked.checkoutStatus)) return false;
  await remove(tx, now(), component.id, [id]);
  return true;
});
const remove = (tx: Db, now: Date, componentId: string, ids: readonly string[] | null) => putAside(tx, now, "StayRequests", "booking.stay_requests", componentId, ids);
export const forgetStayRequests = (tx: Db, now: Date, componentId: string): Promise<number> => remove(tx, now, componentId, null);
/** Another booking took the place of the one that had them. Its hotel has answered nothing yet, also not what the other one turned down. */
export const sendRequestsAgain = (db: Db, componentId: string): Promise<number> => db.run(
  `update booking.stay_requests set sent_at = null, attempts = 0, tried_at = null, status = 'Requested', charge = null, charge_currency = null, answered_at = null, answered_by = null
    where component_booking_id = $1 and withdrawn_at is null`, [componentId]);

/** What the hotel said, as staff heard it. Returns why it was refused, or null. */
export async function answerRequest(
  { db, now }: Pick<Services, "db" | "now">, checkoutId: string, id: string, answer: string, charge: { amount: number; currency: string } | null, subject: string,
): Promise<"stay_request_not_found" | "stay_answer_invalid" | null> {
  if (!(answers as readonly string[]).includes(answer)) return "stay_answer_invalid";
  if (charge && (answer !== "Accepted" || !(charge.amount > 0) || !/^[A-Z]{3}$/.test(charge.currency))) return "stay_answer_invalid";
  const changed = await db.run(
    `update booking.stay_requests r set status = $3, charge = $4, charge_currency = $5, answered_at = $6, answered_by = $7, sent_at = coalesce(r.sent_at, $6)
       from booking.component_bookings c where c.id = r.component_booking_id and r.id = $1 and c.checkout_session_id = $2 and r.withdrawn_at is null`,
    [id, checkoutId, answer, charge?.amount ?? null, charge?.currency ?? null, now(), subject]);
  return changed > 0 ? null : "stay_request_not_found";
}

const plain = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

/** Brings what guests asked for to the supplier's record of the booking, and makes sure that it is there. */
export async function sendStayRequests(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now();
  const isDue = "sent_at is null and withdrawn_at is null and attempts < $2 and (tried_at is null or tried_at <= $1)";
  const limits = [new Date(now.getTime() - retryMs), mostAttempts];
  const due = await db.query<Booked>(
    `select r.component_booking_id as "componentId", c.provider_binding as binding, c.provider_booking_reference as reference from booking.stay_requests r join booking.component_bookings c on c.id = r.component_booking_id
      where ${isDue} and c.status = 'Confirmed' and c.provider_booking_reference is not null group by 1, 2, 3 order by min(r.tried_at) nulls first, min(r.created_at) limit 50`, limits);
  // A run that ended during the last try told nobody.
  const interrupted = [mostAttempts, new Date(now.getTime() - longestRunMs)];
  const isInterrupted = "sent_at is null and withdrawn_at is null and attempts = $1 and tried_at <= $2";
  for (const { componentId } of await db.query<{ componentId: string }>(`select distinct component_booking_id as "componentId" from booking.stay_requests where ${isInterrupted} limit 50`, interrupted)) {
    await db.transaction(async (tx) => {
      const given = await tx.run(`update booking.stay_requests set attempts = $3 where component_booking_id = $4 and ${isInterrupted}`, [...interrupted, withStaff, componentId]);
      if (given > 0) await tell(tx, now, componentId, "stay_requests_not_sent");
    });
  }
  for (const booked of due) {
    const { componentId } = booked;
    // All remarks of a room are written as one, so two runs could each take away what the other one wrote.
    const endsAt = new Date(services.now().getTime() + longestRunMs);
    const isOurs = await db.run(
      `insert into booking.stay_request_runs as r (component_booking_id, ends_at) values ($1, $2) on conflict (component_booking_id) do update set ends_at = excluded.ends_at where r.ends_at <= $3`, [componentId, endsAt, services.now()]) > 0;
    if (!isOurs) continue;
    try {
      // Another run may have brought them there while this one was busy.
      if (await db.run(`update booking.stay_requests set attempts = attempts + 1, tried_at = $3 where component_booking_id = $4 and ${isDue}`, [...limits, services.now(), componentId]) === 0) continue;
      await sendFor(services, booked);
    } catch (error) {
      if (error instanceof SupplierError) logSupplierFailure(error);
      else console.error(JSON.stringify({ message: "stay requests could not be sent", componentId, error: String(error) }));
      // A refusal will not turn into anything else. Silence may, so it is asked again what the booking says before anything is sent twice.
      const isRefused = error instanceof SupplierError && error.kind !== "Unavailable";
      await db.transaction(async (tx) => {
        if (!await isStillBooked(tx, booked)) return;
        const given = await tx.run(
          "update booking.stay_requests set attempts = $2 where component_booking_id = $1 and sent_at is null and withdrawn_at is null and (attempts = $3 or ($4 and attempts < $3))",
          [componentId, withStaff, mostAttempts, isRefused]);
        if (given > 0) await tell(tx, now, componentId, "stay_requests_not_sent");
      });
    } finally {
      await db.run("delete from booking.stay_request_runs where component_booking_id = $1 and ends_at = $2", [componentId, endsAt]);
    }
  }
}
const tell = (db: Db, now: Date, componentId: string, reason: "stay_requests_not_sent" | "stay_guest_changed") =>
  openCase(db, now, { scope: "stay-requests", key: [componentId], componentId, category: "StayRequests", reason });

interface Booked { componentId: string; binding: string; reference: string }
/** False once another booking has taken its place. What the supplier said of this one then says nothing of that one. */
const isStillBooked = async (tx: Db, { componentId, reference }: Booked): Promise<boolean> =>
  await tx.one("select 1 from booking.component_bookings where id = $1 and provider_booking_reference = $2 for share", [componentId, reference]) !== undefined;

async function sendFor(services: BookingServices, booked: Booked): Promise<void> {
  const { db, suppliers, payments } = services;
  const { componentId, binding, reference } = booked;
  const supplier = supplierCheckout(suppliers, parseBinding(binding)?.provider ?? "");
  const requests = await stayRequestsOf(db, payments.dataKeys, [componentId]);
  const wanted = remarksOf(requests);
  const before = await supplier.stayRemarks!(reference);
  const missing = (rooms: ReadonlyMap<number, string | null>) => [...wanted].filter(([room, remarks]) => !plain(rooms.get(room) ?? null).includes(plain(remarks)));
  let after = before;
  const unsent = missing(before.rooms);
  if (unsent.length > 0) {
    if (!await isSwitchedOn(services)) throw new SupplierError(LITEAPI, "stay requests", "Rejected", null, "switched_off");
    await supplier.changeRemarks!(reference, new Map(unsent));
    after = await supplier.stayRemarks!(reference);
  }
  // Only the remarks were sent, so a name that is another one now was not changed by us on purpose.
  if (after.names !== before.names) await tell(db, services.now(), componentId, "stay_guest_changed");
  if (missing(after.rooms).length > 0) throw new SupplierError(LITEAPI, "stay requests", "Unavailable", 200, "remarks_not_kept");
  await db.transaction(async (tx) => {
    if (await isStillBooked(tx, booked)) await tx.run("update booking.stay_requests set sent_at = $2 where id = any($1::uuid[]) and sent_at is null", [requests.map(({ id }) => id), services.now()]);
  });
}
