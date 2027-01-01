import { Hono } from "hono";
import { html } from "hono/html";
import { type Version, versionsOf } from "../esim/catalogue.ts";
import {
  accountOf, approveImport, checkPrices, discardImport, findImport, findRow, type Import, type ImportRow, type ImportStatus, lastPriceCheck, listImports, missingFrom, previewKey, type PriceCheck, rowGroups, rowsOf, startImport,
} from "../esim/imports.ts";
import type { Item } from "../esim/items.ts";
import { type AppEnv, type Ctx, pathId, signedIn } from "../lib/api.ts";
import { time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { SupplierError } from "../suppliers/http.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import { readForm, textField } from "./forms.ts";
import { canEditEsims, canPublishEsims, code, empty, facts, type Html, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Where staff read the supplier's eSIM catalogue, see what would change and publish it. The role to look is checked where these pages are mounted, the others here.

const area = "/staff/esims";
const tones: Record<ImportStatus, string> = { Reading: "wait", Comparing: "wait", Ready: "wait", Approved: "wait", Published: "good", Failed: "bad", Discarded: "plain" };
const statusPill = (status: ImportStatus) => pill(status, tones[status]);
const scopeText = ({ scope, sku }: Import) => (scope === "Catalogue" ? "Catalogue" : code(sku!));
const amounts = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const cost = (currency: string | null, amount: number | null) => (amount === null ? none : html`<span class="nowrap">${currency} ${amounts.format(amount)}</span>`);
const isSku = (typed: string) => /^[!-~]{1,200}$/.test(typed);

const messages: Record<string, string> = {
  not_connected: "eSIM Go is not connected.", prices_unchecked: "Check the supplier's prices first.", read_recently: "The catalogue was read less than an hour ago.",
  import_not_ready: "The status has changed. Check it, then try again.", import_changed: "The import has changed. Check it, then try again.",
  sku_invalid: "Enter the SKU exactly as the supplier writes it.", currency_invalid: "Enter a currency code, such as USD.", expected_invalid: "Enter the price from the rate sheet, such as 1.50.",
  reason_invalid: "Enter a reason of up to 500 characters.", supplier_notfound: "eSIM Go has no product with this SKU.",
  supplier_failed: "eSIM Go did not answer. Try again.", supplier_unauthorised: "eSIM Go refused the key.",
};
const failures: Record<string, string> = {
  changed_since_preview: "The catalogue changed after the preview", organisation_changed: "The organisation or its currency has changed", catalogue_empty: "The catalogue is empty", pages_repeat: "The supplier repeats its pages",
  answer_not_a_list: "The answer is not a catalogue", another_product_answered: "The supplier answered with another product", supplier_notfound: "The supplier has no product with this SKU",
  supplier_unauthorised: "The supplier refused the key", supplier_unavailable: "The supplier did not answer",
};
const notices: Record<string, Notice> = { approved: ["The import is approved."], discarded: ["The import is discarded."], checked: ["The prices match."] };

const checkFacts = (check: PriceCheck) => facts([
  ["Organisation", check.organisation ?? none], ["Currency", check.organisationCurrency ?? none], ["SKU", code(check.sku)], ["Rate sheet", cost(check.currency, check.expected)],
  ["Supplier's answer", check.answered === null ? none : amounts.format(check.answered)], ["Unit", check.unit === null ? none : check.unit === "Major" ? check.currency : `1/100 ${check.currency}`],
  ["Checked by", check.createdBy], ["Checked", time(check.createdAt)],
]);

async function showImports(c: Ctx, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db, now, esims } = c.get("services");
  const shown = numberIn(c, "page") ?? 1;
  const check = esims.supplier ? await lastPriceCheck(db, await accountOf(db, esims.supplier, now())) : undefined;
  const imports = await listImports(db, (shown - 1) * pageSize, pageSize + 1);
  const saved = noticeIn(c, notices);
  const canEdit = canEditEsims(c) && esims.supplier !== null;
  return page(c, "eSIM imports", html`<h1>eSIM imports</h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${esims.supplier ? "" : notice([messages.not_connected!, true])}
${canEdit && check?.unit ? html`<div class="actions"><form method="post" action="${area}/imports"><button class="primary" type="submit">Read the catalogue</button></form></div>
<form class="lookup" method="post" action="${area}/imports"><label for="sku">SKU</label>
<div><input id="sku" name="sku" maxlength="200" autocomplete="off" spellcheck="false" required><button type="submit">Read one product</button></div></form>` : ""}
${esims.supplier ? html`<section class="panel"><div class="title"><h2>Supplier's prices</h2>${pill(check?.unit ? "Match" : check ? "Do not match" : "Not checked", check?.unit ? "good" : "bad")}</div>
${check ? checkFacts(check) : ""}
${canEdit ? html`<details${check?.unit ? "" : html` open`}><summary>Check the prices</summary><form method="post" action="${area}/price-check">
<label for="check-sku">SKU</label><input id="check-sku" name="sku" maxlength="200" autocomplete="off" spellcheck="false" required>
<label for="currency">Currency</label><input id="currency" name="currency" maxlength="3" value="USD" autocomplete="off" required>
<label for="expected">Price on the rate sheet</label><input id="expected" name="expected" inputmode="decimal" maxlength="20" autocomplete="off" required>
<button type="submit">Check</button></form></details>` : ""}</section>` : ""}
${imports.length === 0 ? empty("No imports yet.") : table(["Started", "Scope", "Status", "New", "Changed", "Held back", "Started by"], imports.slice(0, pageSize).map((one) => [
    html`<a href="${area}/imports/${one.id}">${time(one.createdAt)}</a>`, scopeText(one), statusPill(one.status), String(one.added), String(one.changed), String(one.held), one.createdBy ?? "Schedule"]))}
${pageLinks((number) => `${area}?page=${number}`, shown, imports.length > pageSize)}`, status);
}

async function checkFromForm(c: Ctx) {
  const form = await readForm(c, ["sku", "currency", "expected"]);
  const currency = form.currency.toUpperCase();
  const expected = /^\d{1,9}(\.\d{1,6})?$/.test(form.expected) ? Number(form.expected) : 0;
  const problem = !isSku(form.sku) ? "sku_invalid" : !/^[A-Z]{3}$/.test(currency) ? "currency_invalid" : expected <= 0 ? "expected_invalid" : null;
  if (problem) return showImports(c, problem, 400);
  try {
    const check = await checkPrices(c.get("services"), signedIn(c).subject, { sku: form.sku, currency, expected });
    if (check === "not_connected") return showImports(c, check, 409);
    return c.redirect(check.unit ? `${area}?done=checked` : area, 303);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return showImports(c, error.kind === "NotFound" ? "supplier_notfound" : error.kind === "Unauthorised" ? "supplier_unauthorised" : "supplier_failed", 409);
  }
}

async function startFromForm(c: Ctx) {
  const sku = await textField(c, "sku");
  if (sku && !isSku(sku)) return showImports(c, "sku_invalid", 400);
  const started = await startImport(c.get("services"), signedIn(c).subject, sku || null);
  if (typeof started === "string") return showImports(c, started, 409);
  return c.redirect(`${area}/imports/${started.id}`, 303);
}

const find = async (c: Ctx): Promise<Import> => {
  const found = await findImport(c.get("services").db, pathId(c, "id"));
  if (!found) throw requestFailed(404);
  return found;
};
const groupNames = { new: "New", changed: "Changed", costs: "New cost", held: "Held back", missing: "Not at the supplier" } as const;
type Group = keyof typeof groupNames;
const isRowGroup = (group: Group): group is keyof typeof rowGroups => group !== "missing";

async function showImport(c: Ctx, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db, now } = c.get("services");
  const one = await find(c);
  const missing = await missingFrom(db, one.id, now());
  const counts: Record<Group, number> = { new: one.added, changed: one.changed, costs: one.recosted, held: one.held, missing: missing.length };
  const groups = Object.keys(groupNames) as Group[];
  const asked = c.req.query("show");
  if (asked !== undefined && !Object.hasOwn(groupNames, asked)) throw requestFailed(404);
  const group = (asked as Group | undefined) ?? groups.find((name) => counts[name] > 0) ?? "new";
  const shown = numberIn(c, "page") ?? 1;
  const path = `${area}/imports/${one.id}`;
  const rows = isRowGroup(group) ? await rowsOf(db, one.id, group, (shown - 1) * pageSize, pageSize) : [];
  const saved = noticeIn(c, notices);
  const isDecidable = one.status === "Ready";
  const nameOf = (row: ImportRow) => html`<a href="${path}/rows/${row.number}">${row.sku === null ? "No SKU" : code(row.sku)}</a>`;
  return page(c, "eSIM import", html`<p><a href="${area}">eSIM imports</a></p>
<div class="title"><h1>Import</h1>${statusPill(one.status)}</div>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : one.failure ? notice([failures[one.failure] ?? words(one.failure), true]) : ""}
<section class="panel">${facts([
    ["Scope", scopeText(one)], ["Started", time(one.createdAt)], ["Started by", one.createdBy ?? "Schedule"], ["Read", one.readAt ? time(one.readAt) : none],
    ...(one.scope === "Catalogue" ? [["Pages", String(one.pagesRead)], ["Complete", one.isComplete ? "Yes" : "No"]] as [string, string][] : []), ["Unchanged", String(one.same)],
    ...(one.decidedAt ? [["Decided by", one.decidedBy!], ["Decided", time(one.decidedAt)], ["Reason", one.reason!]] as [string, string][] : []),
  ])}</section>
${isDecidable && canPublishEsims(c) && one.added + one.changed + one.same > 0 ? html`<form class="panel" method="post" action="${path}/approve"><input type="hidden" name="key" value="${await previewKey(db, one.id)}">
<label for="reason">Reason</label><input id="reason" name="reason" maxlength="500" autocomplete="off" required><button class="primary" type="submit">Publish</button></form>` : ""}
${["Reading", "Comparing", "Ready"].includes(one.status) && canEditEsims(c) ? html`<details><summary>Discard</summary><form method="post" action="${path}/discard">
<label for="discard-reason">Reason</label><input id="discard-reason" name="reason" maxlength="500" autocomplete="off" required><button type="submit">Discard the import</button></form></details>` : ""}
<nav class="views" aria-label="Products">${groups.map((name) => html`<a href="${path}?show=${name}"${name === group ? html` aria-current="page"` : ""}>${groupNames[name]} (${counts[name]})</a>`)}</nav>
${counts[group] === 0 ? empty("No products here.") : isRowGroup(group)
    ? table(["SKU", "Name", "Cost now", "New cost", ...(group === "held" ? ["Problem"] : [])], rows.map((row) => [nameOf(row), row.item?.name ?? none, cost(row.currency, row.lastCost), cost(row.currency, row.cost),
      ...(group === "held" ? [row.problems.map(words).join(", ")] : [])]))
    : table(["SKU", "Name"], missing.slice((shown - 1) * pageSize, shown * pageSize).map(({ sku, name }) => [code(sku), name]))}
${pageLinks((number) => `${path}?show=${group}&page=${number}`, shown, counts[group] > shown * pageSize)}`, status);
}

const yesNo = (value: boolean | null) => (value === null ? "Not known" : value ? "Yes" : "No");
const known = (value: string | number | null) => (value === null ? "Not known" : String(value));
const many = (values: string[] | null) => (values === null ? "Not known" : values.join(", ") || "None");
/** An item in words, one line for each thing that can differ. */
const describeItem = (item: Item): [name: string, value: string][] => [
  ["Name", item.name], ["Description", known(item.description)], ["Groups", many(item.groups)], ["Family", known(item.family)], ["Tier", known(item.tier)], ["Profile", known(item.profile)], ["Days", known(item.validityDays)],
  ["Activation", item.activation ? words(item.activation) : "Not known"],
  ["Allowances", many(item.allowances.map(({ service, usedIn, amount, isUnlimited }) =>
    `${service}: ${isUnlimited ? "unlimited" : amount === null ? "not known" : `${amount}${service === "Data" ? " MB" : service === "Voice" ? " minutes" : ""}`}${usedIn ? ` (${usedIn.toLowerCase()})` : ""}`))],
  ["High speed", item.highSpeed ? `${item.highSpeed.megabytes} MB per ${item.highSpeed.per.toLowerCase()}` : "Not known"], ["Speed after that", item.throttleKbps === null ? "Not known" : `${item.throttleKbps} kbps`],
  ["Hotspot", yesNo(item.hotspot)], ["Technologies", many(item.technologies)],
  ["Countries", many(item.countries.filter(({ kind }) => kind === "Base").map(({ name, code: iso }) => `${name} (${iso})`))],
  ["Roaming", item.hasRoaming ? many(item.countries.filter(({ kind }) => kind === "Roaming").map(({ name, code: iso }) => `${name} (${iso})`)) : "Not known"],
  ["Networks", many(item.countries.flatMap(({ code: iso, networks }) => (networks ?? [{ name: "not known", tadig: null, mccMnc: [], technologies: null, certainty: "Confirmed" }]).map(({ name, tadig, mccMnc, technologies, certainty }) =>
    `${iso}: ${[name, tadig, ...mccMnc, ...technologies ?? []].filter(Boolean).join(" ")}${certainty === "Possible" ? " (possible)" : ""}`)))],
  ["Languages", many(item.translations.map(({ locale }) => locale))],
];

async function showRow(c: Ctx) {
  const { db } = c.get("services");
  const one = await find(c);
  const number = Number(/^[1-9]\d{0,8}$/.exec(c.req.param("number") ?? "")?.[0] ?? 0);
  const row = await findRow(db, one.id, number);
  if (!row) throw requestFailed(404);
  const before: Version | undefined = row.baseVersionId === null ? undefined : (await versionsOf(db, [row.baseVersionId])).get(row.baseVersionId);
  const old = before && new Map(describeItem(before));
  const mark = (text: string, isNew: boolean): Html | string => (isNew ? html`<strong>${text}</strong>` : text);
  return page(c, "eSIM product", html`<p><a href="${area}/imports/${one.id}">Import</a></p>
<h1>${row.item?.name ?? row.sku ?? "No SKU"}</h1>
${row.problems.length > 0 ? notice([row.problems.map(words).join(", "), true]) : ""}
<section class="panel">${facts([["SKU", row.sku === null ? none : code(row.sku)], ["Cost now", cost(row.currency, row.lastCost)], ["New cost", cost(row.currency, row.cost)], ["Page", String(row.page)], ["Checksum", code(row.checksum)]])}</section>
${row.item === null ? "" : table(["Detail", ...(old ? ["Now"] : []), "New"], describeItem(row.item).map(([name, value]) => [name, ...(old ? [old.get(name)!] : []), mark(value, old !== undefined && old.get(name) !== value)]))}`);
}

async function decide(c: Ctx, step: "approve" | "discard") {
  const one = await find(c);
  const { reason, key } = await readForm(c, ["reason", "key"]);
  if (!reason || reason.length > 500) return showImport(c, "reason_invalid", 400);
  const { subject } = signedIn(c);
  const refused = step === "approve" ? await approveImport(c.get("services"), subject, one.id, { reason, key }) : await discardImport(c.get("services"), subject, one.id, reason);
  if (refused) return showImport(c, refused, 409);
  console.info(JSON.stringify({ message: "staff member decided on eSIM import", subject, importId: one.id, step }));
  return c.redirect(`${area}/imports/${one.id}?done=${step === "approve" ? "approved" : "discarded"}`, 303);
}

const withRole = (has: (c: Ctx) => boolean, act: (c: Ctx) => Promise<Response> | Response) => (c: Ctx) => {
  if (!has(c)) throw requestFailed(403);
  return act(c);
};
export const esimPages = new Hono<AppEnv>()
  .get("/", (c) => showImports(c))
  .post("/price-check", withRole(canEditEsims, checkFromForm))
  .post("/imports", withRole(canEditEsims, startFromForm))
  .get("/imports/:id", (c) => showImport(c))
  .get("/imports/:id/rows/:number", showRow)
  .post("/imports/:id/approve", withRole(canPublishEsims, (c) => decide(c, "approve")))
  .post("/imports/:id/discard", withRole(canEditEsims, (c) => decide(c, "discard")));
