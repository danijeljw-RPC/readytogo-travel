import type { Db } from "../lib/db.ts";

export interface BookingTraveller {
  travellerId: string;
  givenName: string;
  familyName: string;
  isMinor: boolean;
  guardianAuthorityConfirmedAt: Date | null;
}

export interface BookingContext {
  customerId: string;
  tripId: string;
  travellers: BookingTraveller[];
  preferredLocale: string;
}

export type BookingContextResult =
  | { ok: true; value: BookingContext }
  | { ok: false; code: "profile_required" | "trip_not_found" | "traveller_not_found" };

export interface ActiveCustomer {
  id: string;
  preferredLocale: string;
}

/** Closed and suspended accounts are treated as if they have no profile. */
export const findActiveCustomer = (db: Db, subject: string): Promise<ActiveCustomer | undefined> =>
  db.one(
    `select id, preferred_locale as "preferredLocale" from consumer.customers where subject = $1 and status = 'Active'`,
    [subject],
  );

/** Checks that the trip and every traveller belong to the caller. Travellers keep the requested order. */
export async function resolveBookingContext(
  db: Db,
  subject: string,
  tripId: string,
  travellerIds: readonly string[],
): Promise<BookingContextResult> {
  const customer = await findActiveCustomer(db, subject);
  if (!customer) return { ok: false, code: "profile_required" };
  const trip = await db.one(
    "select 1 from consumer.trips where id = $1 and customer_id = $2 and status <> 'Archived'",
    [tripId, customer.id],
  );
  if (!trip) return { ok: false, code: "trip_not_found" };

  const wanted = [...new Set(travellerIds.map((id) => id.toLowerCase()))];
  const found = await db.query<BookingTraveller>(
    `select id as "travellerId", given_name as "givenName", family_name as "familyName", is_minor as "isMinor",
            guardian_authority_confirmed_at as "guardianAuthorityConfirmedAt"
       from consumer.travellers where customer_id = $1 and id = any($2::uuid[])`,
    [customer.id, wanted],
  );
  if (found.length !== wanted.length) return { ok: false, code: "traveller_not_found" };
  const byId = new Map(found.map((traveller) => [traveller.travellerId, traveller]));
  return {
    ok: true,
    value: {
      customerId: customer.id,
      tripId,
      travellers: wanted.map((id) => byId.get(id)!),
      preferredLocale: customer.preferredLocale,
    },
  };
}
