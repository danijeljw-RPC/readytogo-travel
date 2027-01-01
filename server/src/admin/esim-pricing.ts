import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { families, type Family } from "../esim/items.ts";
import { acceptMargin, countMargins, listRules, type Margin, type MarginGroup, marginGroups, marginsAt, type Rule, type RuleInput, saveRule, suggestPrices, withdrawAcceptance } from "../esim/pricing.ts";
import { exactUnits } from "../esim/uploads.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { enterRate, ratesAt, readRates } from "../fx/rates.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { formatDate, sydneyTime, time } from "../lib/dates.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { cost, minor, percent } from "./esim-layout.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { canEditEsims, canPublishEsims, code, empty, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { aud, none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Where staff say how prices are suggested, keep the exchange rates and look after margins. None of it changes what a customer pays.

const area = "/staff/esims/pricing";
const marginArea = "/staff/esims/margins";
const messages: Record<string, string> = {
  currency_invalid: "Enter a currency code, such as AUD.", family_invalid: "Choose a family.", markup_invalid: "Enter a markup from 0 to 10,000 percent.", percent_invalid: "Enter percentages with up to two decimals. Fees and points can be at most 50, the margin 99.",
  percent_impossible: "The margin, fees and points together must be less than 100 percent.", amount_invalid: "Enter amounts with the decimals of their currency.", rounding_invalid: "The ending must be less than the step.", reason_invalid: "Enter a reason of up to 500 characters.",
  nothing_to_suggest: "No published product has both a rule and a known cost in this currency.", rates_stale: "The exchange rates are too old. Read or enter them first.", rate_invalid: "Enter a rate above zero, such as 1.5320.", rate_currency_invalid: "Choose two different currencies. The first needs a rate already, and the second cannot be EUR.",
  not_connected: "Reading the bank's rates is switched off.", bank_failed: "The bank's rates could not be read. Try again later, or enter them.", margin_changed: "The margin has changed. Check it, then try again.",
};
const notices: Record<string, Notice> = { rule: ["The rule is saved."], withdrawn: ["The rule is withdrawn."], rate: ["The rate is saved."], read: ["The bank's rates are read."], accepted: ["The margin is accepted."], undone: ["The margin is no longer accepted."] };
const messageFor = (problem: string) => notice([messages[problem] ?? words(problem), true]);
const text = (amount: number, currency: string) => (amount / 10 ** digitsOf(currency)).toFixed(digitsOf(currency));

const ruleFields = ["currency", "family", "markup", "margin", "minimum", "step", "ending", "fee", "fixed", "reward", "reason"] as const;
type RuleForm = Record<(typeof ruleFields)[number], string>;
const emptyRule: RuleForm = { currency: "", family: "", markup: "", margin: "", minimum: "", step: "", ending: "", fee: "", fixed: "", reward: "", reason: "" };
const formOf = (rule: Rule): RuleForm => ({
  currency: rule.currency, family: rule.family ?? "", markup: String(rule.markupPercent), margin: String(rule.minimumMarginPercent), minimum: text(rule.minimumMinor, rule.currency), step: text(rule.roundTo, rule.currency), ending: text(rule.roundEnding, rule.currency),
  fee: String(rule.feePercent), fixed: text(rule.feeMinor, rule.currency), reward: String(rule.rewardPercent), reason: "",
});
function ruleOf(form: RuleForm): RuleInput | string {
  const currency = form.currency.toUpperCase();
  if (!isCurrency(currency)) return "currency_invalid";
  if (form.family && !families.includes(form.family as Family)) return "family_invalid";
  const percentOf = (typed: string) => (typed === "" ? 0 : /^\d{1,5}(\.\d{1,2})?$/.test(typed) ? Number(typed) : Number.NaN);
  const amountOf = (typed: string, otherwise: number) => (typed === "" ? otherwise : exactUnits(typed, digitsOf(currency)) ?? Number.NaN);
  if (form.markup === "") return "markup_invalid";
  return {
    currency, family: (form.family || null) as Family | null, markupPercent: percentOf(form.markup), minimumMarginPercent: percentOf(form.margin), minimumMinor: amountOf(form.minimum, 1), roundTo: amountOf(form.step, 1), roundEnding: amountOf(form.ending, 0),
    feePercent: percentOf(form.fee), feeMinor: amountOf(form.fixed, 0), rewardPercent: percentOf(form.reward), isWithdrawn: false, reason: form.reason,
  };
}
const input = (name: string, label: string, value: string, options = html``) => html`<label for="${name}">${label}</label><input id="${name}" name="${name}" value="${value}" autocomplete="off" ${options}>`;
const familyChoice = (id: string, chosen: string) => html`<label for="${id}">Family</label><select id="${id}" name="family"><option value="">All</option>${families.map((family) => html`<option${family === chosen ? html` selected` : ""}>${family}</option>`)}</select>`;
const decimal = html`inputmode="decimal" maxlength="20"`;
const currencyLimits = html`maxlength="3" required`;
const formId = (c: Ctx) => html`<input type="hidden" name="form" value="${uuidv7(c.get("services").now())}">`;

async function showPricing(c: Ctx, problem?: string, typed: RuleForm = emptyRule) {
  const { db, now, fx } = c.get("services");
  const [rules, rates] = [await listRules(db), await ratesAt(db, now())];
  const asked = rules.find(({ id }) => String(id) === c.req.query("rule"));
  const form = asked && !problem ? formOf(asked) : typed;
  const saved = noticeIn(c, notices);
  const canEdit = canEditEsims(c);
  return page(c, "Rules and rates", html`<p><a href="/staff/esims/prices">eSIM prices</a></p>
<h1>Rules and rates</h1>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
${canEdit && rules.length > 0 ? html`<form class="panel" method="post" action="${area}/suggest">${formId(c)}<h2>Suggest prices</h2>
${input("suggest-currency", "Currency", "", currencyLimits)}${familyChoice("suggest-family", "")}<button class="primary" type="submit">Make a draft</button></form>` : ""}
<h2>Pricing rules</h2>
${rules.length === 0 ? empty("No rules.") : table(["Currency", "Family", "Markup", "Least margin", "Least price", "Rounded up to", "Assumed fees", "Assumed points", "Changed", ""], rules.map((rule) => [
    rule.currency, rule.family ?? "All", percent(rule.markupPercent), percent(rule.minimumMarginPercent), minor(rule.currency, rule.minimumMinor), `${text(rule.roundTo, rule.currency)}, ending ${text(rule.roundEnding, rule.currency)}`,
    html`${percent(rule.feePercent)} + ${minor(rule.currency, rule.feeMinor)}`, percent(rule.rewardPercent), `${time(rule.createdAt)} (${rule.createdBy}): ${rule.reason}`, canEdit ? html`<a href="${area}?rule=${rule.id}#rule">Change</a>` : ""]))}
${canEdit ? html`<form class="panel" id="rule" method="post" action="${area}/rules">${formId(c)}<h2>${asked ? "Change the rule" : "Add a rule"}</h2>
${input("currency", "Currency", form.currency, currencyLimits)}${familyChoice("family", form.family)}
${input("markup", "Markup on the cost, in percent", form.markup, html`${decimal} required`)}${input("margin", "Least margin after expenses, in percent", form.margin, decimal)}${input("minimum", "Least price", form.minimum, decimal)}
${input("step", "Round up in steps of", form.step, decimal)}${input("ending", "Ending in", form.ending, decimal)}
${input("fee", "Assumed payment fee, in percent", form.fee, decimal)}${input("fixed", "Assumed fixed payment fee", form.fixed, decimal)}${input("reward", "Assumed cost of points, in percent", form.reward, decimal)}
${input("reason", "Reason", form.reason, html`maxlength="500" required`)}
<div class="actions"><button class="primary" type="submit">Save</button>${asked ? html`<button type="submit" name="withdraw" value="yes">Withdraw</button>` : ""}</div></form>` : ""}
<h2>Exchange rates</h2>
${canEdit && fx.fetch ? html`<form class="actions" method="post" action="${area}/rates/read"><button type="submit">Read the bank's rates</button></form>` : ""}
${rates.length === 0 ? empty("No exchange rates.") : table(["Currency", "For 1 EUR", "Day", "From"], rates.map((rate) => [rate.currency, rate.perEur, html`${formatDate(rate.asOf)} ${rate.isStale ? pill("Too old", "bad") : ""}`, rate.source === "ECB" ? "European Central Bank" : "Staff"]))}
${canEdit ? html`<form class="panel" method="post" action="${area}/rates"><h2>Enter a rate</h2>
${input("base", "1 of this currency", "", currencyLimits)}${input("rate", "is", "", html`${decimal} required`)}${input("rate-currency", "of this currency", "", currencyLimits)}
${input("rate-reason", "Where the rate is from", "", html`maxlength="500" required`)}<button type="submit">Save</button></form>` : ""}`, problem ? 400 : 200);
}

async function saveRuleFromForm(c: Ctx) {
  const form = await readForm(c, [...ruleFields, "withdraw", "form"] as const);
  const rule = ruleOf(form);
  if (typeof rule === "string") return showPricing(c, rule, form);
  if (!isUuid(form.form)) throw requestFailed(400);
  const change = { ...rule, isWithdrawn: form.withdraw === "yes" };
  const { subject } = signedIn(c);
  const problem = await saveRule(c.get("services"), subject, change, requestIdFor(form.form, subject, change));
  return problem ? showPricing(c, problem, form) : c.redirect(`${area}?done=${change.isWithdrawn ? "withdrawn" : "rule"}`, 303);
}
async function suggestFromForm(c: Ctx) {
  const form = await readForm(c, ["suggest-currency", "family", "form"] as const);
  if (!isUuid(form.form)) throw requestFailed(400);
  if (form.family && !families.includes(form.family as Family)) return showPricing(c, "family_invalid");
  const [currency, family] = [form["suggest-currency"].toUpperCase(), (form.family || null) as Family | null];
  const { subject } = signedIn(c);
  const done = await suggestPrices(c.get("services"), subject, requestIdFor(form.form, subject, { currency, family }), currency, family);
  return typeof done === "string" ? showPricing(c, done) : c.redirect(`/staff/esims/prices/preview?draft=${done.draftId}`, 303);
}
async function enterRateFromForm(c: Ctx) {
  const form = await readForm(c, ["base", "rate", "rate-currency", "rate-reason"] as const);
  const problem = await enterRate(c.get("services"), signedIn(c).subject, { base: form.base.toUpperCase(), rate: form.rate, currency: form["rate-currency"].toUpperCase(), reason: form["rate-reason"] });
  return problem ? showPricing(c, problem) : c.redirect(`${area}?done=rate`, 303);
}
async function readRatesNow(c: Ctx) {
  const problem = await readRates(c.get("services"));
  return problem ? showPricing(c, problem) : c.redirect(`${area}?done=read`, 303);
}

const groupNames: Record<MarginGroup, string> = { low: "Too low", accepted: "Accepted", unknown: "Without a known cost", all: "All" };
async function showMargins(c: Ctx, problem?: string) {
  const { db, now } = c.get("services");
  const typed = c.req.query("at") ?? "";
  const then = typed ? sydneyTime(typed) : null;
  const wanted = c.req.query("currency")?.trim().toUpperCase() ?? "";
  const currency = isCurrency(wanted) ? wanted : null;
  const at = then ?? now();
  const asked = c.req.query("show") as MarginGroup;
  const group = Object.hasOwn(marginGroups, asked) ? asked : "low";
  const shown = numberIn(c, "page") ?? 1;
  const [counts, rows] = [await countMargins(db, at, currency), await marginsAt(db, at, currency, group, (shown - 1) * pageSize, pageSize + 1)];
  const address = (change: Record<string, string>) => `${marginArea}?${new URLSearchParams({ ...(then ? { at: typed } : {}), ...(currency ? { currency } : {}), show: group, ...change })}`;
  const saved = noticeIn(c, notices);
  const canAccept = canPublishEsims(c) && !then && (group === "low" || group === "accepted");
  const decide = (row: Margin) => html`<details><summary>${group === "low" ? "Accept" : "Stop accepting"}</summary><form method="post" action="${marginArea}/${group === "low" ? "accept" : "withdraw"}">
<input type="hidden" name="product" value="${row.productId}"><input type="hidden" name="currency" value="${row.currency}"><input type="hidden" name="amount" value="${row.amountMinor}"><input type="hidden" name="left" value="${row.leftPercent}">
<label for="reason-${row.productId}-${row.currency}">Reason</label><input id="reason-${row.productId}-${row.currency}" name="reason" maxlength="500" autocomplete="off" required><button type="submit">Save</button></form></details>`;
  return page(c, "eSIM margins", html`<p><a href="/staff/esims/prices">eSIM prices</a></p>
<h1>eSIM margins</h1>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
${typed && !then ? notice(["Enter a date and time that exist in Sydney.", true]) : ""}
${counts.stale > 0 ? notice([`${counts.stale} margins use exchange rates that are too old.`, true]) : ""}
<form class="lookup" method="get" action="${marginArea}"><label for="at">Date and time in Sydney</label><div><input id="at" name="at" type="datetime-local" value="${then ? typed : ""}"><input name="currency" aria-label="Currency" placeholder="Currency" value="${currency ?? ""}" maxlength="3" autocomplete="off"><button type="submit">Show</button></div></form>
<nav class="views" aria-label="Margins">${(Object.keys(marginGroups) as MarginGroup[]).map((name) => html`<a href="${address({ show: name })}"${name === group ? html` aria-current="page"` : ""}>${groupNames[name]} (${counts[name]})</a>`)}</nav>
${rows.length === 0 ? empty("No prices here.") : table(["SKU", "Price", "In AUD", "Cost", "Margin", "After expenses", "Least", "Rate of", ...(canAccept ? [""] : [])], rows.slice(0, pageSize).map((row) => [
    code(row.sku), minor(row.currency, row.amountMinor), aud(row.priceAud), cost(row.costCurrency, row.cost), percent(row.marginPercent), percent(row.leftPercent), percent(row.minimumPercent),
    row.rateAsOf && row.costCurrency !== row.currency ? html`${formatDate(row.rateAsOf)} ${row.isStale ? pill("Too old", "bad") : ""}` : none, ...(canAccept ? [decide(row)] : [])]))}
${pageLinks((next) => address({ page: String(next) }), shown, rows.length > pageSize)}`, problem ? 400 : 200);
}
async function decideMargin(c: Ctx, isAccepted: boolean) {
  const form = await readForm(c, ["product", "currency", "amount", "left", "reason"] as const);
  if (!isUuid(form.product) || !isCurrency(form.currency) || !/^\d{1,16}$/.test(form.amount) || !/^-?\d{1,12}(\.\d{1,2})?$/.test(form.left)) throw requestFailed(400);
  const [services, { subject }] = [c.get("services"), signedIn(c)];
  const problem = isAccepted ? await acceptMargin(services, subject, { productId: form.product, currency: form.currency, amountMinor: Number(form.amount), leftPercent: Number(form.left), reason: form.reason })
    : await withdrawAcceptance(services, subject, form.product, form.currency, form.reason);
  return problem ? showMargins(c, problem) : c.redirect(`${marginArea}?done=${isAccepted ? "accepted" : "undone"}`, 303);
}

const only = (may: (c: Ctx) => boolean, handler: (c: Ctx) => Promise<Response>) => (c: Context<AppEnv>) => { if (!may(c)) throw requestFailed(403); return handler(c); };
export const esimPricingPages = new Hono<AppEnv>()
  .get("/", (c) => showPricing(c))
  .post("/rules", only(canEditEsims, saveRuleFromForm))
  .post("/suggest", only(canEditEsims, suggestFromForm))
  .post("/rates", only(canEditEsims, enterRateFromForm))
  .post("/rates/read", only(canEditEsims, readRatesNow));
export const esimMarginPages = new Hono<AppEnv>()
  .get("/", (c) => showMargins(c))
  .post("/accept", only(canPublishEsims, (c) => decideMargin(c, true)))
  .post("/withdraw", only(canPublishEsims, (c) => decideMargin(c, false)));
