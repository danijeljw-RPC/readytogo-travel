import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { parseBinding } from "../search/offers.ts";
import { hasFeature, markets, sellingNow } from "../search/selling.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import type { Checkout, CheckoutStatus, Component, ComponentStatus } from "./checkout.ts";
import { currentRevision } from "./checkout.ts";
import { isBooked, isStopped } from "./customer-messages.ts";

// Other dates or guests for a stay that is booked. Nuitée can replace a booking in one call, but then it takes no payment for the new one, gives the whole
// old payment back and bills us instead. So the customer books and pays for the new stay like any other, and cancels the old one once the new one stands.
// Nothing here ever cancels: whatever happens to the new booking, the old one stays as it is.

export const stayDatesOf = (checkout: Checkout, component: Component) => {
  const facts = currentRevision(checkout).components.find(({ offerId }) => offerId === component.offerId)?.facts;
  const hotel = checkout.trips.find(({ componentId }) => componentId === component.id)?.latest?.hotel;
  return facts?.product === "Hotel" ? { property: facts.property, checkIn: hotel?.checkIn ?? facts.checkIn, checkOut: hotel?.checkOut ?? facts.checkOut } : null;
};

/** Where changes are switched on. Null when nowhere. */
export async function marketForChanges({ db, suppliers }: Pick<Services, "db" | "suppliers">): Promise<string | null> {
  const selling = await sellingNow(db, suppliers);
  return markets.find((market) => hasFeature(selling, "StayChanges", LITEAPI, market) && hasFeature(selling, "Hotels", LITEAPI, market)) ?? null;
}

interface Linked { checkoutId: string; componentId: string; checkoutStatus: CheckoutStatus; status: ComponentStatus }
const linked = `s.id as "checkoutId", c.id as "componentId", s.status as "checkoutStatus", c.status from booking.stay_replacements r`;
/** Newest first. */
const newStaysFor = (db: Db, componentId: string) => db.query<Linked>(
  `select ${linked} join booking.checkout_sessions s on s.id = r.checkout_session_id join booking.component_bookings c on c.checkout_session_id = s.id
    where r.component_booking_id = $1 order by r.created_at desc, s.id desc`, [componentId]);
const oldStayOf = (db: Db, checkoutId: string) => db.one<Linked>(
  `select ${linked} join booking.component_bookings c on c.id = r.component_booking_id join booking.checkout_sessions s on s.id = c.checkout_session_id where r.checkout_session_id = $1`, [checkoutId]);

/** Paid, or perhaps paid, and not settled yet. A second new stay could then be one too many. */
const isOpen = ({ checkoutStatus, status }: Linked) => ["PaymentPending", "BookingPending"].includes(checkoutStatus) || (checkoutStatus === "RequiresSupport" && !isStopped(status) && !isBooked(status));

/** Why this stay cannot be replaced, or null. */
export async function whyNot(services: Pick<Services, "db" | "suppliers" | "now">, checkout: Checkout, component: Component): Promise<"stay_change_not_possible" | "stay_change_in_progress" | "stay_already_changed" | null> {
  const stay = stayDatesOf(checkout, component);
  if (!stay || parseBinding(component.providerBinding)?.provider !== LITEAPI || !isBooked(component.status) || !component.providerBookingReference) return "stay_change_not_possible";
  if (services.now().toISOString().slice(0, 10) >= stay.checkIn || !await marketForChanges(services)) return "stay_change_not_possible";
  return inTheWay(await newStaysFor(services.db, component.id));
}
type InTheWay = "stay_already_changed" | "stay_change_in_progress";
const inTheWay = (others: readonly Linked[]): InTheWay | null =>
  (others.some(({ status }) => isBooked(status)) ? "stay_already_changed" : others.some(isOpen) ? "stay_change_in_progress" : null);

/**
 * Why a stay that takes the place of another cannot be paid for now, or null. Several may have been started, but only one is paid for. In the
 * transaction that opens payment, this keeps every other one waiting until that is saved.
 */
export async function whyNotPaid(db: Db, checkoutId: string): Promise<InTheWay | null> {
  const old = await db.one<{ id: string }>(
    "select c.id from booking.stay_replacements r join booking.component_bookings c on c.id = r.component_booking_id where r.checkout_session_id = $1 for update of c", [checkoutId]);
  return old ? inTheWay((await newStaysFor(db, old.id)).filter((other) => other.checkoutId !== checkoutId)) : null;
}
/** Another new stay was paid for first. */
export class StayTaken extends Error {
  readonly code: InTheWay;
  constructor(code: InTheWay) {
    super(code);
    this.code = code;
  }
}

const shown = (stay: Linked | undefined) => (stay ? { checkoutId: stay.checkoutId, isBooked: isBooked(stay.status) } : null);
export async function shownChange(services: Pick<Services, "db" | "suppliers" | "now">, checkout: Checkout, component: Component) {
  const others = await newStaysFor(services.db, component.id);
  return {
    canChange: await whyNot(services, checkout, component) === null,
    // One that was never paid for is of no interest.
    replacedBy: shown(others.find((other) => isBooked(other.status) || isOpen(other))), replaces: shown(await oldStayOf(services.db, checkout.id)),
  };
}

export const keepReplacement = (db: Db, now: Date, checkoutId: string, componentId: string): Promise<number> =>
  db.run("insert into booking.stay_replacements (checkout_session_id, component_booking_id, created_at) values ($1, $2, $3)", [checkoutId, componentId, now]);

/** Whether a stay that this one should take the place of is still booked. */
export const hasOldStay = async (db: Db, checkoutId: string): Promise<boolean> => {
  const old = await oldStayOf(db, checkoutId);
  return old !== undefined && isBooked(old.status);
};
