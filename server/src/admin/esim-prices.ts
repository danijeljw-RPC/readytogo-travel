import { Hono } from "hono";
import { html } from "hono/html";
import {
  cancelPrices, type ChangeGroup, changeGroups, listDrafts, listPeriods, listRegions, type Mode, modes, type Period, previewPrices, priceChanges, priceListAt, pricesIn, type Proposal, publishPrices,
} from "../esim/prices.ts";
import { isCurrency } from "../lib/currencies.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { comesTwice, sydneyTime, time } from "../lib/dates.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { copyForm } from "./esim-drafts.ts";
import { cost, minor, percent } from "./esim-layout.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { canPublishEsims, code, empty, facts, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Where staff turn a draft into the prices that customers pay, and go back to older ones.

const area = "/staff/esims/prices";
const modeNames: Record<Mode, string> = { Replace: "Replace all prices", Merge: "Change and add", InsertOnly: "Only add", Scope: "Replace some currencies or regions" };
const messages: Record<string, string> = {
  scope_required: "Choose a currency or a region to replace.", scope_not_needed: "Currencies and regions are only for replacing some of the prices.", scope_invalid: "Enter currency codes, such as AUD, separated by commas.",
  prices_changed: "The prices, costs or products have changed. Check the differences again.", prices_scheduled: "Another price list is scheduled. Cancel it first.", prices_none: "This would leave no prices.", prices_same: "Nothing would change.",
  removals_not_accepted: "Confirm that prices are removed.", breaches_not_accepted: "Confirm the prices with a low margin.", reason_invalid: "Enter a reason of up to 500 characters.",
  start_passed: "Choose a time that is still to come.", start_invalid: "Enter a date and time that exist in Sydney.", start_twice: "Clocks in Sydney show this time twice that night. Choose another.", start_required: "Choose when the prices start.", start_not_needed: "Leave the time empty, or choose Later.",
  prices_not_scheduled: "The list has started or was cancelled.",
};
const notices: Record<string, Notice> = { published: ["The prices are published."], scheduled: ["The prices are scheduled."], cancelled: ["The scheduled prices are cancelled."] };
const groupNames: Record<ChangeGroup, string> = { added: "New", changed: "Changed", removed: "Removed", breaches: "Low margin", leftOut: "Left out", unchanged: "Unchanged" };

const statusOf = ({ isCancelled, startsAt, endsAt }: Period, now: Date) =>
  (isCancelled ? pill("Cancelled", "plain") : startsAt > now ? pill("Scheduled", "wait") : endsAt === null || endsAt > now ? pill("Current", "good") : pill("Ended", "plain"));
const scopeOf = ({ mode, currencies, regions }: Pick<Period, "mode" | "currencies" | "regions">) => [modeNames[mode], ...(currencies ?? []), ...(regions ?? [])].join(", ");

async function showPrices(c: Ctx, problem?: string, status: 200 | 409 = 200) {
  const { db, now } = c.get("services");
  const at = now();
  const shown = { lists: numberIn(c, "lists") ?? 1, drafts: numberIn(c, "drafts") ?? 1 };
  const [newest, periods, drafts] = [await listPeriods(db, 0, 1), await listPeriods(db, (shown.lists - 1) * pageSize, pageSize + 1), await listDrafts(db, (shown.drafts - 1) * pageSize, pageSize + 1)];
  const address = (change: Partial<typeof shown>) => `${area}?${new URLSearchParams(Object.entries({ ...shown, ...change }).map(([name, number]) => [name, String(number)]))}`;
  // Nothing can be published after it until it starts.
  const scheduled = newest.find(({ isCancelled, startsAt }) => !isCancelled && startsAt > at);
  const saved = noticeIn(c, notices);
  return page(c, "eSIM prices", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>eSIM prices</h1><div class="actions"><a class="button" href="/staff/esims/products">Products</a><a class="button" href="/staff/esims/margins">Margins</a><a class="button" href="/staff/esims/pricing">Rules and rates</a></div></div>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${scheduled && canPublishEsims(c) ? html`<form class="panel" method="post" action="${area}/scheduled/${scheduled.id}/cancel"><h2>Scheduled for ${time(scheduled.startsAt)}</h2>
<label for="cancel-reason">Reason</label><input id="cancel-reason" name="reason" maxlength="500" autocomplete="off" required><button type="submit">Cancel</button></form>` : ""}
<h2>Price lists</h2>
${periods.length === 0 ? empty("No prices are published.") : table(["List", "Status", "From", "Until", "Prices", "Made by", "Reason"], periods.slice(0, pageSize).map((period) => [
    html`<a href="${area}/lists/${period.listId}">${period.listId}</a>`, statusOf(period, at), time(period.startsAt), period.isCancelled || !period.endsAt ? none : time(period.endsAt), String(period.prices),
    `${scopeOf(period)}${period.source ? ` (${period.source})` : ""}`, `${period.reason} (${period.createdBy})`]))}
${pageLinks((lists) => address({ lists }), shown.lists, periods.length > pageSize)}
<h2>Drafts</h2>
${drafts.length === 0 ? empty("No drafts.") : table(["Draft", "Prices", "Currencies", "Created"], drafts.slice(0, pageSize).map((draft) => [
    html`<a href="${area}/drafts/${draft.id}">${draft.name}</a>`, String(draft.prices), draft.currencies.join(", ") || none, `${time(draft.createdAt)} (${draft.createdBy})`]))}
${pageLinks((drafts) => address({ drafts }), shown.drafts, drafts.length > pageSize)}`, status);
}

async function showList(c: Ctx) {
  const { db, now } = c.get("services");
  const id = Number(c.req.param("id"));
  if (!/^[1-9]\d{0,9}$/.test(c.req.param("id")!) || !await db.one("select 1 from esim.price_lists where id = $1", [id])) throw requestFailed(404);
  const typed = c.req.query("currency")?.trim().toUpperCase() || null;
  const currency = typed && isCurrency(typed) ? typed : null;
  const shown = numberIn(c, "page") ?? 1;
  const rows = await pricesIn(db, id, { currency, sku: c.req.query("sku")?.trim().slice(0, 200) || null }, (shown - 1) * pageSize, pageSize + 1);
  const isCurrent = await priceListAt(db, now()) === id;
  return page(c, `Price list ${id}`, html`<p><a href="${area}">eSIM prices</a></p>
<div class="title"><h1>Price list ${id}</h1>${isCurrent ? pill("Current", "good") : html`<a class="button" href="${area}/preview?list=${id}">Use this list again</a>`}</div>
${copyForm(c, { list: id })}
<form class="lookup" method="get" action="${area}/lists/${id}"><label for="currency">Currency</label><div><input id="currency" name="currency" value="${currency ?? ""}" maxlength="3" autocomplete="off"><button type="submit">Show</button></div></form>
${rows.length === 0 ? empty("No prices here.") : table(["SKU", "Price"], rows.slice(0, pageSize).map((row) => [code(row.sku), minor(row.currency, row.amountMinor)]))}
${pageLinks((next) => `${area}/lists/${id}?${new URLSearchParams({ ...(currency ? { currency } : {}), page: String(next) })}`, shown, rows.length > pageSize)}`);
}

const fields = ["draft", "list", "mode", "currencies"] as const;
type Choice = Record<(typeof fields)[number], string> & { regions: string[] };
/** The same from the address of a preview as from the form that publishes it. */
function proposalOf({ draft, list, mode, currencies, regions }: Choice): Proposal {
  if (/^[1-9]\d{0,9}$/.test(list) && !draft) return { listId: Number(list) };
  if (!isUuid(draft) || list || !modes.includes(mode as Mode)) throw requestFailed(404);
  const codes = [...new Set(currencies.toUpperCase().split(/[,;\s]+/).filter(Boolean))].sort();
  return { draftId: draft, mode: mode as Mode, currencies: codes.length > 0 ? codes : null, regions: regions.length > 0 ? [...new Set(regions)].sort() : null };
}
const addressOf = (choice: Choice): URLSearchParams => {
  const address = new URLSearchParams();
  for (const name of fields) if (choice[name]) address.set(name, choice[name]);
  for (const region of choice.regions) address.append("regions", region);
  return address;
};

async function showPreview(c: Ctx, choice: Choice, problem?: string, status: 200 | 400 | 409 = 200) {
  const services = c.get("services");
  const proposal = proposalOf(choice);
  const found = await previewPrices(services, proposal);
  if (found === "prices_not_found") throw requestFailed(404);
  const regions = "draftId" in proposal ? await listRegions(services.db) : [];
  const asked = c.req.query("show") as ChangeGroup;
  const address = addressOf(choice);
  const shown = numberIn(c, "page") ?? 1;
  const chooser = "draftId" in proposal ? html`<form class="panel" method="get" action="${area}/preview"><input type="hidden" name="draft" value="${proposal.draftId}">
<fieldset><legend>How</legend>${modes.map((mode) => html`<label class="choice"><input type="radio" name="mode" value="${mode}"${proposal.mode === mode ? html` checked` : ""}> ${modeNames[mode]}</label>`)}</fieldset>
<label for="currencies">Currencies</label><input id="currencies" name="currencies" value="${proposal.currencies?.join(", ") ?? ""}" maxlength="200" autocomplete="off">
${regions.length > 0 ? html`<fieldset><legend>Regions</legend>${regions.map((region) => html`<label class="choice"><input type="checkbox" name="regions" value="${region}"${proposal.regions?.includes(region) ? html` checked` : ""}> ${region}</label>`)}</fieldset>` : ""}
<button type="submit">Show the differences</button></form>` : "";
  const top = html`<p><a href="${area}">eSIM prices</a></p><h1>${"listId" in proposal ? `Use list ${proposal.listId} again` : "Publish a draft"}</h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : ""}`;
  if (typeof found === "string") return page(c, "Preview", html`${top}${problem ? "" : notice([messages[found] ?? words(found), true])}${chooser}`, 400);
  const group = Object.hasOwn(changeGroups, asked) ? asked : (Object.keys(changeGroups) as ChangeGroup[]).find((name) => found[name] > 0) ?? "added";
  const rows = await priceChanges(services.db, found, proposal, group, (shown - 1) * pageSize, pageSize + 1);
  return page(c, "Preview", html`${top}${chooser}
<section class="panel">${facts([["Prices", String(found.total)], ["Without a known cost", String(found.uncompared)], ...(found.stale > 0 ? [["Compared with old exchange rates", String(found.stale)]] as [string, string][] : [])])}</section>
<nav class="views" aria-label="Differences">${(Object.keys(changeGroups) as ChangeGroup[]).map((name) => html`<a href="${area}/preview?${address}&show=${name}"${name === group ? html` aria-current="page"` : ""}>${groupNames[name]} (${found[name]})</a>`)}</nav>
${rows.length === 0 ? empty("No prices here.") : table(["SKU", "Price now", group === "leftOut" ? "In the draft" : "New price", "Cost", "Left after expenses"], rows.slice(0, pageSize).map((row) => [
    code(row.sku), minor(row.currency, row.before), minor(row.currency, group === "leftOut" ? row.drafted : row.after), cost(row.costCurrency, row.cost), percent(row.leftPercent)]))}
${pageLinks((next) => `${area}/preview?${address}&show=${group}&page=${next}`, shown, rows.length > pageSize)}
${canPublishEsims(c) ? html`<form class="panel" method="post" action="${area}/publish"><h2>Publish</h2>
${fields.map((name) => html`<input type="hidden" name="${name}" value="${choice[name]}">`)}${choice.regions.map((region) => html`<input type="hidden" name="regions" value="${region}">`)}
<input type="hidden" name="key" value="${found.key}"><input type="hidden" name="form" value="${uuidv7(services.now())}">
${found.removed > 0 ? html`<label class="choice"><input type="checkbox" name="removals" value="yes" required> Remove ${found.removed} ${found.removed === 1 ? "price" : "prices"}</label>` : ""}
${found.breaches > 0 ? html`<label class="choice"><input type="checkbox" name="breaches" value="yes" required> Sell at ${found.breaches} ${found.breaches === 1 ? "price" : "prices"} with a low margin</label>` : ""}
<fieldset><legend>Starts</legend><label class="choice"><input type="radio" name="start" value="now" checked> At once</label><label class="choice"><input type="radio" name="start" value="later"> Later</label></fieldset>
<label for="startsAt">Date and time in Sydney</label><input id="startsAt" name="startsAt" type="datetime-local">
<label for="reason">Reason</label><input id="reason" name="reason" maxlength="500" autocomplete="off" required>
<button class="primary" type="submit">Publish</button></form>` : ""}`, status);
}

const previewFromAddress = (c: Ctx) => showPreview(c, {
  draft: c.req.query("draft") ?? "", list: c.req.query("list") ?? "", mode: c.req.query("mode") ?? "Merge", currencies: (c.req.query("currencies") ?? "").slice(0, 200), regions: c.req.queries("regions") ?? [],
});

async function publishFromForm(c: Ctx) {
  const form = await readForm(c, [...fields, "key", "form", "removals", "breaches", "start", "startsAt", "reason"] as const);
  const regions = [(await c.req.parseBody({ all: true })).regions ?? []].flat().filter((region): region is string => typeof region === "string");
  const choice: Choice = { draft: form.draft, list: form.list, mode: form.mode, currencies: form.currencies, regions };
  const proposal = proposalOf(choice);
  const startsAt = form.start === "later" ? sydneyTime(form.startsAt) : null;
  const wrong = form.start !== "now" && form.start !== "later" ? "start_required" : form.start === "now" && form.startsAt ? "start_not_needed"
    : form.start === "later" && !startsAt ? "start_invalid" : startsAt && comesTwice(startsAt) ? "start_twice" : !isUuid(form.form) ? "prices_changed" : null;
  if (wrong) return showPreview(c, choice, wrong, 400);
  const { subject } = signedIn(c);
  const input = { key: form.key, startsAt, reason: form.reason, acceptsRemovals: form.removals === "yes", acceptsBreaches: form.breaches === "yes" };
  const done = await publishPrices(c.get("services"), subject, proposal, { requestId: requestIdFor(form.form, subject, { proposal, ...input }), ...input });
  if (typeof done !== "string") return c.redirect(`${area}?done=${startsAt ? "scheduled" : "published"}`, 303);
  return showPreview(c, choice, done, done === "prices_changed" || done === "prices_scheduled" ? 409 : 400);
}

async function cancelFromForm(c: Ctx) {
  const id = c.req.param("id")!;
  if (!/^[1-9]\d{0,9}$/.test(id)) throw requestFailed(404);
  const { reason } = await readForm(c, ["reason"] as const);
  const problem = await cancelPrices(c.get("services"), signedIn(c).subject, Number(id), reason);
  return problem ? showPrices(c, problem, 409) : c.redirect(`${area}?done=cancelled`, 303);
}

const forPublishers = (handler: (c: Ctx) => Promise<Response>) => (c: Ctx) => { if (!canPublishEsims(c)) throw requestFailed(403); return handler(c); };
export const esimPricePages = new Hono<AppEnv>()
  .get("/", (c) => showPrices(c))
  .get("/lists/:id", showList)
  .get("/preview", previewFromAddress)
  .post("/publish", forPublishers(publishFromForm))
  .post("/scheduled/:id/cancel", forPublishers(cancelFromForm));
