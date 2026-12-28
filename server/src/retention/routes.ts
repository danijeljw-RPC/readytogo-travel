import { Hono } from "hono";
import { type AppEnv, pathId, readBody, requireRole, signedIn } from "../lib/api.ts";
import { requestFailed } from "../lib/problem.ts";
import { findHold, holdBody, listHolds, placeHold, releaseBody, releaseHold } from "./holds.ts";

export const retentionRoutes = new Hono<AppEnv>()
  .use(requireRole("legal-hold-officer"))
  .post("/legal-holds", async (c) => {
    const body = await readBody(c, holdBody);
    const { db, now } = c.get("services");
    const hold = await placeHold(db, now(), signedIn(c).subject, body);
    return c.json(hold, 201, { location: `/api/v1/retention/legal-holds/${hold.id}` });
  })
  .get("/legal-holds", async (c) => {
    const active = c.req.query("active")?.toLowerCase();
    if (active !== undefined && active !== "true" && active !== "false") throw requestFailed(400);
    return c.json(await listHolds(c.get("services").db, active === undefined ? undefined : active === "true"));
  })
  .get("/legal-holds/:legalHoldId", async (c) => c.json(await findHold(c.get("services").db, pathId(c, "legalHoldId"))))
  .post("/legal-holds/:legalHoldId/release", async (c) => {
    const { releaseReason } = await readBody(c, releaseBody);
    const { db, now } = c.get("services");
    return c.json(await releaseHold(db, now(), signedIn(c).subject, pathId(c, "legalHoldId"), releaseReason));
  });
