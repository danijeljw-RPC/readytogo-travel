import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { addShipRecord, findPort, listPorts, type NewShipRecord, type Port, type ShipRecord, shipRecords, type ShipService, shipServices, withdrawShipRecord } from "../esim/cruises.ts";
import { listPlaces, placeChanges, placeName, savePort } from "../esim/places.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { formatDate, time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { readForm, requestIdFor, textField } from "./forms.ts";
import { canEditEsims, canPublishEsims, code, empty, type Html, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Ports with their countries, and the plans that are proven to work on a ship.

const area = "/staff/esims/cruises";
const messages: Record<string, string> = {
  ship_invalid: "Enter the line and the ship, of up to 100 characters each.", evidence_invalid: "Enter the provider, and where it says that it serves this ship.", dates_invalid: "Enter days that fit together. It cannot be verified in the future.",
  sku_unknown: "There is no product with this SKU.", sku_ambiguous: "There are products of more than one supplier account with this SKU. Only the one that is meant may be published.", reason_missing: "Enter a reason.", already_withdrawn: "This record was withdrawn before.", service_invalid: "Choose what the plan is for.",
  place_changed: "Somebody else changed it. Check it, then try again.", name_invalid: "Enter a name of up to 100 characters.", aliases_invalid: "Enter up to 100 other names, one in each line, of up to 100 characters.",
  place_unknown: "Enter the code of a country that is in the list.", key_invalid: "Enter a key of small letters, digits and single hyphens.", key_used: "This key is already used.",
};
const notices: Record<string, Notice> = { saved: ["Saved."] };
const messageFor = (problem: string) => notice([messages[problem] ?? words(problem), true]);
const serviceNames: Record<ShipService, string> = { AtSea: "At sea", Combined: "At sea and in port" };

const stateOf = ({ withdrawnAt, recheckOn, endsOn }: ShipRecord, today: string) =>
  withdrawnAt ? pill("Withdrawn", "plain") : endsOn < today ? pill("Over", "plain") : recheckOn < today ? pill("Verify again", "bad") : pill("Shown", "good");
const box = (name: string, label: string, value = "", extra: Html | string = "") => html`<label for="${name}">${label}</label><input id="${name}" name="${name}" value="${value}" autocomplete="off" required${extra}>`;

async function showAll(c: Ctx, problem?: string, typed: Partial<Record<keyof NewShipRecord, string>> = {}) {
  const { db, now } = c.get("services");
  const shown = numberIn(c, "page") ?? 1;
  const [records, ports, places] = [await shipRecords(db, (shown - 1) * pageSize, pageSize + 1), await listPorts(db), new Map((await listPlaces(db)).map(({ code: place, names }) => [place, placeName(place, names, "en-AU")]))];
  const today = now().toISOString().slice(0, 10);
  const saved = noticeIn(c, notices);
  const canPublish = canPublishEsims(c);
  const date = html` type="date"`;
  return page(c, "Cruises", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>Cruises</h1>${canEditEsims(c) ? html`<a class="button" href="${area}/ports/new">Add a port</a>` : ""}</div>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
<h2>Service on ships</h2>
${records.length === 0 ? empty("No ship is proven to have service.") : table(["Ship", "Plan", "For", "Provider", "Evidence", "Service", "Verified", "Verify again by", "", ...(canPublish ? [""] : [])], records.slice(0, pageSize).map((one) => [
    `${one.ship}, ${one.line}`, html`<a href="/staff/esims/products/${one.productId}">${code(one.sku)}</a>`, serviceNames[one.service], one.provider, one.evidence, `${formatDate(one.startsOn)} – ${formatDate(one.endsOn)}`,
    `${formatDate(one.verifiedOn)}, ${one.createdBy}`, formatDate(one.recheckOn), html`${stateOf(one, today)}${one.withdrawReason ? html` ${one.withdrawReason}` : ""}`,
    ...(canPublish ? [one.withdrawnAt ? none : html`<form class="lookup" method="post" action="${area}/ships/${one.id}/withdraw"><label for="reason-${one.id}">Reason</label><div><input id="reason-${one.id}" name="reason" maxlength="500" required><select name="kind" aria-label="What happens to the plan"><option value="unproven">Not proven any more</option><option value="mistake">Wrong plan, sell it for countries again</option></select><button type="submit">Withdraw</button></div></form>`] : [])]))}
${pageLinks((number) => `${area}?page=${number}`, shown, records.length > pageSize)}
${canPublish ? html`<details${problem && Object.keys(typed).length > 0 ? html` open` : ""}><summary>Add a ship</summary><form class="panel" method="post" action="${area}/ships"><input type="hidden" name="form" value="${crypto.randomUUID()}">
${box("line", "Cruise line", typed.line)}${box("ship", "Ship", typed.ship)}${box("sku", "SKU", typed.sku)}
<label for="service">Works</label><select id="service" name="service" required>${shipServices.map((service) => html`<option value="${service}"${typed.service === service ? html` selected` : ""}>${serviceNames[service]}</option>`)}</select>
${box("provider", "Provider", typed.provider)}${box("evidence", "Where the provider confirms this ship", typed.evidence)}
${box("startsOn", "Service from", typed.startsOn, date)}${box("endsOn", "Service until", typed.endsOn, date)}${box("verifiedOn", "Verified on", typed.verifiedOn, date)}${box("recheckOn", "Verify again by", typed.recheckOn, date)}
<button class="primary" type="submit">Save</button></form></details>` : ""}
<h2>Ports</h2>
${table(["Port", "Country", "Other names"], ports.map((port) => [canEditEsims(c) ? html`<a href="${area}/ports/${port.key}">${port.name}</a>` : port.name, places.get(port.place) ?? port.place, port.aliases.length === 0 ? none : html`<bdi>${port.aliases.join(", ")}</bdi>`]))}`, problem ? 400 : 200);
}

const shipFields = ["line", "ship", "service", "sku", "provider", "evidence", "startsOn", "endsOn", "verifiedOn", "recheckOn"] as const;
async function addShip(c: Ctx) {
  const form = await readForm(c, shipFields);
  const service = shipServices.find((one) => one === form.service);
  const by = signedIn(c).subject;
  const problem = service ? await addShipRecord(c.get("services"), requestIdFor(await textField(c, "form"), by, form), by, { ...form, service }) : "service_invalid";
  return problem ? showAll(c, problem, form) : c.redirect(`${area}?done=saved`, 303);
}
async function withdraw(c: Ctx) {
  const id = c.req.param("id")!;
  if (!/^\d{1,15}$/.test(id)) throw requestFailed(404);
  const reason = (await textField(c, "reason")).slice(0, 500);
  if (!reason) return showAll(c, "reason_missing");
  return await withdrawShipRecord(c.get("services"), Number(id), signedIn(c).subject, reason, await textField(c, "kind") === "mistake") ? c.redirect(`${area}?done=saved`, 303) : showAll(c, "already_withdrawn");
}

async function showPort(c: Ctx, problem?: string, typed?: Port) {
  const { db } = c.get("services");
  const key = c.req.param("key")!;
  const saved: Port | undefined = key === "new" ? { key: "", name: "", aliases: [], place: "" } : await findPort(db, key);
  if (!saved) throw requestFailed(404);
  const port = typed ?? saved;
  const changes = key === "new" ? [] : await placeChanges(db, "Port", key, 20);
  const title = saved.name || "Add a port";
  return page(c, title, html`<p><a href="${area}">Cruises</a></p>
<h1>${title}</h1>
${problem ? messageFor(problem) : ""}
<form class="panel" method="post" action="${area}/ports/${key}"><input type="hidden" name="seen" value="${changes[0]?.id ?? 0}">
${key === "new" ? box("key", "Key", port.key) : ""}${box("name", "Name", port.name)}${box("place", "Code of its country or territory", port.place)}
<label for="aliases">Other names, one in each line</label><textarea id="aliases" name="aliases" rows="4" dir="auto">${port.aliases.join("\n")}</textarea>
<button class="primary" type="submit">Save</button></form>
${changes.length === 0 ? "" : html`<h2>Changes</h2>${table(["Changed", "When", "Who"], changes.map(({ before, createdAt, createdBy }) => [before ? "Changed" : "Added", time(createdAt), createdBy]))}`}`, problem === "place_changed" ? 409 : problem ? 400 : 200);
}
async function savePortForm(c: Ctx) {
  const key = c.req.param("key")!;
  const form = await readForm(c, ["key", "name", "place", "aliases", "seen"] as const);
  const seen = Number(/^\d{1,15}$/.exec(form.seen)?.[0] ?? -1);
  if (seen < 0) throw requestFailed(400);
  const port: Port = { key: key === "new" ? form.key : key, name: form.name, place: form.place.toUpperCase(), aliases: [...new Set(form.aliases.split("\n").map((alias) => alias.trim()).filter(Boolean))] };
  // "new" is the address of this form.
  const problem = key === "new" && port.key === "new" ? "key_used" : await savePort(c.get("services"), signedIn(c).subject, port, seen, key === "new");
  return problem ? showPort(c, problem, port) : c.redirect(`${area}?done=saved`, 303);
}

const only = (may: (c: Ctx) => boolean, handler: (c: Ctx) => Promise<Response>) => (c: Context<AppEnv>) => { if (!may(c)) throw requestFailed(403); return handler(c); };
export const esimCruisePages = new Hono<AppEnv>()
  .get("/", (c) => showAll(c))
  .post("/ships", only(canPublishEsims, addShip))
  .post("/ships/:id/withdraw", only(canPublishEsims, withdraw))
  .get("/ports/:key", only(canEditEsims, showPort))
  .post("/ports/:key", only(canEditEsims, savePortForm));
