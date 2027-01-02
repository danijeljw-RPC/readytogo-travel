import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { uuidv7 } from "../lib/ids.ts";
import { isCustomersOwn, lockCancellation, readCancellation } from "./cancellations.ts";
import { openCase } from "./cases.ts";
import { isBooked } from "./customer-messages.ts";
import { forgetArrivalNotes } from "./hotel-events.ts";
import { bookingReference } from "./service.ts";
import { StaleCheckout } from "./stale.ts";
import { loadCheckouts, saveCheckout } from "./store.ts";
import { sendNamesAgain } from "./guest-names.ts";
import { sendRequestsAgain } from "./stay-requests.ts";
import { supplierCheckout } from "./suppliers.ts";

/** A booking that the supplier made in place of one of ours. */
export interface Replacement { componentId: string; from: string; to: string }

const known = (db: Db, provider: string, reference: string) => db.one<{ id: string }>(
  "select id from booking.component_bookings where provider_booking_reference = $1 and starts_with(provider_binding, $2 || ':')", [reference, provider]);

/** Asks the supplier which of our bookings one of these replaces. Only its own answer counts, never what an event says, and only a booking that stands. */
export async function findReplacement({ db, suppliers }: Pick<Services, "db" | "suppliers">, provider: string, references: readonly string[]): Promise<Replacement | null> {
  for (const to of references) {
    if (await known(db, provider, to)) continue;
    const { reference, status, clientReference, hotel } = await supplierCheckout(suppliers, provider).retrieve("Hotel", to);
    const from = hotel?.replaces;
    if (!from || reference !== to || status !== "Confirmed") continue;
    const ours = await known(db, provider, from);
    if (ours && (clientReference === undefined || clientReference === bookingReference(ours.id))) return { componentId: ours.id, from, to };
  }
  return null;
}

/** Follows the new booking from now on. Returns false when ours is over, was already changed or is being cancelled, and then staff decide. */
export async function followReplacement(tx: Db, now: Date, { componentId, from, to }: Replacement): Promise<boolean> {
  const [checkout] = await loadCheckouts(tx, "join booking.component_bookings c on c.checkout_session_id = s.id where c.id = $1", [componentId]);
  const component = checkout?.components.find(({ id }) => id === componentId);
  if (!checkout || component?.providerBookingReference !== from || !isBooked(component.status)) return false;
  // The supplier may be cancelling the old one right now, and its answer is about that one.
  if (isCustomersOwn(await readCancellation(tx, componentId), now)) return false;
  component.providerBookingReference = to;
  component.updatedAt = now.toISOString();
  checkout.updatedAt = now.toISOString();
  await saveCheckout(tx, checkout);
  // Asked for in between. The event is then processed again, and finds it.
  if (isCustomersOwn((await lockCancellation(tx, componentId)).request, now)) throw new StaleCheckout();
  // The old hotel's door codes open nothing at the new one.
  await forgetArrivalNotes(tx, componentId);
  // A cancellation finds its supplier by this.
  await tx.run("update booking.supplier_prebooks set booking_reference = $2 where booking_reference = $1", [from, to]);
  await tx.run(
    `insert into booking.stay_moves (id, component_booking_id, kind, from_reference, to_reference, found_at) values ($1, $2, 'Replaced', $3, $4, $5)
     on conflict (component_booking_id, kind, to_reference) do nothing`, [uuidv7(now), componentId, from, to, now]);
  await sendRequestsAgain(tx, componentId);
  await sendNamesAgain(tx, componentId);
  await openCase(tx, now, { scope: "booking-change", key: [componentId, to], componentId, category: "TravelBlockingChange", reason: "booking_replaced_by_supplier" });
  return true;
}
