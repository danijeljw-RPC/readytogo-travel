import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { versionsOf } from "../esim/catalogue.ts";
import { families, type Family } from "../esim/items.ts";
import { listDrafts, listRegions } from "../esim/prices.ts";
import { browse, costHistory, findProduct, type Gap, gaps, hasCustom, isStopped, listStops, priceHistory, priceLines, type ProductFilter, publicationHistory, publishProduct, stopSales, type StopTarget } from "../esim/shop.ts";
import { isCurrency } from "../lib/currencies.ts";
import { type AppEnv, type Ctx, pathId, signedIn } from "../lib/api.ts";
import { time } from "../lib/dates.ts";
import { isUuid } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { cost, describeItem, minor, percent } from "./esim-layout.ts";
import { readForm } from "./forms.ts";
import { canPublishEsims, code, empty, facts, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Where staff find any eSIM, see what it costs and sells for, and take it out of the shop.

const area = "/staff/esims/products";
const pricesArea = "/staff/esims/prices";
const historyShown = 20;
const messages: Record<string, string> = { reason_invalid: "Enter a reason of up to 500 characters.", product_changed: "The product has changed. Check it, then try again." };
const notices: Record<string, Notice> = { stopped: ["Sales are stopped."], resumed: ["Sales go on."], published: ["The product is published."], withdrawn: ["The product is withdrawn."] };
const messageFor = (problem: string) => notice([messages[problem] ?? words(problem), true]);

const textIn = (c: Ctx, name: string, most: number) => (c.req.query(name) ?? "").replaceAll("\0", "").trim().slice(0, most);
/** What cannot be a filter is no filter. */
function filterIn(c: Ctx): ProductFilter {
  const [country, family, gap, margin, currency, draft] = [textIn(c, "country", 10).toUpperCase(), textIn(c, "family", 20), textIn(c, "gap", 20), textIn(c, "margin", 8), textIn(c, "currency", 3).toUpperCase(), textIn(c, "draft", 36)];
  return {
    sku: textIn(c, "sku", 200) || null, country: /^[A-Z0-9-]{2,10}$/.test(country) ? country : null, region: textIn(c, "region", 100) || null, family: families.includes(family as Family) ? family as Family : null,
    gap: Object.hasOwn(gaps, gap) ? gap as Gap : null, marginBelow: /^-?\d{1,4}(\.\d{1,2})?$/.test(margin) ? Number(margin) : null, currency: isCurrency(currency) ? currency : "AUD", draftId: isUuid(draft) ? draft : null,
  };
}
const option = (value: string, text: string, chosen: string | null) => html`<option value="${value}"${value === chosen ? html` selected` : ""}>${text}</option>`;
const stopForm = (action: string, isStopped: boolean, label: string) => html`<details><summary>${label}</summary><form method="post" action="${action}"><input type="hidden" name="stop" value="${isStopped ? "no" : "yes"}">
<label for="stop-reason">Reason</label><input id="stop-reason" name="reason" maxlength="500" autocomplete="off" required><button type="submit">${label}</button></form></details>`;

async function showProducts(c: Ctx, problem?: string) {
  const { db, now } = c.get("services");
  const filter = filterIn(c);
  const shown = numberIn(c, "page") ?? 1;
  const [rows, regions, drafts, areStopped, stops] = [await browse(db, now(), filter, (shown - 1) * pageSize, pageSize + 1), await listRegions(db), await listDrafts(db, 0, pageSize), await isStopped(db, "All"), await listStops(db, historyShown)];
  const areCustomStopped = await hasCustom(db) ? await isStopped(db, "Custom") : null;
  const address = (next: number) => {
    const { sku, country, region, family, gap, marginBelow, currency, draftId } = filter;
    const values = { sku, country, region, family, gap, margin: marginBelow?.toString(), currency, draft: draftId, page: String(next) };
    return `${area}?${new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])))}`;
  };
  const saved = noticeIn(c, notices);
  return page(c, "eSIM products", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>eSIM products</h1><div class="actions"><a class="button" href="${pricesArea}">Prices</a></div></div>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
${areStopped ? notice(["All eSIM sales are stopped.", true]) : ""}
${areCustomStopped ? notice(["Custom bundles are not on sale.", true]) : ""}
${canPublishEsims(c) ? html`${stopForm(`${area}/stop`, areStopped, areStopped ? "Let all sales go on" : "Stop all sales")}${areCustomStopped === null ? "" : stopForm(`${area}/stop-custom`, areCustomStopped, areCustomStopped ? "Sell custom bundles" : "Stop selling custom bundles")}` : ""}
<form class="panel" method="get" action="${area}">
<label for="sku">SKU</label><input id="sku" name="sku" value="${filter.sku ?? ""}" maxlength="200" autocomplete="off" spellcheck="false">
<label for="country">Country code</label><input id="country" name="country" value="${filter.country ?? ""}" maxlength="10" autocomplete="off">
<label for="region">Region</label><select id="region" name="region">${option("", "All", filter.region)}${regions.map((region) => option(region, region, filter.region))}</select>
<label for="family">Family</label><select id="family" name="family">${option("", "All", filter.family)}${families.map((family) => option(family, family, filter.family))}</select>
<label for="gap">Missing</label><select id="gap" name="gap">${option("", "Anything", filter.gap)}${Object.entries(gaps).map(([name, text]) => option(name, text, filter.gap))}</select>
<label for="margin">Less left than, in percent</label><input id="margin" name="margin" value="${filter.marginBelow ?? ""}" inputmode="decimal" maxlength="8" autocomplete="off">
<label for="currency">Currency</label><input id="currency" name="currency" value="${filter.currency}" maxlength="3" autocomplete="off">
<label for="draft">Proposed by</label><select id="draft" name="draft">${option("", "Pricing rules", filter.draftId)}${drafts.map(({ id, name }) => option(id, name, filter.draftId))}</select>
<button class="primary" type="submit">Find</button></form>
${rows.length === 0 ? empty("No products found.") : table(["SKU", "Name", "Status", "Cost", `Price in ${filter.currency}`, "Proposed", "After expenses"], rows.slice(0, pageSize).map((row) => [
    html`<a href="${area}/${row.productId}">${code(row.sku)}</a>`, html`${row.name}${row.family ? html`<br>${row.family}` : ""}`, html`<div class="pills">${row.isPublished ? pill("Published", "good") : pill("Not published", "plain")}${row.isStopped ? pill("Stopped", "bad") : ""}</div>`,
    cost(row.costCurrency, row.cost), minor(filter.currency, row.amountMinor), minor(filter.currency, row.proposedMinor), html`${percent(row.leftPercent)} ${row.isLow ? pill("Low", "bad") : ""}`]))}
${pageLinks(address, shown, rows.length > pageSize)}
${stops.length === 0 ? "" : html`<h2>Stops</h2>${table(["What", "Change", "When", "Reason"], stops.map((stop) => [stop.sku ? code(stop.sku) : stop.isCustom ? "Custom bundles" : "All sales", stop.isStopped ? pill("Stopped", "bad") : pill("Went on", "good"), time(stop.createdAt), `${stop.reason} (${stop.createdBy})`]))}`}`, problem ? 400 : 200);
}

async function showProduct(c: Ctx, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db, now } = c.get("services");
  const at = now();
  const product = await findProduct(db, pathId(c, "id"), at);
  if (!product) throw requestFailed(404);
  const { productId, sku, publishedId, latestId } = product;
  const versions = await versionsOf(db, [...new Set([latestId, ...(publishedId ? [publishedId] : [])])]);
  const [latest, current] = [versions.get(latestId)!, publishedId ? versions.get(publishedId) : undefined];
  const isNewer = current !== undefined && publishedId !== latestId;
  const [lines, past, costs, published] = [await priceLines(db, productId, at), await priceHistory(db, productId, historyShown), await costHistory(db, productId, historyShown), await publicationHistory(db, productId, historyShown)];
  const old = isNewer ? new Map(describeItem(current)) : undefined;
  const path = `${area}/${productId}`;
  const saved = noticeIn(c, notices);
  const change = (to: "publish" | "withdraw", label: string) => html`<details><summary>${label}</summary><form method="post" action="${path}/${to}"><input type="hidden" name="published" value="${publishedId ?? ""}"><input type="hidden" name="latest" value="${latestId}">
<label for="${to}-reason">Reason</label><input id="${to}-reason" name="reason" maxlength="500" autocomplete="off" required><button type="submit">${label}</button></form></details>`;
  return page(c, sku, html`<p><a href="${area}">eSIM products</a></p>
<div class="title"><h1>${(current ?? latest).name}</h1><div class="pills">${current ? pill("Published", "good") : pill("Not published", "plain")}${product.isStopped ? pill("Stopped", "bad") : ""}</div></div>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
<section class="panel">${facts([["SKU", code(sku)], ["Supplier", `${product.issuer}, ${product.environment.toLowerCase()}`], ["Version", current ? `${current.number} of ${latest.number}` : `${latest.number}, not published`]])}</section>
${canPublishEsims(c) ? html`${publishedId === latestId ? "" : change("publish", `Publish version ${latest.number}`)}${current ? change("withdraw", "Withdraw") : ""}${stopForm(`${path}/stop`, product.isStoppedAlone, product.isStoppedAlone ? "Let sales go on" : "Stop sales")}` : ""}
<h2>Prices</h2>
${lines.length === 0 ? empty("No prices, rules or drafts.") : table(["Currency", "Cost", "Price now", "Suggested", "Drafts", "After expenses"], lines.map((line) => [
    line.currency, cost(line.costCurrency, line.cost), minor(line.currency, line.currentMinor), minor(line.currency, line.suggestedMinor),
    line.drafts.length === 0 ? none : html`${line.drafts.map((draft) => html`<div><a href="${pricesArea}/drafts/${draft.id}">${draft.name}</a>: ${minor(line.currency, draft.amountMinor)}</div>`)}`, html`${percent(line.leftPercent)} ${line.isLow ? pill("Low", "bad") : ""}`]))}
<h2>Details</h2>
${table(["Detail", ...(old ? ["Published"] : []), old ? "Latest" : "Value"], describeItem(latest).map(([name, value]) => [name, ...(old ? [old.get(name)!] : []), old && old.get(name) !== value ? html`<strong>${value}</strong>` : value]))}
${past.length === 0 ? "" : html`<h2>Earlier prices</h2>${table(["Price", "List", "From", "Until"], past.map((one) => [minor(one.currency, one.amountMinor), html`<a href="${pricesArea}/lists/${one.listId}">${one.listId}</a>`, time(one.startsAt), one.endsAt ? time(one.endsAt) : none]))}`}
${costs.length === 0 ? "" : html`<h2>Earlier costs</h2>${table(["Cost", "From", "When"], costs.map((one) => [cost(one.currency, one.amount), `${words(one.source)}${one.createdBy ? ` (${one.createdBy})` : ""}`, time(one.observedAt)]))}`}
${published.length === 0 ? "" : html`<h2>Publications</h2>${table(["Version", "When", "Reason"], published.map((one) => [one.number === null ? "Withdrawn" : String(one.number), time(one.startsAt), `${one.reason} (${one.createdBy})`]))}`}`, status);
}

async function publishFromForm(c: Ctx, isWithdrawal: boolean) {
  const productId = pathId(c, "id");
  const form = await readForm(c, ["published", "latest", "reason"] as const);
  const numbers = [form.published || "1", form.latest].every((typed) => /^[1-9]\d{0,14}$/.test(typed));
  if (!numbers) throw requestFailed(400);
  const seen = { publishedId: form.published ? Number(form.published) : null, latestId: Number(form.latest) };
  const { subject } = signedIn(c);
  const problem = await publishProduct(c.get("services"), subject, productId, isWithdrawal ? null : seen.latestId, seen, form.reason);
  if (problem) return showProduct(c, problem, problem === "product_changed" ? 409 : 400);
  return c.redirect(`${area}/${productId}?done=${isWithdrawal ? "withdrawn" : "published"}`, 303);
}
async function stopFromForm(c: Ctx, target: StopTarget) {
  const productId = typeof target === "string" ? null : target.productId;
  const { stop, reason } = await readForm(c, ["stop", "reason"] as const);
  if (stop !== "yes" && stop !== "no") throw requestFailed(400);
  const services = c.get("services");
  if (productId !== null && !await findProduct(services.db, productId, services.now())) throw requestFailed(404);
  const { subject } = signedIn(c);
  const problem = await stopSales(services, subject, target, stop === "yes", reason);
  if (problem) return productId === null ? showProducts(c, problem) : showProduct(c, problem, 400);
  console.info(JSON.stringify({ message: "staff member changed whether eSIMs are sold", subject, target, isStopped: stop === "yes" }));
  return c.redirect(`${productId === null ? area : `${area}/${productId}`}?done=${stop === "yes" ? "stopped" : "resumed"}`, 303);
}

const publishers = (handler: (c: Ctx) => Promise<Response>) => (c: Context<AppEnv>) => { if (!canPublishEsims(c)) throw requestFailed(403); return handler(c); };
export const esimProductPages = new Hono<AppEnv>()
  .get("/", (c) => showProducts(c))
  .post("/stop", publishers((c) => stopFromForm(c, "All")))
  .post("/stop-custom", publishers((c) => stopFromForm(c, "Custom")))
  .get("/:id", (c) => showProduct(c))
  .post("/:id/publish", publishers((c) => publishFromForm(c, false)))
  .post("/:id/withdraw", publishers((c) => publishFromForm(c, true)))
  .post("/:id/stop", publishers((c) => stopFromForm(c, { productId: pathId(c, "id") })));
