import { enqueueAccountClosed } from "../booking/customer-messages.ts";
import { Hono } from "hono";
import { z } from "zod";
import { type Coupon, couponsFor } from "../coupons/coupons.ts";
import { type AppEnv, type Ctx, pathId, readBody, requireUser, signedIn } from "../lib/api.ts";
import { holdsForUnits } from "../esim/points.ts";
import { uuidv7 } from "../lib/ids.ts";
import { Problem } from "../lib/problem.ts";
import { forfeit } from "../rewards/ledger.ts";
import { leave } from "../rewards/members.ts";
import { cancelForClosing } from "../rewards/payouts.ts";
import { audFor } from "../rewards/points.ts";
import { hasPointsHeld, pointsOnTheirWay } from "../rewards/redemptions.ts";
import { valueAt } from "../rewards/settings.ts";
import { type ActiveCustomer, findActiveCustomer } from "./booking-context.ts";
import { countriesIn } from "./countries.ts";
import { forgetPreferences, preferencesBody, savedPreferences, savePreferences } from "./preferences.ts";
import { addMembership, changeMembership, forgetMemberships, membershipBody, numberBody, removeMembership, savedMemberships } from "../loyalty/memberships.ts";
import { checkContact, checkNewCustomer, checkTraveller, checkTrip, locales, normaliseLocale, type Outcome } from "./rules.ts";

const customerColumns = `id, status, preferred_locale as "preferredLocale", display_currency as "displayCurrency",
  adult_confirmed_at as "adultConfirmedAt", json_build_object('givenName', contact_given_name, 'familyName', contact_family_name,
  'phoneCountryCode', contact_phone_country_code, 'phoneNumber', contact_phone_number) as contact`;
const tripColumns = `id, title, primary_destination as "primaryDestination", start_date as "startDate",
  end_date as "endDate", status, created_at as "createdAt", updated_at as "updatedAt"`;
const travellerColumns = `id, given_name as "givenName", family_name as "familyName",
  relationship_label as "relationshipLabel", is_minor as "isMinor",
  guardian_authority_confirmed_at as "guardianAuthorityConfirmedAt", created_at as "createdAt"`;

const profileBody = z.strictObject({ preferredLocale: z.string(), adultConfirmed: z.boolean() });
const contactBody = z.strictObject({
  givenName: z.string().nullable(), familyName: z.string().nullable(), phoneCountryCode: z.string().nullable(), phoneNumber: z.string().nullable(),
});
const closeBody = z.strictObject({ pointsLost: z.int().optional() });
const tripBody = z.strictObject({
  title: z.string(),
  primaryDestination: z.string().nullish(),
  startDate: z.iso.date().nullish(),
  endDate: z.iso.date().nullish(),
});
const travellerBody = z.strictObject({
  givenName: z.string(),
  familyName: z.string(),
  relationshipLabel: z.string().nullish(),
  isMinor: z.boolean(),
  guardianAuthorityConfirmed: z.boolean(),
});

const accepted = <T>(outcome: Outcome<T>, title: string): T => {
  if (!outcome.ok) throw new Problem(400, outcome.code, title);
  return outcome.value;
};

export const profileRequired = () => new Problem(409, "profile_required", "An active customer profile is required");

export const activeCustomer = async (c: Ctx): Promise<ActiveCustomer> => {
  const customer = await findActiveCustomer(c.get("services").db, signedIn(c).subject);
  if (!customer) throw profileRequired();
  return customer;
};

/** A coupon as its customer sees it. Why it was given, and by whom, is left out. */
const couponResponse = ({ code, benefit, currency, minimumSpend, endsOn, terms }: Coupon) => ({
  code, kind: benefit.kind, value: benefit.value, maximumDiscount: benefit.kind === "percentage" ? benefit.maximum : null,
  currency, minimumSpend, endsOn, terms,
});

const refusals = { traveller_not_found: 404, membership_not_found: 404, membership_invalid: 400, membership_exists: 409, membership_limit: 409 } as const;
/** All that the customer's travellers have, with the whole numbers, as they stand after a change. */
async function showMemberships(c: Ctx, customerId: string, refused: keyof typeof refusals | null = null) {
  if (refused) throw new Problem(refusals[refused], refused, "The membership could not be saved");
  const { db, payments } = c.get("services");
  return c.json(await savedMemberships(db, payments.dataKeys, customerId), 200, { "cache-control": "private, no-store" });
}

const showPreferences = async (c: Ctx, customerId: string) => c.json(await savedPreferences(c.get("services"), customerId), 200, { "cache-control": "private, no-store" });

const profileNotFound = () => new Problem(404, "profile_not_found", "Profile not found");
const tripNotFound = () => new Problem(404, "trip_not_found", "Trip not found");

export const consumerRoutes = new Hono<AppEnv>()
  .get("/locales", (c) => c.json(locales.map((locale) => ({ ...locale, defaultCurrency: "AUD" }))))
  .get("/countries", (c) => c.json(countriesIn(accepted(normaliseLocale(c.req.query("locale") ?? "en-AU"), "Language is not supported"))))
  .get("/privacy/sensitive-traveller-storage", (c) =>
    c.json({ enabled: false, categories: ["dateOfBirth", "identityDocuments"] }))

  .use("/me/*", requireUser)
  .use("/trips/*", requireUser)
  .use("/travellers/*", requireUser)

  .get("/me", async (c) => {
    const { subject, email } = signedIn(c);
    const customer = await c.get("services").db.one<object>(
      `select ${customerColumns} from consumer.customers where subject = $1`, [subject]);
    if (!customer) throw profileNotFound();
    return c.json({ ...customer, email });
  })
  .put("/me", async (c) => {
    const { subject, email } = signedIn(c);
    const { db, now } = c.get("services");
    const body = await readBody(c, profileBody);
    const existing = await db.one<{ status: string }>("select status from consumer.customers where subject = $1", [subject]);
    if (existing && existing.status !== "Active") throw new Problem(403, "profile_inactive", "Profile is not active");
    const locale = existing
      ? accepted(normaliseLocale(body.preferredLocale), "Profile could not be updated")
      : accepted(checkNewCustomer(body.preferredLocale, body.adultConfirmed), "Profile could not be created");
    const at = now();
    // Two first requests at once end up sharing one profile.
    const customer = await db.one<object>(
      `insert into consumer.customers
         (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, 'Active', $3, 'AUD', $4, '2026-07', $4, $4)
       on conflict (subject) do update set preferred_locale = excluded.preferred_locale, updated_at = excluded.updated_at
         where customers.status = 'Active'
       returning ${customerColumns}`,
      [uuidv7(at), subject, locale, at],
    );
    if (!customer) throw new Problem(403, "profile_inactive", "Profile is not active");
    return c.json({ ...customer, email });
  })
  .put("/me/contact", async (c) => {
    const contact = accepted(checkContact(await readBody(c, contactBody)), "Contact details could not be saved");
    const customer = await activeCustomer(c);
    const { db, now } = c.get("services");
    await db.run(
      `update consumer.customers set contact_given_name = $2, contact_family_name = $3, contact_phone_country_code = $4, contact_phone_number = $5, updated_at = $6
        where id = $1 and status = 'Active'`,
      [customer.id, contact.givenName, contact.familyName, contact.phoneCountryCode, contact.phoneNumber, now()]);
    return c.json(contact);
  })
  .get("/me/coupons", async (c) => {
    const customer = await activeCustomer(c);
    const { db, now, couponsEnabled } = c.get("services");
    return c.json(couponsEnabled ? (await couponsFor(db, customer.id, now())).map(couponResponse) : []);
  })
  .post("/me/close", async (c) => {
    const { db, now } = c.get("services");
    const { subject } = signedIn(c);
    // Callers from before the points sent no body.
    const { pointsLost } = c.req.header("content-type") === undefined ? {} : await readBody(c, closeBody);
    await db.transaction(async (tx) => {
      const at = now();
      const customer = await tx.one<{ id: string; locale: string }>(
        "select id, preferred_locale as locale from consumer.customers where subject = $1 and status <> 'Closed' for no key update", [subject]);
      if (!customer) {
        // Closing twice is fine and keeps the first closing time.
        if (!(await tx.one("select id from consumer.customers where subject = $1", [subject]))) throw profileNotFound();
        return;
      }
      const { id, locale } = customer;
      // Thrown, so that nothing of the closing stays.
      if (!(await cancelForClosing(tx, now(), id))) throw new Problem(409, "payout_being_paid", "A payout is being paid");
      if (await hasPointsHeld(tx, id) || await holdsForUnits(tx, id)) throw new Problem(409, "points_in_use", "Points are held for a booking or an eSIM");
      const { isConfirmed, lost } = await forfeit(tx, now(), id, pointsLost, await pointsOnTheirWay(tx, id));
      if (!isConfirmed) {
        const pointsPerAud = await valueAt(tx, now());
        throw new Problem(409, "points_would_be_lost", "Closing the account loses points", { points: lost, value: pointsPerAud === null ? null : audFor(lost, pointsPerAud) });
      }
      await leave({ db: tx, now }, id);
      await forgetMemberships(tx, id);
      await forgetPreferences(tx, id);
      // Last, because a closed account takes no more entries.
      await tx.run(
        `update consumer.customers set status = 'Closed', closed_at = $2, updated_at = $2,
           contact_given_name = null, contact_family_name = null, contact_phone_country_code = null, contact_phone_number = null where id = $1`, [id, at]);
      await enqueueAccountClosed(tx, at, id, locale, lost);
    });
    return c.body(null, 204);
  })

  .get("/trips", async (c) => {
    const customer = await activeCustomer(c);
    return c.json(await c.get("services").db.query<object>(
      `select ${tripColumns} from consumer.trips where customer_id = $1 order by trips.start_date, trips.created_at limit 100`,
      [customer.id]));
  })
  .post("/trips", async (c) => {
    const body = await readBody(c, tripBody);
    const customer = await activeCustomer(c);
    const trip = accepted(checkTrip(body), "Trip could not be created");
    const { db, now } = c.get("services");
    const at = now();
    const created = await db.one<{ id: string }>(
      `insert into consumer.trips
         (id, customer_id, title, primary_destination, start_date, end_date, status, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, 'Planning', $7, $7) returning ${tripColumns}`,
      [uuidv7(at), customer.id, trip.title, trip.primaryDestination, trip.startDate, trip.endDate, at],
    );
    return c.json(created!, 201, { location: `/api/v1/trips/${created!.id}` });
  })
  .get("/trips/:tripId", async (c) => {
    const id = pathId(c, "tripId");
    const customer = await activeCustomer(c);
    const trip = await c.get("services").db.one<object>(
      `select ${tripColumns} from consumer.trips where id = $1 and customer_id = $2`, [id, customer.id]);
    if (!trip) throw tripNotFound();
    return c.json(trip);
  })
  .post("/trips/:tripId/archive", async (c) => {
    const id = pathId(c, "tripId");
    const customer = await activeCustomer(c);
    const { db, now } = c.get("services");
    const trip = await db.one<object>(
      `update consumer.trips set status = 'Archived', updated_at = $3 where id = $1 and customer_id = $2 returning ${tripColumns}`,
      [id, customer.id, now()]);
    if (!trip) throw tripNotFound();
    return c.json(trip);
  })

  .get("/travellers", async (c) => {
    const customer = await activeCustomer(c);
    return c.json(await c.get("services").db.query<object>(
      `select ${travellerColumns} from consumer.travellers where customer_id = $1
        order by travellers.family_name, travellers.given_name limit 100`,
      [customer.id]));
  })
  .post("/travellers", async (c) => {
    const body = await readBody(c, travellerBody);
    const customer = await activeCustomer(c);
    const traveller = accepted(checkTraveller(body), "Traveller could not be created");
    const { db, now } = c.get("services");
    const at = now();
    const created = await db.one<{ id: string }>(
      `insert into consumer.travellers
         (id, customer_id, given_name, family_name, relationship_label, is_minor, guardian_authority_confirmed_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $8) returning ${travellerColumns}`,
      [uuidv7(at), customer.id, traveller.givenName, traveller.familyName, traveller.relationshipLabel,
        traveller.isMinor, traveller.isMinor ? at : null, at],
    );
    return c.json(created!, 201, { location: `/api/v1/travellers/${created!.id}` });
  })
  .delete("/travellers/:travellerId", async (c) => {
    const id = pathId(c, "travellerId");
    const customer = await activeCustomer(c);
    await c.get("services").db.run("delete from consumer.travellers where id = $1 and customer_id = $2", [id, customer.id]);
    return c.body(null, 204);
  })

  .use("/preferences", requireUser)
  .get("/preferences", async (c) => showPreferences(c, (await activeCustomer(c)).id))
  .put("/travellers/:travellerId/preferences", async (c) => {
    const [travellerId, body] = [pathId(c, "travellerId"), await readBody(c, preferencesBody)];
    const { id } = await activeCustomer(c);
    const refused = await savePreferences(c.get("services"), id, travellerId, body);
    if (refused) throw new Problem(refused === "traveller_not_found" ? 404 : 400, refused, "The preferences could not be saved");
    return showPreferences(c, id);
  })

  .use("/memberships/*", requireUser)
  .get("/memberships", async (c) => showMemberships(c, (await activeCustomer(c)).id))
  .post("/travellers/:travellerId/memberships", async (c) => {
    const [travellerId, body] = [pathId(c, "travellerId"), await readBody(c, membershipBody)];
    const { id } = await activeCustomer(c);
    return showMemberships(c, id, await addMembership(c.get("services"), id, travellerId, body));
  })
  .put("/memberships/:membershipId", async (c) => {
    const [membershipId, { number }] = [pathId(c, "membershipId"), await readBody(c, numberBody)];
    const { id } = await activeCustomer(c);
    return showMemberships(c, id, await changeMembership(c.get("services"), id, membershipId, number));
  })
  .delete("/memberships/:membershipId", async (c) => {
    const membershipId = pathId(c, "membershipId");
    const { id } = await activeCustomer(c);
    await removeMembership(c.get("services").db, id, membershipId);
    return showMemberships(c, id);
  });
