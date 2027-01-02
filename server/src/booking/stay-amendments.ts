import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";

// What is changed on the supplier's record of a booked stay: requests to the hotel and names of guests.

export interface BookedStayAt { componentId: string; binding: string; reference: string }

/** Longer than all that is asked of the supplier for one booking can take. */
export const longestRunMs = 10 * 60_000;

/** Has one run at a time change a booking, because two could each take away what the other one wrote. Does nothing while another one has it. */
export async function holdStay({ db, now }: Pick<Services, "db" | "now">, componentId: string, act: () => Promise<void>): Promise<void> {
  const endsAt = new Date(now().getTime() + longestRunMs);
  const isOurs = await db.run(
    `insert into booking.stay_request_runs as r (component_booking_id, ends_at) values ($1, $2)
     on conflict (component_booking_id) do update set ends_at = excluded.ends_at where r.ends_at <= $3`, [componentId, endsAt, now()]) > 0;
  if (!isOurs) return;
  try {
    await act();
  } finally {
    await db.run("delete from booking.stay_request_runs where component_booking_id = $1 and ends_at = $2", [componentId, endsAt]);
  }
}

/** False once another booking has taken its place. What the supplier said of this one then says nothing of that one. */
export const isStillBooked = async (tx: Db, { componentId, reference }: BookedStayAt): Promise<boolean> =>
  await tx.one("select 1 from booking.component_bookings where id = $1 and provider_booking_reference = $2 for share", [componentId, reference]) !== undefined;
