import { randomInt } from "node:crypto";
import { enqueuePayoutMessage } from "../booking/customer-messages.ts";
import { codeMinutes } from "../email/messages.ts";
import type { DataKeys, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { secretsMatch, uuidv7 } from "../lib/ids.ts";
import { hasCents } from "../lib/money.ts";
import { keyedHash, seal, unseal } from "../lib/protect.ts";
import type { SendResult } from "../lib/queue.ts";
import { addEntry, balanceOf } from "./ledger.ts";
import { lockMember } from "./members.ts";
import { checkRecipient, type MaskedRecipient, maskRecipient, type Recipient } from "./payout-recipient.ts";
import { type Channel, channelsAt } from "./payout-settings.ts";
import { payoutFor } from "./points.ts";
import { currentTerms, pointValueAt } from "./settings.ts";

// A customer asks for points as cash. Nothing here moves money: staff pay outside this system.
// Every change locks the customer when it needs them active, then the member, then the payout.

export type PayoutStatus = "Requested" | "Approved" | "Paying" | "Paid" | "Cancelled" | "Rejected" | "Failed";
/** What a request comes to. Money is in AUD, and the recipient is masked. */
export interface PayoutReview { channel: Channel; points: number; fee: number; amount: number; recipient: MaskedRecipient }
/** A payout as its customer sees it. */
export interface Payout extends PayoutReview { id: string; status: PayoutStatus; requestedAt: Date; endedAt: Date | null }

export interface PayoutDetails {
  /** Whom the app is showing. Somebody else may have signed in since. */
  customerId: string;
  channel: Channel;
  points: number;
  recipient: Recipient;
  termsVersion: number;
}
export interface PayoutRequest extends PayoutDetails {
  /** The Idempotency-Key. Asking again with it gets the same payout. */
  key: string;
}
export type PayoutRefusal =
  | "profile_required" | "payouts_off" | "payout_other_customer" | "payout_channel_closed" | "rewards_terms_changed" | "payout_recipient_invalid"
  | "payout_points_invalid" | "payout_open" | "payout_points_too_few" | "payout_points_too_many" | "payout_amount_too_small" | "payout_changed"
  | "payout_code_wrong" | "payout_code_expired" | "payout_code_not_sent" | "too_many_codes" | "idempotency_conflict" | "payout_not_found" | "payout_not_cancellable";
export type Refused = { ok: false; code: PayoutRefusal };
export type PayoutResult = { ok: true; payout: Payout } | Refused;
const refused = (code: PayoutRefusal): Refused => ({ ok: false, code });

export type SendPayoutCode = (to: string, code: string, review: PayoutReview, locale: string) => Promise<SendResult>;

const recipientPurpose = "payout-recipient";
export const sealRecipient = ([key]: DataKeys, payoutId: string, recipient: Recipient): string => seal(key, recipientPurpose, payoutId, recipient);
export const openRecipient = (keys: DataKeys, payoutId: string, sealed: string): Recipient => unseal<Recipient>(keys, recipientPurpose, payoutId, sealed);

const payoutColumns = `id, status, channel, points, fee, amount, json_build_object('name', masked_name, 'account', masked_account) as recipient,
  requested_at as "requestedAt", ended_at as "endedAt"`;
/** A customer's payouts, newest first. */
export const payoutsOf = (db: Db, customerId: string): Promise<Payout[]> => db.query<Payout>(
  `select ${payoutColumns} from rewards.payouts where customer_id = $1 order by requested_at desc, id desc limit 100`, [customerId]);
/** Undefined when this customer has no such payout. */
export const payoutOf = (db: Db, customerId: string, payoutId: string): Promise<Payout | undefined> => db.one<Payout>(
  `select ${payoutColumns} from rewards.payouts where customer_id = $1 and id = $2`, [customerId, payoutId]);

type Switches = Pick<Services, "rewardsEnabled" | "payoutsEnabled">;
export const arePayoutsOpen = ({ rewardsEnabled, payoutsEnabled }: Switches): boolean => rewardsEnabled && payoutsEnabled;

/** The channels a payout can be asked through now. */
export const openChannels = async (services: Switches & Pick<Services, "db">, at: Date) =>
  (arePayoutsOpen(services) && await pointValueAt(services.db, at) ? await channelsAt(services.db, at) : []);

interface Plan { review: PayoutReview; recipient: Recipient; pointsPerAud: number; valueId: number; channelId: number }
/** What a payout would be as things stand, or why there cannot be one. */
const planPayout = async (
  db: Db, services: Switches, at: Date, customerId: string, { channel, points, termsVersion, ...asked }: PayoutDetails,
): Promise<{ ok: true; plan: Plan } | Refused> => {
  if (!arePayoutsOpen(services)) return refused("payouts_off");
  const settings = (await channelsAt(db, at)).find((open) => open.channel === channel);
  const value = await pointValueAt(db, at);
  if (!settings || !value) return refused("payout_channel_closed");
  if ((await currentTerms(db))?.version !== termsVersion) return refused("rewards_terms_changed");
  const recipient = checkRecipient(channel, asked.recipient);
  if (!recipient) return refused("payout_recipient_invalid");
  if (!Number.isSafeInteger(points) || points < 1) return refused("payout_points_invalid");
  if (await db.one("select 1 from rewards.payouts where customer_id = $1 and ended_at is null", [customerId])) return refused("payout_open");
  if (points < settings.minimumPoints) return refused("payout_points_too_few");
  if (points > (await balanceOf(db, customerId)).available) return refused("payout_points_too_many");
  const { fee } = settings;
  const amount = payoutFor(points, value.pointsPerAud, fee);
  if (amount <= 0) return refused("payout_amount_too_small");
  if (!hasCents(amount)) return refused("payout_points_invalid");
  return { ok: true, plan: {
    review: { channel, points, fee, amount, recipient: maskRecipient(recipient) }, recipient, pointsPerAud: value.pointsPerAud, valueId: value.id, channelId: settings.id,
  } };
};

const wrongTriesAllowed = 5;
const codesPerHour = 5;
const codesPerDay = 10;
const hour = 3_600_000;
/** Binds a code to the customer and to every detail they confirm with it. */
const hashCode = (key: string, customerId: string, { channel, points, termsVersion }: PayoutDetails, { name, account }: Recipient, code: string): string =>
  keyedHash(key, "payout-code", JSON.stringify([customerId, channel, points, termsVersion, name, account, code]));

/** Makes closing the account wait. Undefined when it is closed. Lock the customer before the member, as closing does. */
const lockActive = (tx: Db, customerId: string) => tx.one<{ subject: string; locale: string }>(
  "select subject, preferred_locale as locale from consumer.customers where id = $1 and status = 'Active' for no key update", [customerId]);

type CodeServices = Switches & Pick<Services, "db" | "now" | "payments" | "sendPayoutCode" | "allow">;
/** Emails a new code for exactly these details. The one before it stops working. */
export async function sendCode(
  services: CodeServices, customer: { id: string; email: string | null; preferredLocale: string }, details: PayoutDetails,
): Promise<{ ok: true; review: PayoutReview; expiresAt: Date } | Refused> {
  const { db, now, payments, sendPayoutCode: send, allow } = services;
  if (details.customerId !== customer.id) return refused("payout_other_customer");
  const planned = await planPayout(db, services, now(), customer.id, details);
  if (!planned.ok) return planned;
  if (!send || !customer.email) return refused("payout_code_not_sent");
  // The same allowance as for sign-in codes, which count by address too.
  if (!(await allow("EMAIL_CODE", customer.email.toLowerCase()))) return refused("too_many_codes");
  const { review, recipient, valueId, channelId } = planned.plan;
  const code = String(randomInt(100_000_000)).padStart(8, "0");
  const saved = await db.transaction(async (tx): Promise<{ ok: true; sentAt: Date; expiresAt: Date } | Refused> => {
    if (!(await lockActive(tx, customer.id))) return refused("profile_required");
    await lockMember(tx, customer.id);
    const at = now();
    const sent = (await tx.one<{ hour: number; day: number }>(
      "select count(*) filter (where sent_at > $2) as hour, count(*) as day from rewards.payout_code_sends where customer_id = $1 and sent_at > $3",
      [customer.id, new Date(at.getTime() - hour), new Date(at.getTime() - 24 * hour)]))!;
    if (sent.hour >= codesPerHour || sent.day >= codesPerDay) return refused("too_many_codes");
    await tx.run("insert into rewards.payout_code_sends (customer_id, sent_at) values ($1, $2)", [customer.id, at]);
    const expiresAt = new Date(at.getTime() + codeMinutes * 60_000);
    await tx.run(
      `insert into rewards.payout_codes (customer_id, code_hash, value_id, channel_id, expires_at) values ($1, $2, $3, $4, $5)
       on conflict (customer_id) do update set code_hash = excluded.code_hash, value_id = excluded.value_id, channel_id = excluded.channel_id,
         expires_at = excluded.expires_at, wrong_tries = 0`,
      [customer.id, hashCode(payments.dataKeys[0], customer.id, details, recipient, code), valueId, channelId, expiresAt]);
    return { ok: true, sentAt: at, expiresAt };
  });
  if (!saved.ok) return saved;
  const isSent = await send(customer.email, code, review, customer.preferredLocale).then(({ sent }) => sent, () => false);
  if (isSent) return { ok: true, review, expiresAt: saved.expiresAt };
  // It does not count towards the limits. One row, because others may have the same time.
  await db.run(
    `delete from rewards.payout_code_sends where ctid = (
       select ctid from rewards.payout_code_sends where customer_id = $1 and sent_at = $2 limit 1 for update skip locked)`, [customer.id, saved.sentAt]);
  return refused("payout_code_not_sent");
}

/** Uses up the customer's code. Null when it was right, and shown with the same amount. */
const useCode = async (tx: Db, keys: DataKeys, at: Date, customerId: string, details: PayoutDetails, plan: Plan, code: string): Promise<Refused | null> => {
  const sent = await tx.one<{ hash: string; valueId: number; channelId: number; wrongTries: number; expiresAt: Date }>(
    `select code_hash as hash, value_id as "valueId", channel_id as "channelId", wrong_tries as "wrongTries", expires_at as "expiresAt"
       from rewards.payout_codes where customer_id = $1`, [customerId]);
  if (!sent || sent.expiresAt <= at || sent.wrongTries >= wrongTriesAllowed) return refused("payout_code_expired");
  if (!keys.some((key) => key && secretsMatch(sent.hash, hashCode(key, customerId, details, plan.recipient, code.trim())))) {
    await tx.run("update rewards.payout_codes set wrong_tries = wrong_tries + 1 where customer_id = $1", [customerId]);
    return refused(sent.wrongTries + 1 >= wrongTriesAllowed ? "payout_code_expired" : "payout_code_wrong");
  }
  // The customer confirmed the amount that this value and fee gave.
  if (sent.valueId !== plan.valueId || sent.channelId !== plan.channelId) return refused("payout_changed");
  await tx.run("delete from rewards.payout_codes where customer_id = $1", [customerId]);
  return null;
};

export type PayoutAction =
  | "Requested" | "Cancelled" | "Approved" | "Rejected" | "Claimed" | "TakenOver" | "MarkedUnclear" | "Paid" | "Failed" | "RecipientViewed" | "RecipientErased";
interface PayoutEvent { payoutId: string; action: PayoutAction; actorSubject: string | null; reason?: string | null; requestId?: string | null; at: Date }
export const addEvent = (tx: Db, { payoutId, action, actorSubject, reason = null, requestId = null, at }: PayoutEvent) => tx.run(
  "insert into rewards.payout_events (payout_id, action, actor_subject, reason, request_id, created_at) values ($1, $2, $3, $4, $5, $6)",
  [payoutId, action, actorSubject, reason, requestId, at]);

type RequestServices = Switches & Pick<Services, "db" | "now" | "payments">;
/** Holds the points for a payout. Asking again with the same key and details gets the payout that is there already. */
export const requestPayout = async (services: RequestServices, customerId: string, request: PayoutRequest, code: string): Promise<PayoutResult> => {
  const { db, now, payments } = services;
  if (request.customerId !== customerId) return refused("payout_other_customer");
  return db.transaction(async (tx) => {
    const customer = await lockActive(tx, customerId);
    if (!customer) return refused("profile_required");
    await lockMember(tx, customerId);
    const earlier = await askedBefore(tx, payments.dataKeys, customerId, request);
    if (earlier) return earlier;
    const at = now();
    const planned = await planPayout(tx, services, at, customerId, request);
    if (!planned.ok) return planned;
    const { plan } = planned;
    const refusal = await useCode(tx, payments.dataKeys, at, customerId, request, plan, code);
    if (refusal) return refusal;
    const { channel, points, fee, amount, recipient: masked } = plan.review;
    const id = uuidv7(at);
    await tx.run(
      `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient)
       values ($1, $2, $3, 'Requested', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [id, customerId, request.key, channel, points, plan.pointsPerAud, fee, amount, request.termsVersion, at, masked.name, masked.account, sealRecipient(payments.dataKeys, id, plan.recipient)]);
    await addEvent(tx, { payoutId: id, action: "Requested", actorSubject: customer.subject, at });
    await addEntry(tx, { customerId, kind: "Reserved", available: -points, reserved: points, payoutId: id, dedupeKey: `payout:${id}:reserved`, createdAt: at });
    await enqueuePayoutMessage(tx, at, customerId, customer.locale, id, "payout-requested-v1");
    return { ok: true, payout: (await payoutOf(tx, customerId, id))! };
  });
};

interface Held { id: string; customerId: string; status: PayoutStatus; points: number }
const held = `id, customer_id as "customerId", status, points`;
/** Ends a payout that was not paid, and gives its points back. The caller has locked the member and the payout, and checked that it may end so. */
const endUnpaid = async (tx: Db, { id, customerId, points }: Held, event: Omit<PayoutEvent, "payoutId"> & { action: "Cancelled" | "Rejected" | "Failed" }) => {
  // Never before what came earlier: this Worker's clock may be behind the one that wrote it.
  const { at } = (await tx.one<{ at: Date }>(
    "update rewards.payouts set status = $2, ended_at = greatest($3, requested_at, claimed_at, unclear_at) where id = $1 returning ended_at as at", [id, event.action, event.at]))!;
  await addEvent(tx, { ...event, payoutId: id, at });
  await addEntry(tx, { customerId, kind: "Released", available: points, reserved: -points, payoutId: id, dedupeKey: `payout:${id}:released`, createdAt: at });
};
const subjectOf = async (tx: Db, customerId: string): Promise<string> =>
  (await tx.one<{ subject: string }>("select subject from consumer.customers where id = $1", [customerId]))!.subject;

/** The customer changes their mind before staff have approved it. Cancelling again changes nothing. */
export const cancelPayout = ({ db, now }: Pick<Services, "db" | "now">, customerId: string, payoutId: string): Promise<PayoutResult> => db.transaction(async (tx) => {
  await lockMember(tx, customerId);
  const payout = await tx.one<Held>(`select ${held} from rewards.payouts where customer_id = $1 and id = $2 for no key update`, [customerId, payoutId]);
  if (!payout) return refused("payout_not_found");
  if (payout.status === "Requested") await endUnpaid(tx, payout, { action: "Cancelled", actorSubject: await subjectOf(tx, customerId), at: now() });
  else if (payout.status !== "Cancelled") return refused("payout_not_cancellable");
  return { ok: true, payout: (await payoutOf(tx, customerId, payoutId))! };
});

/** Before an account is closed: cancels its payout. False when that is being paid, and the account has to stay. The caller has locked the customer. */
export const cancelForClosing = async (tx: Db, at: Date, customerId: string): Promise<boolean> => {
  await lockMember(tx, customerId);
  const payout = await tx.one<Held>(`select ${held} from rewards.payouts where customer_id = $1 and ended_at is null for no key update`, [customerId]);
  if (payout?.status === "Paying") return false;
  if (payout) await endUnpaid(tx, payout, { action: "Cancelled", actorSubject: await subjectOf(tx, customerId), reason: "Account closed", at });
  await tx.run("delete from rewards.payout_codes where customer_id = $1", [customerId]);
  return true;
};

/** What an earlier request with this key got, or null when there was none. */
const askedBefore = async (tx: Db, keys: DataKeys, customerId: string, { key, channel, points, termsVersion, recipient }: PayoutRequest): Promise<PayoutResult | null> => {
  const earlier = await tx.one<{ id: string; channel: Channel; points: number; termsVersion: number; recipient: string | null }>(
    `select id, channel, points, terms_version as "termsVersion", recipient
       from rewards.payouts where customer_id = $1 and request_key = $2`, [customerId, key]);
  if (!earlier) return null;
  const isSame = (sealed: string, { name, account }: Recipient) => {
    const kept = openRecipient(keys, earlier.id, sealed);
    return kept.name === name && kept.account === account;
  };
  const asked = checkRecipient(channel, recipient);
  const isRepeat = earlier.channel === channel && earlier.points === points && earlier.termsVersion === termsVersion && asked !== null
    // Once it is erased, nothing is left to compare.
    && (earlier.recipient === null || isSame(earlier.recipient, asked));
  return isRepeat ? { ok: true, payout: (await payoutOf(tx, customerId, earlier.id))! } : refused("idempotency_conflict");
};
