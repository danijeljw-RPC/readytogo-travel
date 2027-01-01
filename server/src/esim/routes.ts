import { Hono } from "hono";
import { type AppEnv, type Ctx, pathId, readFile, requireRole, signedIn } from "../lib/api.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { findImport, type Import, mostBytes, rowsOf, startUpload } from "./imports.ts";
import { families, type Family } from "./items.ts";
import { listPeriods, priceListAt, pricesIn } from "./prices.ts";
import { formats, kinds, type UploadFormat, type UploadKind } from "./uploads.ts";
import { isCurrency } from "../lib/currencies.ts";

// For staff who send files from another program. What comes of them is published on the staff site, by somebody who has looked at it.

const answer = ({ id, kind, status, fileName, createdAt, failure, warnings, rows, added, changed, same, held }: Import) => ({ id, kind, status, fileName, createdAt, failure, warnings, rows, added, changed, unchanged: same, held });
const find = async (c: Ctx): Promise<Import> => {
  const found = await findImport(c.get("services").db, pathId(c, "importId"));
  if (!found) throw new Problem(404, "esim_import_not_found", "Not Found");
  return found;
};
const perPage = 100;
const pageOf = (c: Ctx): number => {
  const page = c.req.query("page") ?? "1";
  if (!/^[1-9]\d{0,5}$/.test(page)) throw new Problem(400, "page_invalid", "Bad Request");
  return Number(page);
};
const canRead = new Set(["esim-viewer", "esim-editor", "esim-publisher"]);

export const staffEsimRoutes = new Hono<AppEnv>()
  .use("/imports/*", requireRole("esim-editor"))
  .use("/imports", requireRole("esim-editor"))
  .post("/imports", async (c) => {
    const { kind, format, fileName = "", currency, families: whole } = c.req.query();
    if (!kinds.includes(kind as UploadKind) || !formats.includes(format as UploadFormat)) throw new Problem(400, "upload_invalid", "Bad Request");
    const names = whole === undefined ? null : whole.split(",").map((name) => name.trim());
    if (names?.some((name) => !families.includes(name as Family))) throw new Problem(400, "upload_invalid", "Bad Request");
    const file = await readFile(c, mostBytes[format as UploadFormat]);
    if (!file) throw new Problem(413, "upload_too_large", "Content Too Large");
    const started = await startUpload(c.get("services"), signedIn(c).subject, { kind: kind as UploadKind, format: format as UploadFormat, fileName, currency: currency ?? null, families: names as Family[] | null, file });
    if (typeof started === "string") throw new Problem(400, started, "Bad Request");
    return c.json(answer((await findImport(c.get("services").db, started.id))!), 202);
  })
  .get("/imports/:importId", async (c) => c.json(answer(await find(c))))
  .get("/imports/:importId/problems", async (c) => {
    const { id } = await find(c);
    const rows = await rowsOf(c.get("services").db, id, "held", (pageOf(c) - 1) * perPage, perPage);
    return c.json(rows.map(({ sheet, page: line, sku, problems }) => ({ sheet, line, sku, problems })));
  })
  // What counted at a moment, now or before, or will count then.
  .get("/prices", async (c) => {
    if (!signedIn(c).roles.some((role) => canRead.has(role))) throw requestFailed(403);
    const { db, now } = c.get("services");
    const { at, currency, sku } = c.req.query();
    const moment = at === undefined ? now() : new Date(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.test(at) ? at : Number.NaN);
    if (Number.isNaN(moment.getTime())) throw new Problem(400, "at_invalid", "Bad Request");
    if (currency !== undefined && !isCurrency(currency)) throw new Problem(400, "currency_invalid", "Bad Request");
    const listId = await priceListAt(db, moment);
    const prices = listId === null ? [] : await pricesIn(db, listId, { currency: currency ?? null, sku: sku ?? null }, (pageOf(c) - 1) * perPage, perPage);
    return c.json({ at: moment, listId, prices: prices.map(({ sku: name, currency: unit, amountMinor }) => ({ sku: name, currency: unit, amountMinor })) });
  })
  .get("/price-lists", async (c) => {
    if (!signedIn(c).roles.some((role) => canRead.has(role))) throw requestFailed(403);
    const periods = await listPeriods(c.get("services").db, (pageOf(c) - 1) * perPage, perPage);
    return c.json(periods.map(({ listId, startsAt, endsAt, isCancelled, mode, currencies, regions, source, prices, removed, breaches, reason, createdBy, createdAt }) =>
      ({ listId, startsAt, endsAt, isCancelled, mode, currencies, regions, source, prices, removed, notAboveCost: breaches, reason, createdBy, createdAt })));
  });
