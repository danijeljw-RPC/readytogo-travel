import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { copyPrices, draftChanges, draftPrices, editDraft, findDraft, isDraftOf } from "../esim/drafts.ts";
import { families, type Family } from "../esim/items.ts";
import { exactUnits, mostRows, templates } from "../esim/uploads.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { type AppEnv, type Ctx, pathId, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
import { time } from "../lib/dates.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { download, minor } from "./esim-layout.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { canEditEsims, code, empty, facts, notice, page, table, words } from "./layout.ts";
import { numberIn, pageLinks, pageSize } from "./rewards.ts";

// Where staff copy prices into a draft and change them, one by one or many at once.

const pricesArea = "/staff/esims/prices";
const area = `${pricesArea}/drafts`;
const messages: Record<string, string> = {
  currency_invalid: "Enter a currency code, such as AUD.", family_invalid: "Choose a family.", amount_invalid: "Enter a price with the decimals of its currency, or a change in percent such as 5 or -10.", sku_required: "Enter the SKU that the price is for.",
  change_required: "Enter either a price or a change in percent.", sku_ambiguous: "The draft has prices of more than one supplier account with this SKU.", draft_used: "A price list was made from this draft. Copy it to change it.", file_too_large: "The draft has more prices than one file can hold. Show one currency and download that.", other_account: "The draft has prices of another supplier account than the one that is set up now, so a file of it could not be uploaded again.",
  nothing_changed: "No price matches, or none would change.",
};

/** Used wherever there is something to copy. */
export const copyForm = (c: Ctx, from: { list: number } | { draft: string }) => (canEditEsims(c) ? html`<form class="lookup" method="post" action="${area}"><input type="hidden" name="form" value="${uuidv7(c.get("services").now())}">
<input type="hidden" name="${"list" in from ? "list" : "draft"}" value="${"list" in from ? from.list : from.draft}"><label for="copy-currency">Copy to a draft (one currency, or empty for all)</label><div><input id="copy-currency" name="currency" maxlength="3" autocomplete="off"><button type="submit">Copy</button></div></form>` : "");

async function copyFromForm(c: Ctx) {
  const form = await readForm(c, ["form", "list", "draft", "currency"] as const);
  const from = /^[1-9]\d{0,9}$/.test(form.list) && !form.draft ? { listId: Number(form.list) } : isUuid(form.draft) && !form.list ? { draftId: form.draft } : null;
  if (!from || !isUuid(form.form)) throw requestFailed(400);
  const currency = form.currency.toUpperCase() || null;
  const { subject } = signedIn(c);
  const id = requestIdFor(form.form, subject, { from, currency });
  const problem = await copyPrices(c.get("services"), subject, id, from, currency);
  if (problem === "prices_not_found") throw requestFailed(404);
  if (problem) return page(c, "Copy prices", html`<p><a href="${pricesArea}">eSIM prices</a></p><h1>Copy prices</h1>${notice([messages[problem] ?? words(problem), true])}${copyForm(c, from.draftId === undefined ? { list: from.listId } : { draft: from.draftId })}`, 400);
  return c.redirect(`${area}/${id}`, 303);
}

const editFields = ["currency", "family", "sku", "price", "percent"] as const;
type Edit = Record<(typeof editFields)[number], string>;
const noEdit: Edit = { currency: "", family: "", sku: "", price: "", percent: "" };
async function showDraft(c: Ctx, problem?: string, typed: Edit = noEdit) {
  const { db } = c.get("services");
  const draft = await findDraft(db, pathId(c, "id"));
  if (!draft) throw requestFailed(404);
  const wanted = c.req.query("currency")?.trim().toUpperCase() ?? "";
  const currency = isCurrency(wanted) ? wanted : null;
  const shown = numberIn(c, "page") ?? 1;
  const [rows, changes] = [await draftPrices(db, draft.id, currency, (shown - 1) * pageSize, pageSize + 1), await draftChanges(db, draft.id, 20)];
  const path = `${area}/${draft.id}`;
  const changed = Number(/^\d{1,7}$/.exec(c.req.query("changed") ?? "")?.[0] ?? 0);
  return page(c, draft.name, html`<p><a href="${pricesArea}">eSIM prices</a></p>
<div class="title"><h1>${draft.name}</h1><div class="actions"><a class="button" href="${path}/prices.csv${currency ? `?currency=${currency}` : ""}">Download CSV</a><a class="button primary" href="${pricesArea}/preview?draft=${draft.id}">Compare and publish</a></div></div>
${problem ? notice([messages[problem] ?? words(problem), true]) : changed > 0 ? notice([`${changed} ${changed === 1 ? "price" : "prices"} changed.`]) : ""}
<section class="panel">${facts([["Created", `${time(draft.createdAt)} (${draft.createdBy})`], ["Published", draft.isUsed ? "Yes" : "No"]])}</section>
${copyForm(c, { draft: draft.id })}
${canEditEsims(c) && !draft.isUsed ? html`<form class="panel" method="post" action="${path}"><input type="hidden" name="form" value="${uuidv7(c.get("services").now())}"><h2>Change prices</h2>
<label for="currency">Currency</label><input id="currency" name="currency" value="${typed.currency || currency || ""}" maxlength="3" autocomplete="off" required>
<label for="sku">SKU</label><input id="sku" name="sku" value="${typed.sku}" maxlength="200" autocomplete="off" spellcheck="false">
<label for="family">Family</label><select id="family" name="family"><option value="">All</option>${families.map((family) => html`<option${family === typed.family ? html` selected` : ""}>${family}</option>`)}</select>
<label for="price">New price</label><input id="price" name="price" value="${typed.price}" inputmode="decimal" maxlength="20" autocomplete="off">
<label for="percent">Or change in percent</label><input id="percent" name="percent" value="${typed.percent}" maxlength="8" autocomplete="off">
<div class="actions"><button class="primary" type="submit">Change</button><button type="submit" name="remove" value="yes">Take out of the draft</button></div></form>` : ""}
<form class="lookup" method="get" action="${path}"><label for="show-currency">Currency</label><div><input id="show-currency" name="currency" value="${currency ?? ""}" maxlength="3" autocomplete="off"><button type="submit">Show</button></div></form>
${rows.length === 0 ? empty("No prices here.") : table(["SKU", "Price"], rows.slice(0, pageSize).map((row) => [html`<a href="/staff/esims/products/${row.productId}">${code(row.sku)}</a>`, minor(row.currency, row.amountMinor)]))}
${pageLinks((next) => `${path}?${new URLSearchParams({ ...(currency ? { currency } : {}), page: String(next) })}`, shown, rows.length > pageSize)}
${changes.length === 0 ? "" : html`<h2>Last changes</h2>${table(["SKU", "Before", "After", "When"], changes.map((one) => [code(one.sku), minor(one.currency, one.before), minor(one.currency, one.after), `${time(one.createdAt)} (${one.createdBy})`]))}`}`, problem ? 400 : 200);
}
async function editFromForm(c: Ctx) {
  const id = pathId(c, "id");
  const form = await readForm(c, [...editFields, "remove", "form"] as const);
  if (!isUuid(form.form)) throw requestFailed(400);
  const currency = form.currency.toUpperCase();
  if (!isCurrency(currency)) return showDraft(c, "currency_invalid", form);
  if (form.family && !families.includes(form.family as Family)) return showDraft(c, "family_invalid", form);
  const isRemoval = form.remove === "yes";
  if (!isRemoval && (form.price === "") === (form.percent === "")) return showDraft(c, "change_required", form);
  const percent = /^[+-]?\d{1,4}(\.\d{1,2})?$/.test(form.percent) ? Number(form.percent) : Number.NaN;
  const edit = isRemoval ? { set: null } : form.price !== "" ? { set: exactUnits(form.price, digitsOf(currency)) ?? Number.NaN } : { percent };
  const { subject } = signedIn(c);
  const done = await editDraft(c.get("services"), subject, id, requestIdFor(form.form, subject, { ...form, id }), { currency, family: (form.family || null) as Family | null, sku: form.sku || null }, edit);
  if (done === "prices_not_found") throw requestFailed(404);
  if (typeof done === "string" || done === 0) return showDraft(c, done || "nothing_changed", form);
  return c.redirect(`${area}/${id}?currency=${currency}&changed=${done}`, 303);
}
/** In the form that an upload of selling prices takes. */
async function downloadDraft(c: Ctx) {
  const { db, esims } = c.get("services");
  const id = pathId(c, "id");
  if (!await findDraft(db, id)) throw requestFailed(404);
  if (!await isDraftOf(db, id, esims.account)) return showDraft(c, "other_account");
  const currency = c.req.query("currency") ?? null;
  if (currency !== null && !isCurrency(currency)) throw requestFailed(400);
  const rows = await draftPrices(db, id, currency, 0, mostRows + 1);
  if (rows.length > mostRows) return showDraft(c, "file_too_large");
  return download(`esim-prices-${currency ? `${currency.toLowerCase()}-` : ""}${id}`, csv(templates.Retail.headings, rows.map(({ sku, currency, amountMinor }) => [sku, currency, (amountMinor / 10 ** digitsOf(currency)).toFixed(digitsOf(currency))])));
}

const editors = (handler: (c: Ctx) => Promise<Response>) => (c: Context<AppEnv>) => { if (!canEditEsims(c)) throw requestFailed(403); return handler(c); };
export const esimDraftPages = new Hono<AppEnv>()
  .post("/", editors(copyFromForm))
  .get("/:id", (c) => showDraft(c))
  .post("/:id", editors(editFromForm))
  .get("/:id/prices.csv", downloadDraft);
