import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { currentTerms, isRunningAt, type Terms } from "./settings.ts";

export type JoinResult = { ok: true } | { ok: false; code: "rewards_off" | "profile_required" | "rewards_not_running" | "rewards_terms_changed" };
const refused = <C extends string>(code: C) => ({ ok: false, code }) as const;

/** Makes other changes to this customer's membership and points wait until the transaction ends. False when they never joined. */
export const lockMember = async (tx: Db, customerId: string): Promise<boolean> =>
  await tx.one("select 1 from rewards.members where customer_id = $1 for no key update", [customerId]) !== undefined;

/** Once it is, nothing changes the points. Lock the member first to act on it. */
export const isClosed = async (db: Db, customerId: string): Promise<boolean> =>
  await db.one("select 1 from consumer.customers where id = $1 and status = 'Closed'", [customerId]) !== undefined;

const newestEvent = (db: Db, customerId: string) => db.one<{ action: string; at: Date }>(
  "select action, created_at as at from rewards.membership_events where customer_id = $1 order by created_at desc limit 1", [customerId]);

/** The latest join, or null when not a member now. */
export const joinedAtOf = async (db: Db, customerId: string): Promise<Date | null> => {
  const newest = await newestEvent(db, customerId);
  return newest?.action === "Joined" ? newest.at : null;
};

/** The answer for a moment just past may still change: a commit or a clock can lag. Ask some minutes later when it has to be final. */
export const wasMemberAt = async (db: Db, customerId: string, at: Date): Promise<boolean> => (await db.one<{ action: string }>(
  "select action from rewards.membership_events where customer_id = $1 and created_at <= $2 order by created_at desc limit 1", [customerId, at]))?.action === "Joined";

/** The newest terms that each of these members has accepted, on joining or with a payout since. Nobody who is not a member now is in it. */
export const acceptedTermsOf = async (db: Db, customerIds: string[]): Promise<Map<string, number>> => new Map((await db.query<{ id: string; version: number }>(
  `select e.customer_id as id,
          greatest(e.terms_version, (select max(p.terms_version) from rewards.payouts p where p.customer_id = e.customer_id and p.requested_at >= e.created_at)) as version
     from (select distinct on (customer_id) * from rewards.membership_events where customer_id = any($1::uuid[]) order by customer_id, created_at desc) e
    where e.action = 'Joined'`, [customerIds])).map(({ id, version }) => [id, version]));

/** Always after the last event: this Worker's clock may be behind the one that added it. */
const timeAfter = (now: () => Date, last: Date | undefined): Date => new Date(Math.max(now().getTime(), last ? last.getTime() + 1 : 0));

const addEvent = (tx: Db, customerId: string, action: "Joined" | "Left", termsVersion: number | null, at: Date) => tx.run(
  "insert into rewards.membership_events (customer_id, action, terms_version, created_at) values ($1, $2, $3, $4)", [customerId, action, termsVersion, at]);

/** Whether anybody could join at that moment, and the terms they would agree to. */
export const openingAt = async (db: Db, at: Date): Promise<{ isRunning: boolean; terms: Terms | null; isOpen: boolean }> => {
  const [isRunning, terms] = [await isRunningAt(db, at), await currentTerms(db)];
  return { isRunning, terms, isOpen: isRunning && terms !== null };
};

/** Joins under the terms the customer has read. Changes nothing for a member. */
export const join = async (
  { db, now, rewardsEnabled }: Pick<Services, "db" | "now" | "rewardsEnabled">, customerId: string, termsVersion: number,
): Promise<JoinResult> => !rewardsEnabled ? refused("rewards_off") : db.transaction(async (tx) => {
  // The customer before the member, as when an account is closed. It also makes two first joins take turns.
  const isActive = await tx.one("select 1 from consumer.customers where id = $1 and status = 'Active' for no key update", [customerId]);
  if (!isActive) return refused("profile_required");
  const hasJoinedBefore = await lockMember(tx, customerId);
  const newest = await newestEvent(tx, customerId);
  if (newest?.action === "Joined") return { ok: true };
  const at = timeAfter(now, newest?.at);
  const { isRunning, terms, isOpen } = await openingAt(tx, at);
  if (!isRunning) return refused("rewards_not_running");
  if (!isOpen || terms?.version !== termsVersion) return refused("rewards_terms_changed");
  if (!hasJoinedBefore) await tx.run("insert into rewards.members (customer_id, created_at) values ($1, $2)", [customerId, at]);
  await addEvent(tx, customerId, "Joined", termsVersion, at);
  return { ok: true };
});

/** Ends a membership. The points stay. */
export const leave = ({ db, now }: Pick<Services, "db" | "now">, customerId: string): Promise<void> => db.transaction(async (tx) => {
  if (!(await lockMember(tx, customerId))) return;
  const newest = await newestEvent(tx, customerId);
  if (newest?.action === "Joined") await addEvent(tx, customerId, "Left", null, timeAfter(now, newest.at));
});
