import { Hono } from "hono";
import { html } from "hono/html";
import { listPlaces, placeName } from "../esim/places.ts";
import { type UnmetKind, unmetKinds, type UnmetRow, unmetSearches } from "../esim/unmet.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
import { download } from "./esim-layout.ts";
import { empty, page, pill, table } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Which trips customers look for that no single plan covers.

const area = "/staff/esims/unmet";
const names: Record<UnmetKind, string> = { NoPlan: "No plan", NotEnough: "Not enough", SeveralPlans: "Several plans needed" };
const periods = [["1", "This month"], ["3", "3 months"], ["12", "12 months"], ["24", "24 months"]] as const;
const shownPlaces = 8;

function filterOf(c: Ctx) {
  const [months, kind, place] = [c.req.query("months") ?? "3", c.req.query("kind") ?? "", (c.req.query("place") ?? "").trim().toUpperCase().slice(0, 10)];
  return { months: periods.some(([value]) => value === months) ? Number(months) : 3, kind: unmetKinds.find((one) => one === kind) ?? null, place: place || null };
}
async function namesOf(c: Ctx): Promise<(codes: string[]) => string[]> {
  const places = new Map((await listPlaces(c.get("services").db)).map(({ code, names: own }) => [code, placeName(code, own, "en-AU")]));
  return (codes) => codes.map((code) => places.get(code) ?? code);
}

async function list(c: Ctx) {
  const { db, now } = c.get("services");
  const filter = filterOf(c);
  const shown = numberIn(c, "page") ?? 1;
  const [rows, called] = [await unmetSearches(db, now(), filter, (shown - 1) * pageSize, pageSize + 1), await namesOf(c)];
  const query = (number?: number) => new URLSearchParams({ months: String(filter.months), kind: filter.kind ?? "", place: filter.place ?? "", ...(number ? { page: String(number) } : {}) }).toString();
  const option = (value: string, name: string, isChosen: boolean) => html`<option value="${value}"${isChosen ? html` selected` : ""}>${name}</option>`;
  const trip = ({ places }: UnmetRow) => {
    const all = called(places);
    return all.length <= shownPlaces ? all.join(", ") : html`<details><summary>${all.slice(0, shownPlaces).join(", ")} and ${all.length - shownPlaces} more</summary>${all.slice(shownPlaces).join(", ")}</details>`;
  };
  return page(c, "Unmet searches", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>Unmet searches</h1>${rows.length === 0 ? "" : html`<a class="button" href="${area}/download?${query()}">Download CSV</a>`}</div>
<form method="get" action="${area}"><label for="months">Period</label><select id="months" name="months">${periods.map(([value, name]) => option(value, name, filter.months === Number(value)))}</select>
<label for="kind">Missing</label><select id="kind" name="kind">${option("", "Anything", filter.kind === null)}${unmetKinds.map((kind) => option(kind, names[kind], filter.kind === kind))}</select>
<label for="place">Country code</label><input id="place" name="place" maxlength="10" value="${filter.place ?? ""}" autocomplete="off"><button type="submit">Find</button></form>
${rows.length === 0 ? empty("No unmet searches.") : table(["Trip", "Searches", "Missing", "Where", "Published plans for all of it"], rows.slice(0, pageSize).map((row) => [
    trip(row), String(row.searches), pill(names[row.kind], row.kind === "NoPlan" ? "bad" : "plain"), row.lacking.length === 0 ? none : called(row.lacking).join(", "), String(row.plans)]))}
${pageLinks((number) => `${area}?${query(number)}`, shown, rows.length > pageSize)}`);
}

export const esimUnmetPages = new Hono<AppEnv>()
  .get("/", list)
  .get("/download", async (c) => {
    const { db, now } = c.get("services");
    const [rows, called] = [await unmetSearches(db, now(), filterOf(c), 0, null), await namesOf(c)];
    console.info(JSON.stringify({ message: "staff member downloaded unmet eSIM searches", subject: signedIn(c).subject }));
    return download("unmet-esim-searches", csv(["Codes", "Trip", "Searches", "Missing", "Where", "Published plans for all of it"],
      rows.map((row) => [row.places.join(" "), called(row.places).join(", "), row.searches, names[row.kind], called(row.lacking).join(", "), row.plans])));
  });
