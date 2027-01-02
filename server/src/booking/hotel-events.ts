import type { DataKeys } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { seal, unseal } from "../lib/protect.ts";
import { paragraphs } from "../search/hotel-content.ts";
import { at, flag, instant, items, type Json, number, text } from "../suppliers/json.ts";
import { openCase } from "./cases.ts";
import { type Checkout, currentRevision } from "./checkout.ts";
import { enqueueBookingChange } from "./customer-messages.ts";
import type { RetrievedState } from "./suppliers.ts";
import { type Trip, tripOf } from "./versions.ts";

// What becomes of a stay between its booking and the arrival: what the hotel writes to its guest, another hotel, and money that the supplier gives back.

/** What a hotel tells its guest before arrival. It may hold door codes, so it is never logged, emailed or shown to staff. */
export interface ArrivalNotes {
  /** In the hotel's own words, one paragraph to an entry. */
  instructions: string[];
  needsId: boolean;
  /** The hotel wants to hear from the guest before they come. */
  contactFirst: boolean;
  /** The hotel wants to know when they come. */
  tellArrivalTime: boolean;
  phones: string[];
  email: string | null;
}
/** The supplier moved the guest to another hotel while it booked. */
export interface BookOut { fromHotelId: string | null; hotelId: string | null; hotelName: string | null; distanceMetres: number | null }
export interface HotelEvents {
  arrival: { notes: ArrivalNotes; sentAt: Date | null } | null;
  /** The booking that this one was made in place of. */
  replaces: string | null;
  bookOut: BookOut | null;
  /** What the supplier says it gave back so far. Null when it says nothing, or nothing was. */
  refunded: number | null;
  currency: string | null;
  refundType: string | null;
  refundedAt: Date | null;
  /** What it says of the payment, once that speaks of a refund. */
  paymentStatus: string | null;
  compensationReason: string | null;
}

const short = (value: string | null, length: number): string | null => value?.slice(0, length) ?? null;

/** What a booking, as Nuitée sends it, says about all this. */
export function readHotelEvents(booking: Json): HotelEvents {
  const [written, moved, refunded] = [at(booking, "checkinInstructions"), at(booking, "bookout"), number(booking, "amountRefunded")];
  const paymentStatus = text(booking, "paymentStatus");
  const phones = [text(written, "propertyContact", "phone"), ...items(written, "propertyContact", "additionalPhones").map((phone) => (typeof phone === "string" ? phone.trim() : null))];
  const notes: ArrivalNotes = {
    instructions: paragraphs(text(written, "instructions")), needsId: flag(written, "idRequired") === true, contactFirst: flag(written, "hasCommunication") === true,
    tellArrivalTime: flag(written, "arrivalTimeRequested") === true, phones: [...new Set(phones.flatMap((phone) => phone || []))], email: text(written, "propertyContact", "email"),
  };
  const saysAnything = notes.instructions.length > 0 || notes.needsId || notes.contactFirst || notes.tellArrivalTime;
  return {
    arrival: saysAnything ? { notes, sentAt: instant(written, "updatedAt") } : null, replaces: text(booking, "rebookFrom"),
    bookOut: moved === undefined ? null : {
      fromHotelId: short(text(moved, "fromHotelId"), 100), hotelId: short(text(moved, "hotelId"), 100), hotelName: short(text(moved, "hotelName"), 300),
      distanceMetres: number(moved, "distanceM") === null ? null : Math.round(number(moved, "distanceM")!),
    },
    refunded: refunded !== null && refunded > 0 ? refunded : null, currency: /^[A-Z]{3}$/.exec(text(booking, "currency") ?? "")?.[0] ?? null,
    refundType: short(text(booking, "refundType"), 50), refundedAt: instant(booking, "refundedAt"), paymentStatus: /refund/i.test(paymentStatus ?? "") ? short(paymentStatus, 50) : null,
    compensationReason: short(text(booking, "compensationReason"), 200),
  };
}

const purpose = "arrival-notes";
/** Null when the key that they were sealed with is gone. The next check brings them again. */
const open = (keys: DataKeys, componentId: string, sealed: string): ArrivalNotes | null => {
  try {
    return unseal<ArrivalNotes>(keys, purpose, componentId, sealed);
  } catch {
    return null;
  }
};

/** Keeps the newest notes. Returns whether they say something new. */
export async function keepArrivalNotes(db: Db, now: Date, keys: DataKeys, componentId: string, { notes, sentAt }: NonNullable<HotelEvents["arrival"]>, stayEndsOn: string): Promise<boolean> {
  const kept = await db.one<{ notes: string; sentAt: Date | null }>(`select protected_notes as notes, sent_at as "sentAt" from booking.arrival_notes where component_booking_id = $1`, [componentId]);
  if (kept?.sentAt && sentAt && sentAt < kept.sentAt) return false;
  const isNew = !kept || JSON.stringify(open(keys, componentId, kept.notes)) !== JSON.stringify(notes);
  await db.run(
    `insert into booking.arrival_notes as n (component_booking_id, protected_notes, sent_at, changed_at, stay_ends_on) values ($1, $2, $3, $4, $5)
     on conflict (component_booking_id) do update set protected_notes = excluded.protected_notes, sent_at = excluded.sent_at, stay_ends_on = excluded.stay_ends_on,
       changed_at = case when $6 then excluded.changed_at else n.changed_at end`,
    [componentId, seal(keys[0], purpose, componentId, notes), sentAt, now, stayEndsOn, isNew]);
  return isNew;
}
export const forgetArrivalNotes = (db: Db, componentId: string): Promise<number> => db.run("delete from booking.arrival_notes where component_booking_id = $1", [componentId]);
export async function readArrivalNotes(db: Db, keys: DataKeys, componentId: string): Promise<(ArrivalNotes & { changedAt: Date }) | null> {
  const kept = await db.one<{ notes: string; changedAt: Date }>(`select protected_notes as notes, changed_at as "changedAt" from booking.arrival_notes where component_booking_id = $1`, [componentId]);
  const notes = kept && open(keys, componentId, kept.notes);
  return notes ? { ...notes, changedAt: kept.changedAt } : null;
}

/** Anywhere but back to how the customer paid. Nuitée need not say. */
export const isPaidElsewhere = (destination: string | null): boolean => destination !== null && destination !== "original_payment" && destination !== "unknown";

/** Something about a stay that staff have to look into. The event and the check that follows it open one case between them. */
export const askStaff = (db: Db, now: Date, componentId: string, reason: "hotel_relocation_reported" | "hotel_rebooking_reported" | "hotel_compensation_reported" | "supplier_refund_reported" | "flight_compensation_reported" | "experience_price_changed" | "flight_cancellation_reported" | "refund_paid_elsewhere"): Promise<string | undefined> =>
  openCase(db, now, { scope: "hotel-event", key: [componentId], componentId, category: "HotelEvent", reason });

/** Whether the supplier says that it gave anything back. */
export const isRefundReported = ({ refunded, refundedAt, paymentStatus }: HotelEvents): boolean => refunded !== null || refundedAt !== null || paymentStatus !== null;

/** Records what the supplier says it gave back. Staff decide what that means. Nothing is paid or promised here. */
export async function keepRefundReport(db: Db, now: Date, componentId: string, events: HotelEvents, isStanding: boolean): Promise<void> {
  const { refunded, currency, refundType, refundedAt, paymentStatus, compensationReason } = events;
  if (!isRefundReported(events) && compensationReason === null) return;
  const isNew = await db.run(
    `insert into booking.supplier_refund_reports as r (component_booking_id, refunded, currency, refund_type, compensation_reason, changed_at, refunded_at, payment_status) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (component_booking_id) do update set refunded = excluded.refunded, currency = excluded.currency, refund_type = excluded.refund_type,
       compensation_reason = excluded.compensation_reason, changed_at = excluded.changed_at, refunded_at = excluded.refunded_at, payment_status = excluded.payment_status
     where (r.refunded, r.currency, r.refund_type, r.compensation_reason, r.refunded_at, r.payment_status)
       is distinct from (excluded.refunded, excluded.currency, excluded.refund_type, excluded.compensation_reason, excluded.refunded_at, excluded.payment_status)`,
    [componentId, refunded, currency, refundType, compensationReason, now, refundedAt, paymentStatus]);
  if (!isNew) return;
  if (compensationReason !== null) await askStaff(db, now, componentId, "hotel_compensation_reported");
  // After a cancellation, a refund is what everybody expects, and has a place of its own.
  else if (isStanding) await askStaff(db, now, componentId, "supplier_refund_reported");
}

/** Called with the first answer to a booking, which is the only one that says so. The customer accepted another hotel, so they and staff hear of it at once. */
export async function keepBookOut(db: Db, now: Date, checkout: Checkout, componentId: string, reference: string, moved: BookOut, state: RetrievedState | null): Promise<void> {
  const isNew = await db.run(
    `insert into booking.stay_moves (id, component_booking_id, kind, to_reference, from_hotel_id, to_hotel_id, to_hotel_name, distance_metres, found_at)
     values ($1, $2, 'BookOut', $3, $4, $5, $6, $7, $8) on conflict (component_booking_id, kind, to_reference) do nothing`,
    [uuidv7(now), componentId, reference, moved.fromHotelId, moved.hotelId, moved.hotelName, moved.distanceMetres, now]);
  if (!isNew) return;
  await openCase(db, now, { scope: "booking-change", key: [componentId, reference], componentId, category: "TravelBlockingChange", reason: "hotel_moved_when_booked" });
  await tellOfMove(db, now, checkout, componentId, null, state && tripOf(state));
}

const acceptedHotel = (checkout: Checkout, componentId: string): string | null => {
  const offerId = checkout.components.find(({ id }) => id === componentId)?.offerId;
  const facts = currentRevision(checkout).components.find((component) => component.offerId === offerId)?.facts;
  return facts?.product === "Hotel" ? facts.property : null;
};
/** Nothing but the accepted offer says which hotel it was before. */
const tellOfMove = (db: Db, now: Date, checkout: Checkout, componentId: string, versionId: string | null, after: Trip | null) => {
  const property = acceptedHotel(checkout, componentId);
  const before = after?.hotel && property !== null ? { ...after, hotel: { ...after.hotel, propertyName: property } } : null;
  return enqueueBookingChange(db, now, checkout, componentId, versionId, "TravelBlocking", { componentId, product: "Hotel", flags: ["relocation"], diff: [], before, after });
};

/** A search and a booking may write one name in two ways. */
const letters = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Called with the first description of a booking. If it is one that the supplier made in place of ours, at another hotel, no later one will say so. Returns whether the customer is told. */
export async function tellOfReplacement(db: Db, now: Date, checkout: Checkout, componentId: string, versionId: string, trip: Trip): Promise<boolean> {
  const property = acceptedHotel(checkout, componentId);
  if (!trip.hotel || property === null || letters(trip.hotel.propertyName) === letters(property)) return false;
  if (!(await db.one("select 1 from booking.stay_moves where component_booking_id = $1 and kind = 'Replaced'", [componentId]))) return false;
  await tellOfMove(db, now, checkout, componentId, versionId, trip);
  return true;
}

/** What staff see of it on a booking. That the hotel has written, but never what. */
export interface StayRecord {
  arrivalNotesAt: Date | null; moves: { kind: string; fromReference: string | null; toReference: string; hotelName: string | null; distanceMetres: number | null; foundAt: Date }[];
  refunded: number | null; currency: string | null; refundType: string | null; refundedAt: Date | null; paymentStatus: string | null; compensationReason: string | null;
}
export async function stayRecords(db: Db, componentIds: string[]): Promise<Map<string, StayRecord>> {
  const rows = await db.query<StayRecord & { id: string }>(
    `select c.id, n.changed_at as "arrivalNotesAt", r.refunded, r.currency, r.refund_type as "refundType", r.refunded_at as "refundedAt", r.payment_status as "paymentStatus", r.compensation_reason as "compensationReason",
            coalesce((select json_agg(json_build_object('kind', m.kind, 'fromReference', m.from_reference, 'toReference', m.to_reference, 'hotelName', m.to_hotel_name,
              'distanceMetres', m.distance_metres, 'foundAt', m.found_at) order by m.found_at, m.id) from booking.stay_moves m where m.component_booking_id = c.id), '[]') as moves
       from booking.component_bookings c left join booking.arrival_notes n on n.component_booking_id = c.id left join booking.supplier_refund_reports r on r.component_booking_id = c.id
      where c.id = any($1::uuid[]) and c.product = 'Hotel'`, [componentIds]);
  return new Map(rows.map(({ id, moves, ...row }) => [id, { ...row, moves: moves.map((move) => ({ ...move, foundAt: new Date(move.foundAt) })) }]));
}
