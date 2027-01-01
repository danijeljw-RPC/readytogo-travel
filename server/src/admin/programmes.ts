import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { formatDate, time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { findProgramme, type Kind, kinds, listProgrammes, type Programme, programmeChanges, saveProgramme, type SupplierCode } from "../loyalty/programmes.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { readForm } from "./forms.ts";
import { code, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";

// The loyalty programmes that travellers can choose, and what suppliers call them.

const area = "/staff/suppliers/programmes";
const messages: Record<string, string> = {
  key_invalid: "Enter a key of small letters, digits and single hyphens.", key_used: "This key is already used.", name_invalid: "Enter a name of up to 100 characters.", name_used: "Another programme has this name.",
  aliases_invalid: "Enter up to 50 other names, one in each line, of up to 100 characters.", airlines_invalid: "Enter two-character airline codes, only for an airline programme.",
  supplier_code_invalid: "Enter a code of up to 40 characters without spaces.", programme_changed: "Somebody else changed it. Check it, then try again.", kind_invalid: "Choose a type.", kind_fixed: "The type cannot be changed.",
};
const notices: Record<string, Notice> = { saved: ["Saved."] };
const kindNames: Record<Kind, string> = { Airline: "Airline", Hotel: "Hotel", CarRental: "Car rental", Lounge: "Lounge", Cruise: "Cruise", Rail: "Rail", Other: "Other" };
const suppliers = [[LITEAPI, "Nuitée"], [DUFFEL, "Duffel"]] as const;
const productOf = (kind: string): SupplierCode["product"] | null => (kind === "Airline" ? "Flight" : kind === "Hotel" ? "Hotel" : null);

async function showAll(c: Ctx) {
  const saved = noticeIn(c, notices);
  return page(c, "Loyalty programmes", html`<p><a href="/staff/suppliers">Suppliers</a></p>
<div class="title"><h1>Loyalty programmes</h1><a class="button" href="${area}/new">Add a programme</a></div>
${saved ? notice(saved) : ""}
${table(["Programme", "Type", "Airlines", "Supplier codes", ""], (await listProgrammes(c.get("services").db)).map((each) => [
    html`<a href="${area}/${each.key}">${each.name}</a>`, kindNames[each.kind], each.airlines.join(", ") || none,
    each.supplierCodes.map(({ provider, code: own }) => `${suppliers.find(([key]) => key === provider)?.[1]} ${own}`).join(", ") || none, each.retiredOn ? html`${pill("Retired", "plain")} ${formatDate(each.retiredOn)}` : pill("Offered", "good")]))}`);
}

const blank: Programme = { key: "", kind: "Airline", name: "", aliases: [], airlines: [], supplierCodes: [], retiredOn: null };
async function showOne(c: Ctx, problem?: string, typed?: Programme) {
  const { db } = c.get("services");
  const key = c.req.param("key")!;
  const isNew = key === "new";
  const saved = isNew ? blank : await findProgramme(db, key);
  if (!saved) throw requestFailed(404);
  const shown = typed ?? saved;
  const changes = isNew ? [] : await programmeChanges(db, key, 20);
  const title = saved.name || "Add a programme";
  return page(c, title, html`<p><a href="${area}">Loyalty programmes</a></p>
<h1>${title}</h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : ""}
<form class="panel" method="post" action="${area}/${key}"><input type="hidden" name="seen" value="${changes[0]?.id ?? 0}">
${isNew ? html`<label for="key">Key</label><input id="key" name="key" value="${shown.key}" maxlength="60" autocomplete="off" spellcheck="false" required>
<label for="kind">Type</label><select id="kind" name="kind">${kinds.map((kind) => html`<option value="${kind}"${kind === shown.kind ? html` selected` : ""}>${kindNames[kind]}</option>`)}</select>` : html`<p>${kindNames[saved.kind]}, ${code(saved.key)}</p>`}
<label for="name">Name</label><input id="name" name="name" value="${shown.name}" maxlength="100" autocomplete="off" required>
<label for="aliases">Other names, one in each line</label><textarea id="aliases" name="aliases" rows="4" dir="auto">${shown.aliases.join("\n")}</textarea>
${isNew || saved.kind === "Airline" ? html`<label for="airlines">Codes of its airlines</label><input id="airlines" name="airlines" value="${shown.airlines.join(" ")}" autocomplete="off" spellcheck="false">` : ""}
${isNew || productOf(saved.kind) ? suppliers.map(([provider, name]) => html`<label for="code-${provider}">Code at ${name}</label><input id="code-${provider}" name="code-${provider}" value="${shown.supplierCodes.find((each) => each.provider === provider)?.code ?? ""}" maxlength="40" autocomplete="off" spellcheck="false">`) : ""}
<label for="state">State</label><select id="state" name="state"><option value="offered">Offered</option><option value="retired"${shown.retiredOn ? html` selected` : ""}>Retired</option></select>
<button class="primary" type="submit">Save</button></form>
${changes.length === 0 ? "" : html`<h2>Changes</h2>${table(["Name", "State", "When", "Who"], changes.map(({ after, createdAt, createdBy }) => [after.name, after.retiredOn ? "Retired" : "Offered", time(createdAt), createdBy]))}`}`,
  problem === "programme_changed" ? 409 : problem ? 400 : 200);
}

async function save(c: Ctx) {
  const key = c.req.param("key")!;
  const isNew = key === "new";
  const form = await readForm(c, ["key", "kind", "name", "aliases", "airlines", "state", "seen", `code-${LITEAPI}`, `code-${DUFFEL}`] as const);
  const { db, now } = c.get("services");
  const saved = isNew ? blank : await findProgramme(db, key);
  const seen = Number(/^\d{1,15}$/.exec(form.seen)?.[0] ?? -1);
  if (!saved || seen < 0) throw requestFailed(saved ? 400 : 404);
  const kind = isNew ? form.kind as Kind : saved.kind;
  const product = productOf(kind);
  const split = (text: string, by: RegExp) => [...new Set(text.split(by).map((part) => part.trim()).filter(Boolean))];
  const next: Programme = {
    key: isNew ? form.key : key, kind, name: form.name, aliases: split(form.aliases, /\n/), airlines: split(form.airlines.toUpperCase(), /[\s,]+/),
    // A code typed for something that no supplier sells is refused, not lost.
    supplierCodes: suppliers.flatMap(([provider]) => (form[`code-${provider}`] ? [{ provider, product: product ?? "Flight", code: form[`code-${provider}`] }] : [])),
    retiredOn: form.state === "retired" ? saved.retiredOn ?? now().toISOString().slice(0, 10) : null,
  };
  // "new" is the address of this form.
  const problem = isNew && next.key === "new" ? "key_used" : await saveProgramme(c.get("services"), signedIn(c).subject, next, seen, isNew);
  return problem ? showOne(c, problem, next) : c.redirect(`${area}?done=saved`, 303);
}

export const programmePages = new Hono<AppEnv>().get("/", showAll).get("/:key", (c) => showOne(c)).post("/:key", save);
