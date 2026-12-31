import { Hono } from "hono";
import { z } from "zod";
import { activeCustomer, profileRequired } from "../consumer/routes.ts";
import { type AppEnv, type Ctx, readBody, requireUser } from "../lib/api.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { activityOf, balanceOf } from "./ledger.ts";
import { join, type JoinResult, joinedAtOf, leave, openingAt } from "./members.ts";
import { audFor } from "./points.ts";
import { valueAt } from "./settings.ts";

const membershipBody = z.strictObject({ termsVersion: z.int() });
const pageSize = 20;

const rewardsOff = () => new Problem(404, "rewards_off", "The points programme is not available");
const refusals: Record<Extract<JoinResult, { ok: false }>["code"], () => Problem> = {
  profile_required: profileRequired,
  rewards_off: rewardsOff,
  rewards_not_running: () => new Problem(409, "rewards_not_running", "The points programme is not open to new members"),
  rewards_terms_changed: () => new Problem(409, "rewards_terms_changed", "The terms have changed"),
};

const rewardsOf = async (c: Ctx, customerId: string) => {
  const { db, now } = c.get("services");
  const at = now();
  const [{ isOpen, terms }, joinedAt, balance, pointsPerAud] = await Promise.all([
    openingAt(db, at), joinedAtOf(db, customerId), balanceOf(db, customerId), valueAt(db, at)]);
  return {
    isOpen, isMember: joinedAt !== null, joinedAt, terms, balance, pointsPerAud,
    value: pointsPerAud === null ? null : audFor(Math.max(balance.available, 0), pointsPerAud),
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
    return c.json(await activityOf(c.get("services").db, (await activeCustomer(c)).id, before, pageSize));
  });
