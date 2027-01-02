import { randomBytes, randomInt } from "node:crypto";
import { codeMinutes } from "../email/messages.ts";
import type { DataKeys, Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { secretsMatch, sha256Hex, uuidv7 } from "../lib/ids.ts";
import type { SendResult } from "../lib/queue.ts";
import { keyedHash, seal, unseal } from "../lib/protect.ts";
import { installDetailsOf, markOf } from "./deliveries.ts";
import { readState, statesOf, wasInstalled } from "./states.ts";

// What installs an eSIM: shown to the customer who bought it, or to one other traveller. That one gets a link by email, and a code at the same address when it is opened.
// So a link that was passed on opens nothing. Neither email has what installs the eSIM.

const minute = 60_000;
const day = 24 * 60 * minute;
const linkLastsMs = 30 * day;
const keyLastsMs = 60 * minute;
const keptAfterMs = 90 * day;
const wrongTriesAllowed = 5;
const codesPerHour = 5;
const codesPerDay = 10;
const linksPerDay = 5;
const purpose = "esim-claim";

export type ClaimMessage = { kind: "Link"; plan: string; url: string } | { kind: "Code"; code: string };
export type SendEsimClaim = (to: string, message: ClaimMessage, locale: string) => Promise<SendResult>;
export interface EsimClaimSettings { /** Where the app opens a claim. What opens it is added after "#", which browsers do not send. */ claimUrl: string; /** Null until an email sender is connected. */ send: SendEsimClaim | null }
type ClaimServices = Pick<Services, "db" | "now" | "esims" | "payments" | "esimClaims" | "allow">;

export type ClaimRefusal = "esim_not_found" | "esim_not_ready" | "esim_refunded" | "esim_installed" | "esim_opened" | "claim_not_sent" | "too_many_claims" | "claim_invalid" | "code_wrong" | "code_expired" | "code_not_sent" | "too_many_codes";
type Result<T> = ({ ok: true } & T) | { ok: false; code: ClaimRefusal };
const refused = (code: ClaimRefusal): { ok: false; code: ClaimRefusal } => ({ ok: false, code });
type Actor = "Customer" | "Recipient" | "System";
const addEvent = (db: Db, unitId: string, type: "ClaimSent" | "ClaimRevoked" | "ClaimConfirmed" | "CodeWrong" | "DetailsShown", actor: Actor, at: Date) =>
  db.run("insert into esim.unit_events (unit_id, type, actor, created_at) values ($1, $2, $3, $4)", [unitId, type, actor, at]);

/** Whether everything that was paid for an eSIM went back, or is on its way. */
export const refundedSql = "(select coalesce(sum(r.value_minor), 0) from esim.refunds r where r.unit_id = u.id and r.status <> 'Failed') >= u.money_minor + u.points_minor";
const findOwn = (db: Db, customerId: string, unitId: string) => db.one<{ isReady: boolean; isRefunded: boolean }>(
  `select exists (select 1 from esim.delivered_esims d where d.unit_id = u.id) as "isReady", ${refundedSql} as "isRefunded"
     from esim.order_units u join esim.orders o on o.id = u.order_id where u.id = $1 and o.customer_id = $2 and o.status = 'Paid'`, [unitId, customerId]);
const problemWith = (unit: { isReady: boolean; isRefunded: boolean } | undefined) => (!unit ? "esim_not_found" : !unit.isReady ? "esim_not_ready" : unit.isRefunded ? "esim_refunded" : null);

export interface Installation { iccid: string; smdpAddress: string; activationCode: string; qr: string; appleUrl: string; androidUrl: string }
async function installationOf(db: Db, keys: DataKeys, unitId: string): Promise<Installation> {
  const { iccid, details } = (await db.one<{ iccid: string; details: string }>("select iccid, protected_details as details from esim.delivered_esims where unit_id = $1", [unitId]))!;
  const { matchingId, smdpAddress: given } = installDetailsOf(keys, unitId, details);
  return { iccid, ...installationFor(given.replace(/^https?:\/\//i, "").replace(/\/+$/, ""), matchingId) };
}
/** Everything that can install an eSIM, from the two parts of its code. */
export function installationFor(smdpAddress: string, matchingId: string): Omit<Installation, "iccid"> {
  const qr = `LPA:1$${smdpAddress}$${matchingId}`;
  // The same addresses as eSIM Go gives for its eSIMs: iOS 17.4 and later, and Android phones that know them.
  const setup = (host: string) => `https://${host}/esim_qrcode_provisioning?carddata=${qr}`;
  return { smdpAddress, activationCode: matchingId, qr, appleUrl: setup("esimsetup.apple.com"), androidUrl: setup("esimsetup.android.com") };
}
export async function showToOwner({ db, now, payments }: ClaimServices, customerId: string, unitId: string): Promise<Result<{ installation: Installation }>> {
  const problem = problemWith(await findOwn(db, customerId, unitId));
  if (problem) return refused(problem);
  await addEvent(db, unitId, "DetailsShown", "Customer", now());
  return { ok: true, installation: await installationOf(db, payments.dataKeys, unitId) };
}

export interface ClaimView { email: string; sentAt: Date; expiresAt: Date; isOpened: boolean }
/** The links that still count, for the customer who sent them. */
export const claimsOf = async (db: Db, keys: DataKeys, unitIds: string[]): Promise<Map<string, ClaimView>> => new Map((await db.query<{ id: string; unitId: string; email: string; sentAt: Date; expiresAt: Date; isOpened: boolean }>(
  `select id, unit_id as "unitId", protected_email as email, sent_at as "sentAt", expires_at as "expiresAt", opened_at is not null as "isOpened" from esim.claims where unit_id = any($1::uuid[]) and revoked_at is null and sent_at is not null`, [unitIds]))
  .map(({ id, unitId, email, ...claim }) => [unitId, { ...claim, email: unseal<string>(keys, purpose, id, email) }]));

const lock = (tx: Db, unitId: string) => tx.one("select unit_id from esim.delivered_esims where unit_id = $1 for update", [unitId]);
const marksOf = (keys: DataKeys, email: string) => keys.filter((key) => key !== undefined).map((key) => keyedHash(key, purpose, email));

/** Whoever has seen what installs it may still use it. A second person would then get nothing for it. */
const isSeenByAnother = async (tx: Db, unitId: string, marks: string[]): Promise<boolean> =>
  await tx.one("select 1 from esim.claims where unit_id = $1 and opened_at is not null and (email_mark is null or email_mark <> all($2::text[]))", [unitId, marks]) !== undefined;

/** Sends one eSIM to another traveller. A link from before stops working once the new one has gone out. */
export async function sendClaim(services: ClaimServices, customerId: string, unitId: string, typed: string, plan: string, locale: string): Promise<Result<object>> {
  const { db, now, payments: { dataKeys }, esimClaims: { send, claimUrl }, allow } = services;
  const email = typed.toLowerCase();
  const problem = problemWith(await findOwn(db, customerId, unitId));
  if (problem) return refused(problem);
  if (!send) return refused("claim_not_sent");
  if (!(await allow("EMAIL_CODE", email))) return refused("too_many_claims");
  await readState(services, unitId);
  const token = randomBytes(32).toString("base64url");
  const made = await db.transaction(async (tx): Promise<Result<{ id: string }>> => {
    await lock(tx, unitId);
    const at = now();
    if (wasInstalled((await statesOf(tx, [unitId])).get(unitId))) return refused("esim_installed");
    if (await isSeenByAnother(tx, unitId, marksOf(dataKeys, email))) return refused("esim_opened");
    const { count } = (await tx.one<{ count: number }>("select count(*) as count from esim.claims where unit_id = $1 and created_at > $2", [unitId, new Date(at.getTime() - day)]))!;
    if (count >= linksPerDay) return refused("too_many_claims");
    const id = uuidv7(at);
    await tx.run("insert into esim.claims (id, unit_id, protected_email, email_mark, locale, token_hash, created_at, expires_at, key_mark) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [id, unitId, seal(dataKeys[0], purpose, id, email), keyedHash(dataKeys[0], purpose, email), locale, sha256Hex(token), at, new Date(at.getTime() + linkLastsMs), markOf(dataKeys[0])]);
    return { ok: true, id };
  });
  if (!made.ok) return made;
  const isSent = await send(email, { kind: "Link", plan, url: `${claimUrl}#${token}` }, locale).then(({ sent }) => sent, () => false);
  return db.transaction(async (tx): Promise<Result<object>> => {
    await lock(tx, unitId);
    const at = now();
    const drop = () => tx.run("update esim.claims set revoked_at = coalesce(revoked_at, $2) where id = $1", [made.id, at]);
    if (!isSent) {
      await drop();
      return refused("claim_not_sent");
    }
    // The one from before may have been opened while the email was on its way.
    if (await isSeenByAnother(tx, unitId, marksOf(dataKeys, email))) {
      await drop();
      return refused("esim_opened");
    }
    await addEvent(tx, unitId, "ClaimSent", "Customer", at);
    // It was taken back meanwhile, or a later one has gone out already.
    if (!(await tx.one("select 1 from esim.claims c where c.id = $1 and c.revoked_at is null and not exists (select 1 from esim.claims l where l.unit_id = c.unit_id and l.sent_at is not null and l.number > c.number)", [made.id]))) {
      await drop();
      return { ok: true };
    }
    await tx.run("update esim.claims set revoked_at = $2 where unit_id = $1 and revoked_at is null and sent_at is not null", [unitId, at]);
    await tx.run("update esim.claims set sent_at = $2 where id = $1", [made.id, at]);
    return { ok: true };
  });
}
/** The link stops working, and whoever has it open sees nothing more. */
export async function revokeClaim({ db, now }: ClaimServices, customerId: string, unitId: string): Promise<Result<object>> {
  if (!(await findOwn(db, customerId, unitId))) return refused("esim_not_found");
  await db.transaction(async (tx) => {
    await lock(tx, unitId);
    if (await tx.run("update esim.claims set revoked_at = $2 where unit_id = $1 and revoked_at is null", [unitId, now()]) > 0) await addEvent(tx, unitId, "ClaimRevoked", "Customer", now());
  });
  return { ok: true };
}

interface Claim { id: string; unitId: string; email: string; locale: string; expiresAt: Date; codeHash: string | null; codeExpiresAt: Date | null; wrongTries: number; keyHash: string | null; keyExpiresAt: Date | null; isRefunded: boolean }
async function findClaim(db: Db, keys: DataKeys, at: Date, token: string): Promise<Claim | null> {
  const found = await db.one<Claim>(
    `select c.id, c.unit_id as "unitId", c.protected_email as email, c.locale, c.expires_at as "expiresAt", c.code_hash as "codeHash", c.code_expires_at as "codeExpiresAt", c.wrong_tries as "wrongTries",
            c.key_hash as "keyHash", c.key_expires_at as "keyExpiresAt", ${refundedSql} as "isRefunded"
       from esim.claims c join esim.order_units u on u.id = c.unit_id where c.token_hash = $1 and c.revoked_at is null and c.sent_at is not null and c.expires_at > $2`, [sha256Hex(token), at]);
  // One that expired, was revoked or never was all look the same.
  return !found || found.isRefunded ? null : { ...found, email: unseal<string>(keys, purpose, found.id, found.email) };
}
const masked = (email: string): string => email.replace(/^(.).*(?=@)/, "$1•••");

/** Before a code is typed, a link only says where the code goes. */
export async function openClaim({ db, now, payments: { dataKeys } }: ClaimServices, token: string): Promise<Result<{ email: string; expiresAt: Date; hasCode: boolean }>> {
  const at = now();
  const claim = await findClaim(db, dataKeys, at, token);
  // A phone may load the page again when its owner comes back from their email.
  return claim ? { ok: true, email: masked(claim.email), expiresAt: claim.expiresAt, hasCode: claim.codeExpiresAt !== null && claim.codeExpiresAt > at } : refused("claim_invalid");
}
const hashCode = (key: string, id: string, code: string) => keyedHash(key, "esim-claim-code", `${id}:${code}`);
export async function sendClaimCode({ db, now, payments: { dataKeys }, esimClaims: { send }, allow }: ClaimServices, token: string): Promise<Result<object>> {
  const claim = await findClaim(db, dataKeys, now(), token);
  if (!claim) return refused("claim_invalid");
  if (!send) return refused("code_not_sent");
  if (!(await allow("EMAIL_CODE", claim.email))) return refused("too_many_codes");
  const code = String(randomInt(100_000_000)).padStart(8, "0");
  const isAllowed = await db.transaction(async (tx) => {
    await tx.one("select id from esim.claims where id = $1 for update", [claim.id]);
    const at = now();
    const { hour, day: today } = (await tx.one<{ hour: number; day: number }>(
      "select count(*) filter (where sent_at > $2) as hour, count(*) as day from esim.claim_codes_sent where claim_id = $1 and sent_at > $3", [claim.id, new Date(at.getTime() - 60 * minute), new Date(at.getTime() - day)]))!;
    if (hour >= codesPerHour || today >= codesPerDay) return false;
    await tx.run("insert into esim.claim_codes_sent (claim_id, sent_at) values ($1, $2)", [claim.id, at]);
    return await tx.run("update esim.claims set code_hash = $2, code_expires_at = $3, wrong_tries = 0 where id = $1 and revoked_at is null", [claim.id, hashCode(dataKeys[0], claim.id, code), new Date(at.getTime() + codeMinutes * minute)]) > 0;
  });
  if (!isAllowed) return refused("too_many_codes");
  return await send(claim.email, { kind: "Code", code }, claim.locale).then(({ sent }) => sent, () => false) ? { ok: true } : refused("code_not_sent");
}
/** The right code gives a key that shows this eSIM for an hour. */
export async function confirmClaim({ db, now, payments: { dataKeys } }: ClaimServices, token: string, code: string): Promise<Result<{ key: string; expiresAt: Date }>> {
  const claim = await findClaim(db, dataKeys, now(), token);
  if (!claim) return refused("claim_invalid");
  return db.transaction(async (tx) => {
    await tx.one("select id from esim.claims where id = $1 for update", [claim.id]);
    const at = now();
    const latest = await findClaim(tx, dataKeys, at, token);
    if (!latest) return refused("claim_invalid");
    const { codeHash, codeExpiresAt, wrongTries } = latest;
    if (!codeHash || codeExpiresAt! <= at || wrongTries >= wrongTriesAllowed) return refused("code_expired");
    if (!dataKeys.some((key) => key && secretsMatch(codeHash, hashCode(key, claim.id, code)))) {
      await tx.run("update esim.claims set wrong_tries = wrong_tries + 1 where id = $1", [claim.id]);
      await addEvent(tx, claim.unitId, "CodeWrong", "Recipient", at);
      return refused(wrongTries + 1 >= wrongTriesAllowed ? "code_expired" : "code_wrong");
    }
    const key = randomBytes(32).toString("base64url");
    const expiresAt = new Date(at.getTime() + keyLastsMs);
    await tx.run("update esim.claims set code_hash = null, code_expires_at = null, key_hash = $2, key_expires_at = $3 where id = $1", [claim.id, sha256Hex(key), expiresAt]);
    await addEvent(tx, claim.unitId, "ClaimConfirmed", "Recipient", at);
    return { ok: true, key, expiresAt };
  });
}
/** Shows the eSIM to whoever has the link and the key. */
export async function showToRecipient(services: ClaimServices, token: string, key: string): Promise<Result<{ unitId: string; installation: Installation }>> {
  const { db, now, payments: { dataKeys } } = services;
  const claim = await findClaim(db, dataKeys, now(), token);
  if (!claim) return refused("claim_invalid");
  await readState(services, claim.unitId);
  return db.transaction(async (tx) => {
    // The link may be taken back at this very moment.
    await lock(tx, claim.unitId);
    const at = now();
    const latest = await findClaim(tx, dataKeys, at, token);
    if (!latest) return refused("claim_invalid");
    if (!latest.keyHash || latest.keyExpiresAt! <= at || !secretsMatch(latest.keyHash, sha256Hex(key))) return refused("code_expired");
    await tx.run("update esim.claims set opened_at = coalesce(opened_at, $2) where id = $1", [claim.id, at]);
    await addEvent(tx, claim.unitId, "DetailsShown", "Recipient", at);
    return { ok: true, unitId: claim.unitId, installation: await installationOf(tx, dataKeys, claim.unitId) };
  });
}
/** Addresses of travellers are not kept for longer than they are of use. That somebody has seen an eSIM stays known. */
export async function forgetClaims(services: Pick<Services, "db" | "now" | "payments">): Promise<void> {
  const { db, now } = services;
  const before = new Date(now().getTime() - keptAfterMs);
  await db.run("delete from esim.claims where expires_at < $1 and protected_email is not null and opened_at is null", [before]);
  await db.run("update esim.claims set protected_email = null, email_mark = null, key_mark = null, revoked_at = coalesce(revoked_at, $2) where expires_at < $1 and protected_email is not null", [before, now()]);
  await sealAgain(services);
}
/** Encrypts with the newest key what an older one still protects, so that the older one can go. */
async function sealAgain({ db, payments: { dataKeys } }: Pick<Services, "db" | "payments">): Promise<void> {
  const mark = markOf(dataKeys[0]);
  for (const { id, sealed } of await db.query<{ id: string; sealed: string }>("select id, protected_email as sealed from esim.claims where protected_email is not null and key_mark <> $1 limit 500", [mark])) {
    try {
      const email = unseal<string>(dataKeys, purpose, id, sealed);
      await db.run("update esim.claims set protected_email = $2, email_mark = $3, key_mark = $4 where id = $1 and protected_email = $5", [id, seal(dataKeys[0], purpose, id, email), keyedHash(dataKeys[0], purpose, email), mark, sealed]);
    } catch {
      console.error(JSON.stringify({ message: "an eSIM link cannot be opened with the keys that are set", claimId: id }));
    }
  }
}
