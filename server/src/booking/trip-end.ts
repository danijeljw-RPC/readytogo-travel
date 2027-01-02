import type { Db } from "../lib/db.ts";
import { endsOn } from "./experience-trip.ts";
import type { Trip } from "./versions.ts";

/** What is deleted some time after the trip, and the column with its last day. */
const kept: [table: string, lastDay: string][] = [
  ["booking.arrival_notes", "stay_ends_on"],
  ["booking.stay_requests", "stay_ends_on"],
  ["booking.flight_requests", "trip_ends_on"],
  ["booking.membership_choices", "trip_ends_on"],
  ["booking.guest_name_changes", "stay_ends_on"],
  ["booking.organiser_messages", "trip_ends_on"],
  ["booking.flight_request_withdrawals", "trip_ends_on"],
];

/** The trip may end on another day than when these were saved. */
export async function keepUntilTripEnds(tx: Db, componentId: string, { hotel, flights, experience }: Trip): Promise<void> {
  const lastDay = hotel?.checkOut ?? flights.map(({ scheduledArrival }) => scheduledArrival.slice(0, 10)).toSorted().at(-1) ?? (experience && endsOn(experience));
  if (!lastDay) return;
  for (const [table, column] of kept) await tx.run(`update ${table} set ${column} = $2::date where component_booking_id = $1 and ${column} <> $2::date`, [componentId, lastDay]);
}
