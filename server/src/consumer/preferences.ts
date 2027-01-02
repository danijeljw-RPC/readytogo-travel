import { z } from "zod";
import { meals } from "../booking/flight-requests.ts";
import { contradicts, type RequestKind, requestKinds } from "../booking/stay-requests.ts";
import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { keyMark, seal, unseal } from "../lib/protect.ts";

// What travellers like on any trip. It only fills in the forms for seats and requests, which the customer checks and sends, or not.
// Needs that say more about a person, such as an accessible room or a wheelchair, and free text are not saved. They are asked for with each booking.

const savedRooms = ["QuietRoom", "OneBed", "SeparateBeds", "HighFloor", "LowFloor"] as const satisfies readonly RequestKind[];
export const preferencesBody = z.strictObject({
  seat: z.enum(["Window", "Aisle"]).nullable(), meal: z.enum(Object.keys(meals) as [keyof typeof meals, ...(keyof typeof meals)[]]).nullable(), room: z.array(z.enum(savedRooms)).max(Object.keys(requestKinds).length),
});
type Preferences = z.output<typeof preferencesBody>;
type PreferenceServices = Pick<Services, "db" | "payments" | "now">;
const purpose = "travel-preferences";

/** One whose key is gone cannot be read any more and counts as not saved. */
export async function savedPreferences({ db, payments: { dataKeys } }: Pick<Services, "db" | "payments">, customerId: string): Promise<(Preferences & { travellerId: string })[]> {
  const rows = await db.query<{ travellerId: string; sealed: string }>(
    `select traveller_id as "travellerId", protected_preferences as sealed from consumer.travel_preferences where customer_id = $1 order by traveller_id`, [customerId]);
  return rows.flatMap(({ travellerId, sealed }) => {
    try {
      const { seat, meal, room } = unseal<Preferences>(dataKeys, purpose, travellerId, sealed);
      return [{ travellerId, seat, meal, room }];
    } catch {
      console.error(JSON.stringify({ message: "travel preferences cannot be read", travellerId }));
      return [];
    }
  });
}

/** Takes the place of all that was saved for the traveller. With nothing in it, nothing is kept. Returns why it was refused, or null. */
export const savePreferences = ({ db, payments: { dataKeys }, now }: PreferenceServices, customerId: string, travellerId: string, { seat, meal, room }: Preferences) => db.transaction(async (tx) => {
  // Also keeps the closing of the account apart.
  const isActive = await tx.one("select 1 from consumer.customers where id = $1 and status = 'Active' for no key update", [customerId]);
  if (!isActive || !(await tx.one("select 1 from consumer.travellers where id = $1 and customer_id = $2 for key share", [travellerId, customerId]))) return "traveller_not_found";
  if (new Set(room).size !== room.length || room.some((kind) => room.some((other) => contradicts(kind, other)))) return "preferences_invalid";
  if (!seat && !meal && room.length === 0) {
    await tx.run("delete from consumer.travel_preferences where traveller_id = $1", [travellerId]);
    return null;
  }
  await tx.run(
    `insert into consumer.travel_preferences (traveller_id, customer_id, protected_preferences, key_mark, updated_at) values ($1, $2, $3, $4, $5)
     on conflict (traveller_id) do update set protected_preferences = excluded.protected_preferences, key_mark = excluded.key_mark, updated_at = excluded.updated_at`,
    [travellerId, customerId, seal(dataKeys[0], purpose, travellerId, { seat, meal, room } satisfies Preferences), keyMark(dataKeys[0]), now()]);
  return null;
});
export const forgetPreferences = (db: Db, customerId: string) => db.run("delete from consumer.travel_preferences where customer_id = $1", [customerId]);

/** Encrypts with the newest key what an older one still protects, so that the older one can go. */
export async function sealPreferencesAgain({ db, payments: { dataKeys } }: Pick<Services, "db" | "payments">): Promise<void> {
  const mark = keyMark(dataKeys[0]);
  const rows = await db.query<{ id: string; sealed: string }>(
    "select traveller_id as id, protected_preferences as sealed from consumer.travel_preferences where key_mark <> $1 order by traveller_id limit 500", [mark]);
  for (const { id, sealed } of rows) {
    try {
      const again = seal(dataKeys[0], purpose, id, unseal<Preferences>(dataKeys, purpose, id, sealed));
      await db.run("update consumer.travel_preferences set protected_preferences = $2, key_mark = $3 where traveller_id = $1 and protected_preferences = $4", [id, again, mark, sealed]);
    } catch {
      console.error(JSON.stringify({ message: "travel preferences cannot be read", travellerId: id }));
    }
  }
}
