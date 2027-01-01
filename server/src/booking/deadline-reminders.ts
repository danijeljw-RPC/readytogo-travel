import type { Db } from "../lib/db.ts";
import { type Checkout, type Component, currentRevision } from "./checkout.ts";
import { cancelDeadlineReminder, enqueueDeadlineReminder, isBooked } from "./customer-messages.ts";

const leadMs = 24 * 60 * 60_000;

/** Until when the customer can cancel a booked stay for free, as they accepted it. Null when that is not known, or when the hotel has changed the day of arrival since. */
export function deadlineOf(checkout: Checkout, { id, offerId, status }: Pick<Component, "id" | "offerId" | "status">): { until: Date; checkIn: string } | null {
  const facts = currentRevision(checkout).components.find((component) => component.offerId === offerId)?.facts;
  if (!isBooked(status) || facts?.product !== "Hotel" || !facts.stay?.freeUntil) return null;
  const arrival = checkout.trips.find((trip) => trip.componentId === id)?.latest?.hotel?.checkIn;
  return arrival && arrival !== facts.checkIn ? null : { until: new Date(facts.stay.freeUntil), checkIn: facts.checkIn };
}

/** When the email goes out. */
export const remindAt = (until: Date): Date => new Date(until.getTime() - leadMs);

/** Switches the email on or off. False when it is too late for one, or there is nothing to remind of. */
export async function setDeadlineReminder(db: Db, now: Date, checkout: Checkout, component: Component, isOn: boolean): Promise<boolean> {
  const deadline = deadlineOf(checkout, component);
  if (isOn && (!deadline || remindAt(deadline.until) <= now)) return false;
  await db.transaction(async (tx) => {
    await tx.run("update booking.component_bookings set reminds_of_deadline = $2 where id = $1", [component.id, isOn]);
    if (isOn) await enqueueDeadlineReminder(tx, now, checkout, component.id, { until: deadline!.until.toISOString(), checkIn: deadline!.checkIn }, remindAt(deadline!.until));
    else await cancelDeadlineReminder(tx, component.id);
  });
  component.remindsOfDeadline = isOn;
  return true;
}
