import { Hono } from "hono";
import { type AppEnv, requireUser } from "../lib/api.ts";
import { Problem } from "../lib/problem.ts";
import { isKind, searchProgrammes } from "./programmes.ts";

const most = 50;

export const loyaltyRoutes = new Hono<AppEnv>()
  .use("/loyalty-programmes", requireUser)
  .get("/loyalty-programmes", async (c) => {
    const [query, kind] = [c.req.query("query") ?? "", c.req.query("kind") ?? ""];
    if (query.length > 100 || (kind !== "" && !isKind(kind))) throw new Problem(400, "programme_query_invalid", "Bad Request");
    const found = await searchProgrammes(c.get("services").db, query, isKind(kind) ? kind : null);
    return c.json(found.slice(0, most).map(({ key, kind: itsKind, name }) => ({ key, kind: itsKind, name })));
  });
