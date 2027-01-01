import { Hono } from "hono";
import { type AppEnv, type Ctx, pathId, readFile, requireRole, signedIn } from "../lib/api.ts";
import { Problem } from "../lib/problem.ts";
import { findImport, type Import, mostBytes, rowsOf, startUpload } from "./imports.ts";
import { families, type Family } from "./items.ts";
import { formats, kinds, type UploadFormat, type UploadKind } from "./uploads.ts";

// For staff who send files from another program. What comes of them is published on the staff site, by somebody who has looked at it.

const answer = ({ id, kind, status, fileName, createdAt, failure, warnings, rows, added, changed, same, held }: Import) => ({ id, kind, status, fileName, createdAt, failure, warnings, rows, added, changed, unchanged: same, held });
const find = async (c: Ctx): Promise<Import> => {
  const found = await findImport(c.get("services").db, pathId(c, "importId"));
  if (!found) throw new Problem(404, "esim_import_not_found", "Not Found");
  return found;
};
const problemsPerPage = 100;

export const staffEsimRoutes = new Hono<AppEnv>()
  .use(requireRole("esim-editor"))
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
    const page = c.req.query("page") ?? "1";
    if (!/^[1-9]\d{0,5}$/.test(page)) throw new Problem(400, "page_invalid", "Bad Request");
    const rows = await rowsOf(c.get("services").db, id, "held", (Number(page) - 1) * problemsPerPage, problemsPerPage);
    return c.json(rows.map(({ sheet, page: line, sku, problems }) => ({ sheet, line, sku, problems })));
  });
