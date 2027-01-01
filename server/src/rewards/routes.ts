import { Hono } from "hono";
import { z } from "zod";
import { activeCustomer, profileRequired } from "../consumer/routes.ts";
import { type AppEnv, type Ctx, idempotencyKey, pathId, readBody, requireUser, signedIn } from "../lib/api.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { wholePoints } from "./exact.ts";
import { activityOf, balanceOf } from "./ledger.ts";
import { acceptedTermsOf, join, type JoinResult, joinedAtOf, leave, openingAt } from "./members.ts";
import { channels } from "./payout-settings.ts";
import { cancelPayout, openChannels, type PayoutRefusal, payoutsOf, requestPayout, sendCode } from "./payouts.ts";
import { audFor } from "./points.ts";
import { valueAt } from "./settings.ts";

const membershipBody = z.strictObject({ termsVersion: z.int() });
const payoutDetails = {
  customerId: z.guid().toLowerCase(), channel: z.enum(channels), points: z.int(), termsVersion: z.int(),
  recipient: z.strictObject({ name: z.string(), account: z.string() }),
};
const codeBody = z.strictObject(payoutDetails);
const payoutBody = z.strictObject({ ...payoutDetails, code: z.string() });
const pageSize = 20;

const rewardsOff = () => new Problem(404, "rewards_off", "The points programme is not available");
const refusals: Record<Extract<JoinResult, { ok: false }>["code"], () => Problem> = {
  profile_required: profileRequired,
  rewards_off: rewardsOff,
  rewards_not_running: () => new Problem(409, "rewards_not_running", "The points programme is not open to new members"),
  rewards_terms_changed: () => new Problem(409, "rewards_terms_changed", "The terms have changed"),
};

const refusal = (status: 400 | 404 | 409 | 503, title: string) => (code: PayoutRefusal) => new Problem(status, code, title);
const payoutRefusals: Record<PayoutRefusal, (code: PayoutRefusal) => Problem> = {
  profile_required: profileRequired,
  rewards_terms_changed: refusals.rewards_terms_changed,
  too_many_codes: () => requestFailed(429),
  payouts_off: refusal(404, "Payouts are not available"),
  payout_other_customer: refusal(409, "Somebody else is signed in"),
  payout_channel_closed: refusal(409, "This way to be paid is not available"),
  payout_recipient_invalid: refusal(400, "The recipient cannot be used"),
  payout_points_invalid: refusal(400, "The number of points cannot be used"),
  payout_open: refusal(409, "Another payout has not ended"),
  payout_points_too_few: refusal(409, "Fewer points than the smallest payout"),
  payout_points_too_many: refusal(409, "More points than are available"),
  payout_amount_too_small: refusal(409, "Nothing is left after the fee"),
  payout_changed: refusal(409, "The amount has changed"),
  payout_code_wrong: refusal(400, "The code is wrong"),
  payout_code_expired: refusal(409, "The code no longer works"),
  payout_code_not_sent: refusal(503, "The code could not be sent"),
  idempotency_conflict: refusal(409, "Idempotency conflict"),
  payout_not_found: refusal(404, "Payout not found"),
  payout_not_cancellable: refusal(409, "The payout can no longer be cancelled"),
};
const accepted = <T extends { ok: true }>(result: T | { ok: false; code: PayoutRefusal }): T => {
  if (!result.ok) throw payoutRefusals[result.code](result.code);
  return result;
};

const rewardsOf = async (c: Ctx, customerId: string) => {
  const { db, now } = c.get("services");
  const at = now();
  const [{ isOpen, terms }, joinedAt, { available, pending, reserved }, pointsPerAud, accepted] = await Promise.all([
    openingAt(db, at), joinedAtOf(db, customerId), balanceOf(db, customerId), valueAt(db, at), acceptedTermsOf(db, [customerId])]);
  return {
    isOpen, isMember: joinedAt !== null, joinedAt, terms, acceptedTermsVersion: accepted.get(customerId) ?? null, pointsPerAud,
    balance: { available: wholePoints(available), pending: wholePoints(pending), reserved: wholePoints(reserved) },
    value: pointsPerAud === null ? null : audFor(Math.max(available, 0), pointsPerAud),
  };
};

/** The number of the entry a page starts before, or null for the newest. */
const beforeIn = (c: Ctx): number | null => {
  const before = c.req.query("before");
  if (before === undefined) return null;
  if (!/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before))) throw requestFailed(400);
  return Number(before);
};

export const rewardsRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .use(async (c, next) => {
    if (!c.get("services").rewardsEnabled) throw rewardsOff();
    await next();
  })
  .get("/", async (c) => c.json(await rewardsOf(c, (await activeCustomer(c)).id)))
  .post("/membership", async (c) => {
    const { termsVersion } = await readBody(c, membershipBody);
    const { id } = await activeCustomer(c);
    const joined = await join(c.get("services"), id, termsVersion);
    if (!joined.ok) throw refusals[joined.code]();
    return c.json(await rewardsOf(c, id));
  })
  .delete("/membership", async (c) => {
    await leave(c.get("services"), (await activeCustomer(c)).id);
    return c.body(null, 204);
  })
  .get("/activity", async (c) => {
    const before = beforeIn(c);
    return c.json(await activityOf(c.get("services").db, (await activeCustomer(c)).id, before, pageSize, c.req.raw.headers));
  })
  .get("/payouts", async (c) => {
    const services = c.get("services");
    const { id } = await activeCustomer(c);
    const [open, payouts] = await Promise.all([openChannels(services, services.now()), payoutsOf(services.db, id)]);
    return c.json({ channels: open.map(({ channel, minimumPoints, fee }) => ({ channel, minimumPoints, fee })), payouts });
  })
  .post("/payouts/code", async (c) => {
    const body = await readBody(c, codeBody);
    const { review, expiresAt } = accepted(await sendCode(c.get("services"), { ...await activeCustomer(c), email: signedIn(c).email }, body));
    return c.json({ ...review, expiresAt });
  })
  .post("/payouts", async (c) => {
    const [key, { code, ...body }] = [idempotencyKey(c), await readBody(c, payoutBody)];
    const { payout } = accepted(await requestPayout(c.get("services"), (await activeCustomer(c)).id, { ...body, key }, code));
    return c.json(payout, 201);
  })
  .post("/payouts/:payoutId/cancel", async (c) => {
    const payoutId = pathId(c, "payoutId");
    return c.json(accepted(await cancelPayout(c.get("services"), (await activeCustomer(c)).id, payoutId)).payout);
  });
