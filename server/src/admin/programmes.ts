import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, pathId, signedIn } from "../lib/api.ts";
import { formatDate, time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { addRule, endRule, type PartnerRule, type RuleForm, rulesFor } from "../loyalty/eligibility.ts";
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
const ruleMessages: Record<string, string> = {
  marketing_invalid: "Enter the two-character code of the airline that sells the flight.", operating_invalid: "Enter the two-character code of the airline that flies it.",
  codes_invalid: "Enter booking codes of one or two characters.", families_invalid: "Enter up to 40 fare families.", source_invalid: "Say where it is written, in up to 500 characters.",
  checked_invalid: "Enter the day when it was read, today at the latest.", starts_invalid: "Enter the first day.", ends_invalid: "Enter a last day that is not before the first, or none.",
};
const notices: Record<string, Notice> = { saved: ["Saved."], "rule-added": ["The rule is added."], "rule-ended": ["The rule has ended."] };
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
const today = (c: Ctx) => c.get("services").now().toISOString().slice(0, 10);
const noRule = (c: Ctx): RuleForm => ({ marketing: "", operating: "", provider: "", codes: "", families: "", verdict: "eligible", source: "", checked: today(c), starts: today(c), ends: "" });
function rulesPart(c: Ctx, key: string, rules: readonly PartnerRule[], typed: RuleForm, problem?: string) {
  const isOver = ({ endsOn }: PartnerRule) => endsOn !== null && endsOn < today(c);
  const limits = ({ provider, bookingCodes, fareFamilies }: PartnerRule) =>
    [provider && `only ${suppliers.find(([own]) => own === provider)?.[1]}`, bookingCodes && `booking codes ${bookingCodes.join(", ")}`, fareFamilies && `fares ${fareFamilies.join(", ")}`].filter(Boolean).join("; ") || "All";
  const field = (id: "marketing" | "operating", label: string) => html`<label for="${id}">${label}</label><input id="${id}" name="${id}" value="${typed[id]}" maxlength="2" autocomplete="off" spellcheck="false" required>`;
  const date = (id: "checked" | "starts" | "ends", label: string) => html`<label for="${id}">${label}</label><input id="${id}" name="${id}" type="date" value="${typed[id]}"${id === "ends" ? "" : html` required`}>`;
  const list = (id: "codes" | "families", label: string) => html`<label for="${id}">${label}</label><textarea id="${id}" name="${id}" rows="2">${typed[id]}</textarea>`;
  return html`<h2 id="rules">Partner airlines</h2>
${problem ? notice([ruleMessages[problem] ?? words(problem), true]) : ""}
${table(["Sold by", "Flown by", "Fares", "Points", "From", "To", "Source", ""], rules.map((rule) => [
    rule.marketingCarrier, rule.operatingCarrier, limits(rule), rule.isEligible ? pill("Eligible", "good") : pill("Not eligible", "bad"), formatDate(rule.startsOn), rule.endsOn ? formatDate(rule.endsOn) : none,
    `${rule.source} (read ${formatDate(rule.checkedOn)})`,
    isOver(rule) ? pill("Over", "plain") : html`<form method="post" action="${area}/${key}/rules/${rule.id}/end"><button type="submit">End</button></form>`]))}
<form class="panel" method="post" action="${area}/${key}/rules"><h3>Add a rule</h3>
${field("marketing", "Airline that sells the flight")}${field("operating", "Airline that flies it")}
<label for="provider">Supplier</label><select id="provider" name="provider"><option value="">Any</option>${suppliers.map(([own, name]) => html`<option value="${own}"${own === typed.provider ? html` selected` : ""}>${name}</option>`)}</select>
${list("codes", "Booking codes, empty for all")}${list("families", "Fare families, one in each line, empty for all")}
<label for="verdict">Points</label><select id="verdict" name="verdict"><option value="eligible">Eligible</option><option value="not-eligible"${typed.verdict === "not-eligible" ? html` selected` : ""}>Not eligible</option></select>
<label for="source">Source</label><input id="source" name="source" value="${typed.source}" maxlength="500" autocomplete="off" required>
${date("checked", "Read on")}${date("starts", "First day")}${date("ends", "Last day, if there is one")}
<button class="primary" type="submit">Add the rule</button></form>`;
}

async function showOne(c: Ctx, problem?: string, typed?: Programme, rule?: { problem: string; typed: RuleForm }) {
  const { db } = c.get("services");
  const key = c.req.param("key")!;
  const isNew = key === "new";
  const saved = isNew ? blank : await findProgramme(db, key);
  if (!saved) throw requestFailed(404);
  const shown = typed ?? saved;
  const changes = isNew ? [] : await programmeChanges(db, key, 20);
  const rules = isNew || saved.kind !== "Airline" ? null : await rulesFor(db, key);
  const done = noticeIn(c, notices);
  const title = saved.name || "Add a programme";
  return page(c, title, html`<p><a href="${area}">Loyalty programmes</a></p>
<h1>${title}</h1>
${done && !problem && !rule ? notice(done) : ""}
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
${rules ? rulesPart(c, key, rules, rule?.typed ?? noRule(c), rule?.problem) : ""}
${changes.length === 0 ? "" : html`<h2>Changes</h2>${table(["Name", "State", "When", "Who"], changes.map(({ after, createdAt, createdBy }) => [after.name, after.retiredOn ? "Retired" : "Offered", time(createdAt), createdBy]))}`}`,
  problem === "programme_changed" ? 409 : problem || rule ? 400 : 200);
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

async function saveRule(c: Ctx) {
  const key = c.req.param("key")!;
  const form = await readForm(c, ["marketing", "operating", "provider", "codes", "families", "verdict", "source", "checked", "starts", "ends"] as const) as RuleForm;
  const problem = await addRule(c.get("services"), signedIn(c).subject, key, form);
  if (problem === "programme_unknown") throw requestFailed(404);
  return problem ? showOne(c, undefined, undefined, { problem, typed: form }) : c.redirect(`${area}/${key}?done=rule-added#rules`, 303);
}
async function stopRule(c: Ctx) {
  const [key, id] = [c.req.param("key")!, pathId(c, "id")];
  await endRule(c.get("services"), signedIn(c).subject, key, id);
  return c.redirect(`${area}/${key}?done=rule-ended#rules`, 303);
}

export const programmePages = new Hono<AppEnv>().get("/", showAll).get("/:key", (c) => showOne(c)).post("/:key", save).post("/:key/rules", saveRule).post("/:key/rules/:id/end", stopRule);
