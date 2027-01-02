import { z } from "zod";
import type { DataKeys, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { seal, unseal } from "../lib/protect.ts";
import { parseBinding } from "../search/offers.ts";
import { hasFeature, markets, sellingNow } from "../search/selling.ts";
import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { caseKey, openCase } from "./cases.ts";
import { type Checkout, type Component, currentRevision } from "./checkout.ts";
import { isBooked } from "./customer-messages.ts";
import type { PersonName } from "./names.ts";
import type { BookingServices } from "./payment.ts";
import { type BookedStayAt, holdStay, isStillBooked, longestRunMs } from "./stay-amendments.ts";
import { logSupplierFailure, type StayNames, supplierCheckout } from "./suppliers.ts";

// The names on the booking of a stay: the person who booked, and one guest for each room. Nuitée changes its own record at once and its staff tell the hotel.
// It never says what the hotel answered, so our staff find out and record it. What the customer booked with is never overwritten here.

const mostChanges = 10;
/** Also those that the customer changed again before they went out. */
const mostRequests = 50;
const mostAttempts = 4;
/** The number of attempts of one that was given up on, and that staff have been told of. */
const withStaff = mostAttempts + 1;
const retryMs = 10 * 60_000;
const purpose = "guest-names";
const category = "GuestNames";

const name = z.string().max(100).transform((text) => text.replace(/\s+/g, " ").trim()).refine((text) => /\p{L}/u.test(text) && !/[\p{C}<>\d]/u.test(text));
/** Without a room it is the name of the person who booked. */
export const guestNameBody = z.strictObject({ roomNumber: z.int().min(1).max(99).nullable(), givenName: name, familyName: name });

interface Row { id: string; componentId: string; roomNumber: number | null; names: string; status: "Requested" | "Accepted" | "Declined"; createdAt: Date; sentAt: Date | null }
export type GuestNameChange = Omit<Row, "names"> & { from: PersonName; to: PersonName };

/** Oldest first. One whose key is gone cannot be read any more and is left out. */
export async function nameChangesOf(db: Db, keys: DataKeys, componentIds: readonly string[]): Promise<GuestNameChange[]> {
  const rows = await db.query<Row>(
    `select id, component_booking_id as "componentId", room_number as "roomNumber", protected_names as names, status, created_at as "createdAt", sent_at as "sentAt"
       from booking.guest_name_changes where component_booking_id = any($1::uuid[]) and superseded_at is null order by created_at, id`, [componentIds]);
  return rows.flatMap(({ names, ...row }) => {
    try {
      return [{ ...row, ...unseal<{ from: PersonName; to: PersonName }>(keys, purpose, row.componentId, names) }];
    } catch {
      console.error(JSON.stringify({ message: "a change of a name cannot be read", changeId: row.id }));
      return [];
    }
  });
}

const isSwitchedOn = async ({ db, suppliers }: Pick<Services, "db" | "suppliers">): Promise<boolean> => {
  const selling = await sellingNow(db, suppliers);
  return markets.some((market) => hasFeature(selling, "GuestNames", LITEAPI, market));
};
const stayIn = (checkout: Checkout, component: Component) => {
  const facts = currentRevision(checkout).components.find(({ offerId }) => offerId === component.offerId)?.facts;
  const hotel = checkout.trips.find(({ componentId }) => componentId === component.id)?.latest?.hotel;
  return facts?.product === "Hotel" ? { checkIn: hotel?.checkIn ?? facts.checkIn, checkOut: hotel?.checkOut ?? facts.checkOut } : null;
};
const isSame = (one: PersonName, other: PersonName) => one.givenName === other.givenName && one.familyName === other.familyName;
const nameAt = ({ holder, rooms }: StayNames, room: number | null): PersonName | null => (room === null ? holder : rooms.get(room) ?? null);

type NameServices = Pick<Services, "db" | "suppliers" | "payments" | "now">;

/** The names that the supplier has now. Null when they cannot be changed, or nobody can say what they are. */
async function changeable(services: NameServices, checkout: Checkout, component: Component): Promise<StayNames | null> {
  const stay = stayIn(checkout, component);
  const provider = parseBinding(component.providerBinding)?.provider;
  if (!stay || provider !== LITEAPI || !isBooked(component.status) || !component.providerBookingReference) return null;
  if (services.now().toISOString().slice(0, 10) >= stay.checkIn || !await isSwitchedOn(services)) return null;
  try {
    return await supplierCheckout(services.suppliers, provider).stayNames!(component.providerBookingReference);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return null;
  }
}

const statusOf = ({ status, sentAt }: GuestNameChange) => (status === "Requested" && sentAt ? "Sent" : status);
export async function shownNames(services: NameServices, checkout: Checkout, component: Component) {
  const { db, payments: { dataKeys } } = services;
  const changes = await nameChangesOf(db, dataKeys, [component.id]);
  const names = changes.length < mostChanges ? await changeable(services, checkout, component) : null;
  const shown = names ? [{ roomNumber: null, name: names.holder }, ...[...names.rooms].map(([roomNumber, name]) => ({ roomNumber, name }))] : [];
  return {
    names: shown.flatMap(({ roomNumber, name }) => (name ? [{ roomNumber, ...name }] : [])),
    changes: changes.map((change) => ({ id: change.id, roomNumber: change.roomNumber, from: change.from, to: change.to, status: statusOf(change), createdAt: change.createdAt })),
  };
}

/** Returns why it was refused, or null. */
export async function changeName(services: NameServices, checkout: Checkout, component: Component, body: z.output<typeof guestNameBody>, key: string): Promise<string | null> {
  const { db, now, payments: { dataKeys } } = services;
  const { roomNumber, ...to } = body;
  if (await db.one("select 1 from booking.guest_name_changes where component_booking_id = $1 and request_key = $2", [component.id, key])) return null;
  const names = await changeable(services, checkout, component);
  if (!names) return "guest_name_not_changeable";
  const from = nameAt(names, roomNumber);
  if (!from) return "guest_name_invalid";
  return db.transaction(async (tx) => {
    const locked = await tx.one<{ status: Component["status"] }>("select status from booking.component_bookings where id = $1 for update", [component.id]);
    const before = await nameChangesOf(tx, dataKeys, [component.id]);
    const { requests } = (await tx.one<{ requests: number }>("select count(*)::int as requests from booking.guest_name_changes where component_booking_id = $1", [component.id]))!;
    if (locked?.status !== component.status || before.length >= mostChanges || requests >= mostRequests) return "guest_name_not_changeable";
    // One that has not gone out yet would change the name back.
    const waiting = before.filter((change) => change.roomNumber === roomNumber && !change.sentAt);
    if (isSame(from, to) && waiting.length === 0) return "guest_name_unchanged";
    await tx.run("update booking.guest_name_changes set superseded_at = $2 where id = any($1::uuid[]) and sent_at is null", [waiting.map(({ id }) => id), now()]);
    await tx.run(
      `insert into booking.guest_name_changes (id, component_booking_id, request_key, room_number, protected_names, status, created_at, stay_ends_on)
       values ($1, $2, $3, $4, $5, 'Requested', $6, $7) on conflict (component_booking_id, request_key) do nothing`,
      [uuidv7(now()), component.id, key, roomNumber, seal(dataKeys[0], purpose, component.id, { from, to }), now(), stayIn(checkout, component)!.checkOut]);
    return null;
  });
}

/** Another booking took the place of the one that had them, and may have been made with the old names. Its hotel has confirmed none of them. */
export const sendNamesAgain = (db: Db, componentId: string): Promise<number> =>
  db.run(
    `update booking.guest_name_changes set sent_at = null, attempts = 0, tried_at = null, status = 'Requested', answered_at = null, answered_by = null
      where component_booking_id = $1 and status <> 'Declined' and superseded_at is null`, [componentId]);

const notSent = (componentId: string) => ({ scope: "guest-names", key: [componentId, "not-sent"], componentId, category, reason: "guest_name_not_sent" });
const toConfirm = (componentId: string) => ({ scope: "guest-names", key: [componentId, "to-confirm"], componentId, category, reason: "guest_name_to_confirm" });

/** What the hotel said, as staff heard it. Returns false when there is no such change, or nothing was sent yet. */
export const answerName = ({ db, now }: Pick<Services, "db" | "now">, checkoutId: string, id: string, isAccepted: boolean, subject: string): Promise<boolean> => db.transaction(async (tx) => {
  const changed = await tx.one<{ componentId: string }>(
    `update booking.guest_name_changes n set status = $3, answered_at = $4, answered_by = $5 from booking.component_bookings c
      where c.id = n.component_booking_id and n.id = $1 and c.checkout_session_id = $2 and n.sent_at is not null returning n.component_booking_id as "componentId"`,
    [id, checkoutId, isAccepted ? "Accepted" : "Declined", now(), subject]);
  if (!changed) return false;
  if (!await tx.one("select 1 from booking.guest_name_changes where component_booking_id = $1 and status = 'Requested' and superseded_at is null", [changed.componentId])) {
    await tx.run("update booking.operational_cases set resolved_at = $2 where dedupe_key = $1 and resolved_at is null", [caseKey(toConfirm(changed.componentId)), now()]);
  }
  return true;
});

/** Brings corrected names to the supplier's record of the booking, and makes sure that they are there. */
export async function sendGuestNames(services: BookingServices): Promise<void> {
  const { db } = services;
  const now = services.now();
  const isDue = "sent_at is null and superseded_at is null and attempts < $2 and (tried_at is null or tried_at <= $1)";
  const limits = [new Date(now.getTime() - retryMs), mostAttempts];
  const due = await db.query<BookedStayAt>(
    `select n.component_booking_id as "componentId", c.provider_binding as binding, c.provider_booking_reference as reference
       from booking.guest_name_changes n join booking.component_bookings c on c.id = n.component_booking_id
      where ${isDue} and c.status = 'Confirmed' and c.provider_booking_reference is not null group by 1, 2, 3 order by min(n.tried_at) nulls first, min(n.created_at) limit 50`, limits);
  // A run that ended during the last try told nobody.
  const interrupted = [mostAttempts, new Date(now.getTime() - longestRunMs)];
  const isInterrupted = "sent_at is null and superseded_at is null and attempts = $1 and tried_at <= $2";
  for (const { componentId } of await db.query<{ componentId: string }>(`select distinct component_booking_id as "componentId" from booking.guest_name_changes where ${isInterrupted} limit 50`, interrupted)) {
    await db.transaction(async (tx) => {
      const given = await tx.run(`update booking.guest_name_changes set attempts = $3 where component_booking_id = $4 and ${isInterrupted}`, [...interrupted, withStaff, componentId]);
      if (given > 0) await openCase(tx, now, notSent(componentId));
    });
  }
  for (const booked of due) {
    const { componentId } = booked;
    await holdStay(services, componentId, async () => {
      // Those that were given up on are with staff, and are neither sent again nor in the way of others.
      const ids = (await db.query<{ id: string }>(
        `update booking.guest_name_changes set attempts = attempts + 1, tried_at = $3 where component_booking_id = $4 and ${isDue} returning id`, [...limits, services.now(), componentId])).map(({ id }) => id);
      if (ids.length === 0) return;
      try {
        await sendFor(services, booked, ids);
      } catch (error) {
        if (error instanceof SupplierError) logSupplierFailure(error);
        else console.error(JSON.stringify({ message: "names could not be sent", componentId, error: String(error) }));
        // After silence the booking is read again first, so that nothing is sent twice. A refusal stays one.
        const isRefused = error instanceof SupplierError && error.kind !== "Unavailable";
        await db.transaction(async (tx) => {
          if (!await isStillBooked(tx, booked)) return;
          const given = await tx.run(
            "update booking.guest_name_changes set attempts = $2 where id = any($1::uuid[]) and sent_at is null and superseded_at is null and (attempts = $3 or ($4 and attempts < $3))",
            [ids, withStaff, mostAttempts, isRefused]);
          if (given > 0) await openCase(tx, now, notSent(componentId));
        });
      }
    });
  }
}

async function sendFor(services: BookingServices, booked: BookedStayAt, ids: readonly string[]): Promise<void> {
  const { db, suppliers, payments } = services;
  const { componentId, binding, reference } = booked;
  const supplier = supplierCheckout(suppliers, parseBinding(binding)?.provider ?? "");
  const waiting = (await nameChangesOf(db, payments.dataKeys, [componentId])).filter(({ id }) => ids.includes(id));
  // Only the last word on each name counts.
  const wanted = new Map(waiting.map(({ roomNumber, to }) => [roomNumber, to]));
  const missing = (names: StayNames) => new Map([...wanted].filter(([room, to]) => !isSame(nameAt(names, room) ?? { givenName: "", familyName: "" }, to)));
  const unsent = missing(await supplier.stayNames!(reference));
  if (unsent.size > 0) {
    if (!await isSwitchedOn(services)) throw new SupplierError(LITEAPI, "guest names", "Rejected", null, "switched_off");
    await supplier.changeNames!(reference, { holder: unsent.get(null) ?? null, rooms: new Map([...unsent].flatMap(([room, to]) => (room === null ? [] : [[room, to] as const]))) });
    if (missing(await supplier.stayNames!(reference)).size > 0) throw new SupplierError(LITEAPI, "guest names", "Unavailable", 200, "names_not_kept");
  }
  await db.transaction(async (tx) => {
    if (!await isStillBooked(tx, booked)) return;
    await tx.run("update booking.guest_name_changes set sent_at = $2 where id = any($1::uuid[]) and sent_at is null and superseded_at is null", [waiting.map(({ id }) => id), services.now()]);
    await openCase(tx, services.now(), toConfirm(componentId));
  });
}
