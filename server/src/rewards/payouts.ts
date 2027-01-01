import { randomInt } from "node:crypto";
import { enqueuePayoutMessage, type PayoutTemplate } from "../booking/customer-messages.ts";
import { codeMinutes } from "../email/messages.ts";
import type { DataKeys, Services } from "../lib/api.ts";
import { isDate, localTime } from "../lib/dates.ts";
import { causeOf, type Db, withoutDetail } from "../lib/db.ts";
import { isUuid, secretsMatch, uuidv7 } from "../lib/ids.ts";
import { fromCents, hasCents, toCents } from "../lib/money.ts";
import { keyedHash, seal, unseal } from "../lib/protect.ts";
import type { SendResult } from "../lib/queue.ts";
import { addPoints } from "./exact.ts";
import { addEntry, balanceOf, goingBack } from "./ledger.ts";
import { isClosed, lockMember } from "./members.ts";
import { checkRecipient, type MaskedRecipient, maskRecipient, type Recipient } from "./payout-recipient.ts";
import { type Channel, channelsAt } from "./payout-settings.ts";
import { payoutFor } from "./points.ts";
import { currentTerms, pointValueAt, textProblem } from "./settings.ts";

// A customer asks for points as cash, and staff review it, pay it and record the result. Nothing here moves money: staff pay outside this system.
// Every change locks the customer when it needs them active, then the member, then the payout.

export type PayoutStatus = "Requested" | "Approved" | "Paying" | "Paid" | "Cancelled" | "Rejected" | "Failed";
/** Its points are held until it ends. */
export const openStatuses: readonly PayoutStatus[] = ["Requested", "Approved", "Paying"];
export const endedStatuses: readonly PayoutStatus[] = ["Paid", "Cancelled", "Rejected", "Failed"];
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
const day = 24 * hour;
/** Binds a code to the customer and to every detail they confirm with it. */
const hashCode = (key: string, customerId: string, { channel, points, termsVersion }: PayoutDetails, { name, account }: Recipient, code: string): string =>
  keyedHash(key, "payout-code", JSON.stringify([customerId, channel, points, termsVersion, name, account, code]));

/** Makes closing the account wait. Undefined when it is closed. Lock the customer before the member, as closing does. */
export const lockActive = (tx: Db, customerId: string) => tx.one<{ subject: string; locale: string }>(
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
      [customer.id, new Date(at.getTime() - hour), new Date(at.getTime() - day)]))!;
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

/** Deletes codes that no longer work, and the notes of those sent that no longer count. What is in use elsewhere waits for the next run. */
export const forgetCodes = async ({ db, now }: Pick<Services, "db" | "now">): Promise<void> => {
  const at = now();
  const forget = (table: string, isOld: string, before: Date) => db.run(
    `delete from rewards.${table} where ctid = any(array(select ctid from rewards.${table} where ${isOld} <= $1 limit 1000 for update skip locked))`, [before]);
  await forget("payout_codes", "expires_at", at);
  await forget("payout_code_sends", "sent_at", new Date(at.getTime() - day));
};

export type PayoutAction =
  | "Requested" | "Cancelled" | "Approved" | "Rejected" | "Claimed" | "TakenOver" | "MarkedUnclear" | "Paid" | "Failed" | "Corrected" | "RecipientViewed" | "RecipientErased";
interface PayoutEvent { payoutId: string; action: PayoutAction; actorSubject: string | null; reason?: string | null; requestId?: string | null; /** What a correction took back. */ settled?: Settled | null; at: Date }
interface Settled { reference: string; paidOn: string }
/** Returns the event's ID. */
export const addEvent = async (tx: Db, { payoutId, action, actorSubject, reason = null, requestId = null, settled = null, at }: PayoutEvent): Promise<number> => (await tx.one<{ id: number }>(
  `insert into rewards.payout_events (payout_id, action, actor_subject, reason, request_id, settled_reference, settled_on, created_at)
   values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
  [payoutId, action, actorSubject, reason, requestId, settled?.reference ?? null, settled?.paidOn ?? null, at]))!.id;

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

/** The newest event of payout `p`. It changes with every step, and not when somebody only looks at the recipient. */
export const versionSql = "(select max(e.id) from rewards.payout_events e where e.payout_id = p.id and e.action not in ('RecipientViewed', 'RecipientErased'))";
interface Held {
  id: string; customerId: string; status: PayoutStatus; points: number; amount: number; recipient: string | null;
  claimedBy: string | null; claimedAt: Date | null; unclearAt: Date | null;
  /** While it is recorded as paid. */
  settled: Settled | null;
  /** Of the customer. */
  subject: string; locale: string;
  /** The latest time that is saved for it. */
  lastAt: Date;
  version: number;
}
/** Reads a payout and makes other changes to it wait. Lock the member first, in a statement of its own, so that this reads what the one before left. */
const lockPayout = (tx: Db, where: string, values: unknown[]) => tx.one<Held>(
  `select p.id, p.customer_id as "customerId", p.status, p.points, p.amount, p.recipient, p.claimed_by as "claimedBy", p.claimed_at as "claimedAt", p.unclear_at as "unclearAt",
          case when p.settled_reference is not null then json_build_object('reference', p.settled_reference, 'paidOn', p.settled_on) end as settled,
          c.subject, c.preferred_locale as locale,
          greatest(p.requested_at, p.claimed_at, p.unclear_at, (select max(e.created_at) from rewards.payout_events e where e.payout_id = p.id)) as "lastAt", ${versionSql} as version
     from rewards.payouts p join consumer.customers c on c.id = p.customer_id where ${where} for no key update of p`, values);
/** Locks the member whose payout it is. False when there is no such payout. */
export const lockOwner = async (tx: Db, payoutId: string): Promise<boolean> => {
  const owner = await tx.one<{ customerId: string }>(`select customer_id as "customerId" from rewards.payouts where id = $1`, [payoutId]);
  return owner !== undefined && await lockMember(tx, owner.customerId);
};
/** Never before what came earlier: this Worker's clock may be behind the one that wrote it. */
const timeFor = ({ lastAt }: Held, now: Date): Date => (now < lastAt ? lastAt : now);

/** Takes the held points out, or gives them back. */
const settle = async (tx: Db, { id, customerId, points }: Held, kind: "Released" | "Redeemed", at: Date) => {
  const entry = await addEntry(tx, {
    customerId, kind, available: kind === "Released" ? points : 0, reserved: -points, payoutId: id, dedupeKey: `payout:${id}:${kind.toLowerCase()}`, createdAt: at,
  });
  if (entry === null) throw new Error(`points of payout ${id} were settled before it ended`);
};
const forfeitKey = (id: string) => `payout:${id}:forfeited`;
/** Whether a closed account lost the points as the payout ended. */
export const isForfeited = async (db: Db, id: string): Promise<boolean> => await db.one("select 1 from rewards.entries where dedupe_key = $1", [forfeitKey(id)]) !== undefined;
/** Ends a payout that was not paid, and gives its points back. A closed account loses them at once. The caller has locked the member and the payout, and checked that it may end so. */
const endUnpaid = async (tx: Db, payout: Held, status: "Cancelled" | "Rejected" | "Failed", at: Date) => {
  await tx.run("update rewards.payouts set status = $2, ended_at = $3 where id = $1", [payout.id, status, at]);
  await settle(tx, payout, "Released", at);
  if (await isClosed(tx, payout.customerId)) {
    await addEntry(tx, { customerId: payout.customerId, kind: "Forfeited", available: -payout.points, reason: "Account closed", dedupeKey: forfeitKey(payout.id), createdAt: at });
  }
};
const cancel = async (tx: Db, payout: Held, now: Date, reason?: string) => {
  const at = timeFor(payout, now);
  await endUnpaid(tx, payout, "Cancelled", at);
  await addEvent(tx, { payoutId: payout.id, action: "Cancelled", actorSubject: payout.subject, reason, at });
};

/** The customer changes their mind before staff have approved it. Cancelling again changes nothing. */
export const cancelPayout = ({ db, now }: Pick<Services, "db" | "now">, customerId: string, payoutId: string): Promise<PayoutResult> => db.transaction(async (tx) => {
  await lockMember(tx, customerId);
  const payout = await lockPayout(tx, "p.customer_id = $1 and p.id = $2", [customerId, payoutId]);
  if (!payout) return refused("payout_not_found");
  if (payout.status === "Requested") await cancel(tx, payout, now());
  else if (payout.status !== "Cancelled") return refused("payout_not_cancellable");
  return { ok: true, payout: (await payoutOf(tx, customerId, payoutId))! };
});

/** Before an account is closed: locks the member and cancels the payout. False when that is being paid, and the account has to stay. The caller has locked the customer. */
export const cancelForClosing = async (tx: Db, at: Date, customerId: string): Promise<boolean> => {
  await lockMember(tx, customerId);
  const payout = await lockPayout(tx, "p.customer_id = $1 and p.ended_at is null", [customerId]);
  if (payout?.status === "Paying") return false;
  if (payout) await cancel(tx, payout, at, "Account closed");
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

export type StaffRefused = { ok: false; code: string };
/** The ID is that of the event, and the same when a request is sent again. */
export type StaffResult = { ok: true; id: number } | StaffRefused;
type StaffServices = Pick<Services, "db" | "now">;
const denied = (code: string): StaffRefused => ({ ok: false, code });

/** What a request ID did before. */
interface Earlier {
  id: number; payoutId: string; action: PayoutAction; actorSubject: string; reason: string | null;
  /** How the payout was until then. */
  wasApproved: boolean; claimedBy: string | null;
  reference: string | null; amount: number | null; paidOn: string | null;
}
const earlierWith = (tx: Db, requestId: string) => tx.one<Earlier>(
  `select e.id, e.payout_id as "payoutId", e.action, e.actor_subject as "actorSubject", e.reason,
          exists (select 1 from rewards.payout_events a where a.payout_id = e.payout_id and a.id < e.id and a.action = 'Approved') as "wasApproved",
          (select c.actor_subject from rewards.payout_events c where c.payout_id = e.payout_id and c.id < e.id and c.action in ('Claimed', 'TakenOver') order by c.id desc limit 1) as "claimedBy",
          coalesce(p.settled_reference, x.settled_reference) as reference, case when p.settled_amount is not null or x.id is not null then p.amount end as amount, coalesce(p.settled_on, x.settled_on) as "paidOn"
     from rewards.payout_events e join rewards.payouts p on p.id = e.payout_id left join rewards.payout_events x on x.payout_id = p.id and x.action = 'Corrected' where e.request_id = $1`, [requestId]);

interface Step {
  action: PayoutAction;
  /** The status that staff saw. */
  from: PayoutStatus;
  /** Typed by staff. Steps without one do not need it. */
  reason?: string | undefined;
  /** Only for whoever claimed it. */
  isClaimers?: boolean;
  /** Of the payout that staff saw. Without one, any step since then is let pass that its other checks allow. */
  version?: number | undefined;
  /** Sent again, it is done again. */
  isRepeated?: boolean;
  /** Compares what the event does not say with what was asked for before. */
  isSame?: (earlier: Earlier) => boolean;
  /** Why it cannot be done as things stand. */
  problem?: (tx: Db, payout: Held, at: Date) => string | null | Promise<string | null>;
  change: (tx: Db, payout: Held, at: Date) => unknown;
}
/** One step of staff, with its event, in one transaction. A request ID makes one change: sending it again gets the first answer, also after later steps. */
const take = async ({ db, now }: StaffServices, staffSubject: string, payoutId: string, requestId: string, step: Step): Promise<StaffResult> => {
  if (!isUuid(requestId)) return denied("rewards_request_invalid");
  if (!isUuid(payoutId)) return denied("payout_not_found");
  const { action, from } = step;
  const problem = step.reason === undefined ? null : textProblem("reason", step.reason, 500);
  if (problem) return denied(problem);
  const reason = step.reason?.trim() ?? null;
  const attempt = () => db.transaction(async (tx): Promise<StaffResult> => {
    if (!(await lockOwner(tx, payoutId))) return denied("payout_not_found");
    const payout = (await lockPayout(tx, "p.id = $1", [payoutId]))!;
    const earlier = await earlierWith(tx, requestId);
    if (earlier) {
      const isSame = earlier.payoutId === payout.id && earlier.action === action && earlier.actorSubject === staffSubject && earlier.reason === reason && (step.isSame?.(earlier) ?? true);
      if (!isSame) return denied("rewards_request_reused");
      if (!step.isRepeated) return { ok: true, id: earlier.id };
    }
    if (payout.subject === staffSubject) return denied("payout_own");
    if (payout.status !== from) return denied("payout_status_changed");
    if (step.isClaimers && payout.claimedBy !== staffSubject) return denied("payout_claimed_by_other");
    if (step.version !== undefined && payout.version !== step.version) return denied("payout_status_changed");
    const at = timeFor(payout, now());
    const code = await step.problem?.(tx, payout, at);
    if (code) return denied(code);
    await step.change(tx, payout, at);
    return { ok: true, id: await addEvent(tx, {
      payoutId: payout.id, action, actorSubject: staffSubject, reason, requestId: earlier ? null : requestId, settled: action === "Corrected" ? payout.settled : null, at,
    }) };
  });
  return attempt().catch((error: unknown) => {
    const { constraint } = causeOf(error);
    if (constraint === "payouts_reference_idx") return denied("payout_reference_used");
    // The same request for another payout, whose row is another lock, came first.
    if (constraint === "payout_events_request_id_key") return attempt();
    throw error;
  }).catch(withoutDetail);
};

/** Points that are about to go back count as gone, because a payout cannot be undone. */
const belowZero = async (tx: Db, { customerId }: Held) =>
  (addPoints((await balanceOf(tx, customerId)).available, -await goingBack(tx, customerId)) < 0 ? "payout_balance_below_zero" : null);
const tell = (tx: Db, { id, customerId, locale }: Held, at: Date, template: PayoutTemplate) => enqueuePayoutMessage(tx, at, customerId, locale, id, template);

export const approve = (services: StaffServices, staffSubject: string, payoutId: string, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    version, action: "Approved", from: "Requested", problem: belowZero, change: (tx, { id }) => tx.run("update rewards.payouts set status = 'Approved' where id = $1", [id]),
  });

export interface Rejection {
  /** The status that staff saw. */
  seen: "Requested" | "Approved";
  reason: string;
}
export const reject = (services: StaffServices, staffSubject: string, payoutId: string, { seen, reason }: Rejection, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    version, action: "Rejected", from: seen, reason, isSame: ({ wasApproved }) => wasApproved === (seen === "Approved"),
    change: async (tx, payout, at) => {
      await endUnpaid(tx, payout, "Rejected", at);
      await tell(tx, payout, at, "payout-rejected-v1");
    },
  });

/** One person says that they will pay it now. From here on money may have left. */
export const claim = (services: StaffServices, staffSubject: string, payoutId: string, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    version, action: "Claimed", from: "Approved", problem: belowZero,
    change: (tx, { id }, at) => tx.run("update rewards.payouts set status = 'Paying', claimed_by = $2, claimed_at = $3 where id = $1", [id, staffSubject, at]),
  });

export interface TakeOver {
  /** Who had claimed it when staff looked, so that two who take over do not both think it is theirs. */
  from: string;
  reason: string;
}
/** Somebody else goes on with it. When it was first claimed, and whether it is unclear, stay. */
export const takeOver = (services: StaffServices, staffSubject: string, payoutId: string, { from, reason }: TakeOver, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    version, action: "TakenOver", from: "Paying", reason, isSame: ({ claimedBy }) => claimedBy === from,
    problem: (_, { claimedBy }) => (claimedBy === staffSubject ? "payout_claimed_by_you" : claimedBy !== from ? "payout_claimer_changed" : null),
    change: (tx, { id }) => tx.run("update rewards.payouts set claimed_by = $2 where id = $1", [id, staffSubject]),
  });

/** Nobody knows whether money left. Only recording the result ends that. */
export const markUnclear = (services: StaffServices, staffSubject: string, payoutId: string, reason: string, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    version, action: "MarkedUnclear", from: "Paying", reason, isClaimers: true, problem: (_, { unclearAt }) => (unclearAt ? "payout_already_unclear" : null),
    change: (tx, { id }, at) => tx.run("update rewards.payouts set unclear_at = $2 where id = $1", [id, at]),
  });

export interface Settlement {
  /** The provider's own. It is saved without spaces and a leading "#". */
  reference: string;
  /** In AUD, as staff typed it. */
  amount: number;
  /** The day in Sydney, such as "2027-01-10". */
  paidOn: string;
  /** For the history. Empty for none. */
  note?: string;
}
/** A payment reference as it is saved, or what is wrong with it. */
export const readReference = (typed: string): { ok: true; reference: string } | StaffRefused => {
  // Letters that look alike, or cannot be seen, would let one reference pass for two. So would spaces and the "#" that some people copy too.
  if (!/^[ -~]*$/.test(typed)) return denied("payout_reference_invalid");
  const reference = typed.replaceAll(" ", "").replace(/^#/, "");
  return !reference ? denied("payout_reference_required") : reference.length > 100 ? denied("payout_reference_invalid") : { ok: true, reference };
};
const sydneyDay = (at: Date): string => localTime(at, "Australia/Sydney")!.slice(0, 10);
/** What is wrong with the amount or the date. The staff pages ask the same before a preview. */
export const settlementProblem = (payout: Pick<Held, "amount" | "claimedAt">, { amount, paidOn }: Pick<Settlement, "amount" | "paidOn">, at: Date): string | null =>
  (amount !== payout.amount ? "payout_amount_wrong" : !isDate(paidOn) ? "payout_date_invalid"
    : paidOn < sydneyDay(payout.claimedAt!) ? "payout_date_before_claim" : paidOn > sydneyDay(at) ? "payout_date_in_future" : null);
/** Staff saw at the provider that it was paid. Takes the points out for good. */
export const recordPaid = async (services: StaffServices, staffSubject: string, payoutId: string, { amount, paidOn, note, ...typed }: Settlement, requestId: string, version?: number): Promise<StaffResult> => {
  const read = readReference(typed.reference);
  if (!read.ok) return read;
  const { reference } = read;
  return take(services, staffSubject, payoutId, requestId, {
    version, action: "Paid", from: "Paying", isClaimers: true, reason: note?.trim() || undefined,
    isSame: (earlier) => earlier.reference === reference && earlier.amount === amount && earlier.paidOn === paidOn,
    problem: (_, payout, at) => settlementProblem(payout, { amount, paidOn }, at),
    change: async (tx, payout, at) => {
      await tx.run("update rewards.payouts set status = 'Paid', ended_at = $2, settled_reference = $3, settled_amount = $4, settled_on = $5 where id = $1", [payout.id, at, reference, amount, paidOn]);
      await settle(tx, payout, "Redeemed", at);
      await tell(tx, payout, at, "payout-paid-v1");
    },
  });
};

/** Staff are sure that no money left. Gives the points back, whatever else happened. */
export const recordFailed = (services: StaffServices, staffSubject: string, payoutId: string, reason: string, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    version, action: "Failed", from: "Paying", reason, isClaimers: true,
    change: async (tx, payout, at) => {
      await endUnpaid(tx, payout, "Failed", at);
      await tell(tx, payout, at, "payout-failed-v1");
    },
  });

/**
 * It was recorded as paid, and this customer got nothing: the payment was for another payout, or came back. Keeps what was recorded with the event,
 * frees the reference, and gives the points back. Any payout officer can do it, because who recorded it may be away.
 */
export const correctPaid = (services: StaffServices, staffSubject: string, payoutId: string, reason: string, requestId: string, version?: number): Promise<StaffResult> =>
  take(services, staffSubject, payoutId, requestId, {
    // Points given back to a closed account are lost at once, and then the customer would have neither.
    version, action: "Corrected", from: "Paid", reason, problem: async (tx, { customerId }) => (await isClosed(tx, customerId) ? "payout_account_closed" : null),
    change: async (tx, payout, at) => {
      await tx.run("update rewards.payouts set status = 'Failed', settled_reference = null, settled_amount = null, settled_on = null where id = $1", [payout.id]);
      await addEntry(tx, { customerId: payout.customerId, kind: "Returned", available: payout.points, payoutId: payout.id, dedupeKey: `payout:${payout.id}:returned`, createdAt: at });
      await tell(tx, payout, at, "payout-failed-v1");
    },
  });

/** The recipient in full, once it is saved that they were seen. Asking again is another view, also with the same request ID. */
export const revealRecipient = async (
  services: StaffServices & Pick<Services, "payments">, staffSubject: string, payoutId: string, requestId: string,
): Promise<{ ok: true; recipient: Recipient } | StaffRefused> => {
  let recipient: Recipient;
  const seen = await take(services, staffSubject, payoutId, requestId, {
    action: "RecipientViewed", from: "Paying", isClaimers: true, isRepeated: true,
    problem: (_, payout) => {
      try {
        recipient = openRecipient(services.payments.dataKeys, payout.id, payout.recipient!);
        return null;
      } catch {
        // The key that sealed it is gone.
        console.error(JSON.stringify({ message: "payout recipient could not be opened", payoutId: payout.id }));
        return "payout_recipient_sealed";
      }
    },
    change: () => {},
  });
  return seen.ok ? { ok: true, recipient: recipient! } : seen;
};

/** Erases the recipient of a payout that ended, and all of the masked form but its kind. Returns how many it erased. The caller has locked the owner. */
export const eraseRecipient = async (tx: Db, now: Date, payoutId: string): Promise<number> => {
  const payout = await lockPayout(tx, "p.id = $1 and p.recipient is not null", [payoutId]);
  if (!payout) return 0;
  const at = timeFor(payout, now);
  await addEvent(tx, { payoutId: payout.id, action: "RecipientErased", actorSubject: null, at });
  return tx.run(
    `update rewards.payouts set recipient = null, recipient_erased_at = $2, masked_name = '•••', masked_account = rewards.recipient_kind(masked_account)
      where id = $1`, [payout.id, at]);
};

export interface ReportFilter {
  /** Null for any. */
  channel: Channel | null;
  status: PayoutStatus | null;
  /** Days in Sydney, both included, such as "2027-01-10": on which `Paid` ones were paid, and others were asked for. Null for no limit. */
  from: string | null;
  to: string | null;
}
export interface ReportSum { count: number; points: number; fee: number; amount: number }
export interface PayoutReport {
  lines: (ReportSum & { channel: Channel; status: PayoutStatus })[];
  /** Of the lines, what has not ended: its points are still held. */
  held: ReportSum;
}
export const addUp = (some: readonly ReportSum[]): ReportSum => {
  const add = (part: (line: ReportSum) => number) => some.reduce((sum, line) => sum + part(line), 0);
  const sum = { count: add(({ count }) => count), points: add(({ points }) => points), fee: fromCents(add(({ fee }) => toCents(fee))), amount: fromCents(add(({ amount }) => toCents(amount))) };
  if (![sum.points, toCents(sum.fee), toCents(sum.amount)].every(Number.isSafeInteger)) throw new RangeError("not an exact sum");
  return sum;
};
/** Payouts added up by channel and status. */
export const payoutReport = async (db: Db, { channel, status, from, to }: ReportFilter): Promise<PayoutReport> => {
  const lines = await db.query<PayoutReport["lines"][number]>(
    `select channel, status, count(*) as count, sum(points) as points, sum(fee) as fee, sum(amount) as amount
       from (select *, coalesce(settled_on, (requested_at at time zone 'Australia/Sydney')::date) as day from rewards.payouts) p
      where ($1::text is null or channel = $1) and ($2::text is null or status = $2)
        and ($3::date is null or day >= $3) and ($4::date is null or day <= $4)
      group by channel, status order by channel, array_position($5::text[], status::text)`, [channel, status, from, to, [...openStatuses, ...endedStatuses]]);
  return { lines, held: addUp(lines.filter((line) => openStatuses.includes(line.status))) };
};
