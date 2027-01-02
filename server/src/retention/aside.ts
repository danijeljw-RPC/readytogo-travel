import type { Db } from "../lib/db.ts";
import { notHeldFor, type SweptClass } from "./policies.ts";

/**
 * Deletes what belongs to a booking before its period is over, all of it or only these. What is under a legal hold is only put aside: it gets a time in withdrawn_at,
 * nobody is shown or sent it any more, and it is deleted some time after the hold is released. Returns how many there were.
 */
export async function putAside(tx: Db, now: Date, recordClass: SweptClass, table: string, componentBookingId: string, ids: readonly string[] | null): Promise<number> {
  const these = "component_booking_id = $1 and ($2::uuid[] is null or id = any($2)) and withdrawn_at is null";
  const deleted = await tx.run(`delete from ${table} where ${these} and ${notHeldFor(recordClass, "$1")}`, [componentBookingId, ids]);
  return deleted + await tx.run(`update ${table} set withdrawn_at = $3 where ${these}`, [componentBookingId, ids, now]);
}
