import { z } from "zod";
import { type Checkout, type Component, currentRevision } from "../booking/checkout.ts";
import type { DataKeys, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { putAside } from "../retention/aside.ts";
import { uuidv7 } from "../lib/ids.ts";
import { keyedHash, seal, unseal } from "../lib/protect.ts";
import { findProgramme, folded, isKind, type Kind } from "./programmes.ts";

// Membership numbers of travellers, and which one a booking was made with. Only the customer sees a whole number. It is never logged.

const mostForOne = 30;
const numberText = z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,38}[A-Za-z0-9])$/);
export const numberBody = z.strictObject({ number: z.string().max(100) });
/** A programme from the catalogue, or the name and kind of another one. */
export const membershipBody = numberBody.extend({ programmeKey: z.string().max(60).nullish(), name: z.string().max(200).nullish(), kind: z.string().max(20).nullish() });
export const choiceBody = membershipBody.extend({
  travellerId: z.guid().toLowerCase(),
  /** The customer saw that the number goes to the supplier. Without it, it stays with us whatever staff have switched on meanwhile. */
  mayBeSent: z.boolean().nullish(),
});

export interface Named { key: string | null; kind: Kind; name: string }
export interface Choice { travellerId: string; programme: Named; number: string; mayBeSent: boolean }
export type Outcome = "SavedOnly" | "Submitted" | "Rejected" | "Unknown";
type Entered = z.output<typeof membershipBody>;

/** What was entered, or null when it cannot be right. Nobody can choose a programme that is retired. */
async function read(db: Db, { programmeKey, name, kind, number }: Entered): Promise<{ programme: Named; number: string } | null> {
  const checked = numberText.safeParse(number);
  if (!checked.success) return null;
  if (programmeKey != null) {
    const found = name == null && kind == null ? await findProgramme(db, programmeKey) : undefined;
    return found && !found.retiredOn ? { programme: { key: found.key, kind: found.kind, name: found.name }, number: checked.data } : null;
  }
  const called = name?.replace(/\s+/g, " ").trim() ?? "";
  return folded(called) !== "" && called.length <= 100 && kind != null && isKind(kind) ? { programme: { key: null, kind, name: called }, number: checked.data } : null;
}

/** Names a key without telling it. */
const keyMark = (secret: string): string => keyedHash(secret, "membership-key", "mark").slice(0, 16);
const [savedPurpose, chosenPurpose] = ["traveller-memberships", "booking-memberships"];
/** One whose key is gone cannot be read any more. Nothing about it is told but where it is. */
function open(keys: DataKeys, purpose: string, owner: string, text: string): string | null {
  try {
    return unseal<string>(keys, purpose, owner, text);
  } catch {
    console.error(JSON.stringify({ message: "a membership number cannot be read", purpose, id: owner }));
    return null;
  }
}

interface SavedRow { id: string; travellerId: string; key: string | null; kind: Kind; name: string; isRetired: boolean; sealed: string }
const savedOf = (db: Db, customerId: string) => db.query<SavedRow>(
  `select m.id, m.traveller_id as "travellerId", m.programme_key as key, coalesce(p.kind, m.custom_kind) as kind, coalesce(p.name, m.custom_name) as name,
          p.retired_on is not null as "isRetired", m.protected_number as sealed
     from consumer.memberships m left join loyalty.programmes p on p.key = m.programme_key where m.customer_id = $1 order by m.created_at, m.id`, [customerId]);
export async function savedMemberships(db: Db, keys: DataKeys, customerId: string) {
  return (await savedOf(db, customerId)).flatMap(({ id, travellerId, key, kind, name, isRetired, sealed }) => {
    const number = open(keys, savedPurpose, id, sealed);
    return number === null ? [] : [{ id, travellerId, programme: { key, kind, name }, isRetired, number }];
  });
}

type MembershipServices = Pick<Services, "db" | "payments" | "now">;
/** Returns why it was refused, or null. */
export const addMembership = ({ db, payments: { dataKeys }, now }: MembershipServices, customerId: string, travellerId: string, body: Entered) => db.transaction(async (tx) => {
  // Also keeps two at once, and the closing of the account, apart.
  const isActive = await tx.one("select 1 from consumer.customers where id = $1 and status = 'Active' for no key update", [customerId]);
  if (!isActive || !(await tx.one("select 1 from consumer.travellers where id = $1 and customer_id = $2 for key share", [travellerId, customerId]))) return "traveller_not_found";
  const entered = await read(tx, body);
  if (!entered) return "membership_invalid";
  const { programme: { key, kind, name }, number } = entered;
  const before = (await savedOf(tx, customerId)).filter((row) => row.travellerId === travellerId);
  if (before.some((row) => (key === null ? row.key === null && row.kind === kind && folded(row.name) === folded(name) : row.key === key))) return "membership_exists";
  if (before.length >= mostForOne) return "membership_limit";
  const id = uuidv7(now());
  await tx.run(
    `insert into consumer.memberships (id, customer_id, traveller_id, programme_key, custom_name, custom_kind, protected_number, key_mark, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [id, customerId, travellerId, key, key === null ? name : null, key === null ? kind : null, seal(dataKeys[0], savedPurpose, id, number), keyMark(dataKeys[0]), now()]);
  return null;
});

/** Returns why it was refused, or null. */
export async function changeMembership({ db, payments: { dataKeys }, now }: MembershipServices, customerId: string, id: string, number: string) {
  const checked = numberText.safeParse(number);
  if (!checked.success) return "membership_invalid";
  const changed = await db.run("update consumer.memberships set protected_number = $3, key_mark = $4, updated_at = $5 where id = $1 and customer_id = $2",
    [id, customerId, seal(dataKeys[0], savedPurpose, id, checked.data), keyMark(dataKeys[0]), now()]);
  return changed > 0 ? null : "membership_not_found";
}
export const removeMembership = (db: Db, customerId: string, id: string) => db.run("delete from consumer.memberships where id = $1 and customer_id = $2", [id, customerId]);
export const forgetMemberships = (db: Db, customerId: string) => db.run("delete from consumer.memberships where customer_id = $1", [customerId]);

const kindFor = { Flight: "Airline", Hotel: "Hotel" } as const;
/** What was chosen for the travellers of one booking, at most one for each. Null when it cannot be right. */
export async function readChoices(db: Db, checkout: Checkout, offerId: string, product: keyof typeof kindFor, entered: readonly z.output<typeof choiceBody>[]): Promise<Choice[] | null> {
  const choices: Choice[] = [];
  for (const { travellerId, mayBeSent, ...body } of entered) {
    const isGoing = checkout.travellers.some((traveller) => traveller.travellerId === travellerId && traveller.offerId === offerId);
    const found = await read(db, body);
    if (!isGoing || !found || found.programme.kind !== kindFor[product] || choices.some((other) => other.travellerId === travellerId)) return null;
    choices.push({ travellerId, ...found, mayBeSent: mayBeSent === true });
  }
  return choices;
}

/** Keeps what the booking is made with, in place of what an earlier attempt to pay left. */
export async function keepChoices(tx: Db, keys: DataKeys, now: Date, checkout: Checkout, componentId: string, travelDate: string, choices: readonly Choice[], outcomeOf: (travellerId: string) => Outcome): Promise<void> {
  const { offerId } = checkout.components.find(({ id }) => id === componentId)!;
  const facts = currentRevision(checkout).components.find((component) => component.offerId === offerId)?.facts;
  const endsOn = facts?.product === "Hotel" ? facts.checkOut : facts?.product === "Flight" ? facts.ways.at(-1)!.at(-1)!.arrival.slice(0, 10) : travelDate;
  await putAside(tx, now, "MembershipNumbers", "booking.membership_choices", componentId, null);
  for (const { travellerId, programme: { key, kind, name }, number } of choices) {
    const id = uuidv7(now);
    await tx.run(
      `insert into booking.membership_choices (id, component_booking_id, traveller_id, programme_key, programme_name, programme_kind, protected_number, key_mark, outcome, created_at, trip_ends_on)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, componentId, travellerId, key, name, kind, seal(keys[0], chosenPurpose, id, number), keyMark(keys[0]), outcomeOf(travellerId), now, endsOn]);
  }
}

/** Enough to recognise it, and too little to use it. */
export const masked = (number: string): string => {
  const plain = number.replace(/[ -]/g, "");
  return `•••• ${plain.length >= 7 ? plain.slice(-3) : ""}`.trim();
};
export interface ShownChoice { componentId: string; travellerId: string; programme: Named; number: string; outcome: Outcome }
/** For the customer and for staff alike, without the whole number. */
export async function choicesOf(db: Db, keys: DataKeys, components: readonly Pick<Component, "id">[]): Promise<ShownChoice[]> {
  const rows = await db.query<{ id: string; componentId: string; travellerId: string; key: string | null; kind: Kind; name: string; sealed: string; outcome: Outcome }>(
    `select id, component_booking_id as "componentId", traveller_id as "travellerId", programme_key as key, programme_kind as kind, programme_name as name, protected_number as sealed, outcome
       from booking.membership_choices where component_booking_id = any($1::uuid[]) and withdrawn_at is null order by traveller_id`, [components.map(({ id }) => id)]);
  return rows.map(({ id, componentId, travellerId, key, kind, name, sealed, outcome }) =>
    ({ componentId, travellerId, programme: { key, kind, name }, number: masked(open(keys, chosenPurpose, id, sealed) ?? ""), outcome }));
}

/** What the supplier or the airline told staff. It can only be refused by somebody who got it. */
export const recordRefusal = (db: Db, checkoutId: string, componentId: string, travellerId: string): Promise<number> => db.run(
  `update booking.membership_choices m set outcome = 'Rejected' from booking.component_bookings c
    where c.id = m.component_booking_id and c.checkout_session_id = $1 and c.id = $2 and m.traveller_id = $3 and m.withdrawn_at is null and m.outcome in ('Submitted', 'Unknown')`, [checkoutId, componentId, travellerId]);

/** Encrypts with the newest key what an older one still protects, so that the older one can go. */
export async function sealMembershipsAgain({ db, payments: { dataKeys } }: Pick<Services, "db" | "payments">): Promise<void> {
  const mark = keyMark(dataKeys[0]);
  for (const [table, purpose] of [["consumer.memberships", savedPurpose], ["booking.membership_choices", chosenPurpose]] as const) {
    for (const { id, sealed } of await db.query<{ id: string; sealed: string }>(`select id, protected_number as sealed from ${table} where key_mark <> $1 order by id limit 500`, [mark])) {
      const number = open(dataKeys, purpose, id, sealed);
      if (number !== null) await db.run(`update ${table} set protected_number = $2, key_mark = $3 where id = $1 and protected_number = $4`, [id, seal(dataKeys[0], purpose, id, number), mark, sealed]);
    }
  }
}
