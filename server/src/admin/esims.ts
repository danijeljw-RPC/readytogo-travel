import { Hono } from "hono";
import { html } from "hono/html";
import { type Version, versionsOf } from "../esim/catalogue.ts";
import {
  accountOf, approveImport, checkPrices, discardImport, findImport, findRow, type Import, type ImportRow, type ImportStatus, lastPriceCheck, listImports, missingFrom, mostBytes, previewKey, type PriceCheck, rowGroups, rowsOf, startImport, startUpload,
} from "../esim/imports.ts";
import { families, type Family, type Item } from "../esim/items.ts";
import { digitsOf, formats, kinds, templates, type UploadFormat, type UploadKind } from "../esim/uploads.ts";
import { type AppEnv, type Ctx, pathId, readFile, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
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
const kindNames: Record<UploadKind, string> = { Items: "Products", Costs: "Our costs", Retail: "Selling prices" };
const scopeText = ({ source, kind, fileName, scope, sku }: Import) => (source === "Upload" ? `${kindNames[kind]}, ${fileName}` : scope === "Catalogue" ? "Catalogue" : code(sku!));
const minor = (currency: string | null, amount: number | null) => (amount === null || currency === null ? none : html`<span class="nowrap">${currency} ${(amount / 10 ** digitsOf(currency)).toFixed(digitsOf(currency))}</span>`);
const amounts = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const cost = (currency: string | null, amount: number | null) => (amount === null ? none : html`<span class="nowrap">${currency} ${amounts.format(amount)}</span>`);
const isSku = (typed: string) => /^[!-~]{1,200}$/.test(typed);

const messages: Record<string, string> = {
  not_connected: "eSIM Go is not connected.", prices_unchecked: "Check the supplier's prices first.", read_recently: "The catalogue was read less than an hour ago.",
  import_not_ready: "The status has changed. Check it, then try again.", import_changed: "The import has changed. Check it, then try again.",
  sku_invalid: "Enter the SKU exactly as the supplier writes it.", currency_invalid: "Enter a currency code, such as USD.", expected_invalid: "Enter the price from the rate sheet, such as 1.50.",
  upload_kind_required: "Choose what the file holds.", upload_format_unknown: "Choose a CSV, JSON or Excel (.xlsx) file.", upload_invalid: "An Excel file can only hold products. Give a currency for it, and for no other file.",
  upload_currency_required: "Enter the currency of the prices in the Excel file, such as USD.", upload_empty: "Choose a file.", upload_too_large: "The file is too large. Split it, or send it as CSV.",
  reason_invalid: "Enter a reason of up to 500 characters.", supplier_notfound: "eSIM Go has no product with this SKU.",
  supplier_failed: "eSIM Go did not answer. Try again.", supplier_unauthorised: "eSIM Go refused the key.",
};
const failures: Record<string, string> = {
  changed_since_preview: "The catalogue changed after the preview", organisation_changed: "The organisation or its currency has changed", catalogue_empty: "The catalogue is empty", pages_repeat: "The supplier repeats its pages",
  answer_not_a_list: "The answer is not a catalogue", another_product_answered: "The supplier answered with another product", supplier_notfound: "The supplier has no product with this SKU",
  file_gone: "The file is no longer there. Upload it again", file_empty: "The file has no lines", file_columns_unknown: "The file has columns that the template does not have", file_columns_missing: "The file misses columns of the template",
  file_row_too_long: "A line has more cells than there are columns", file_quotes_invalid: "A quotation mark is missing", file_not_text: "The file is not a text file", file_not_utf8: "The file is not saved as UTF-8", file_too_wide: "The file has too many columns",
  file_cell_too_long: "A cell is too long", file_not_excel: "The file is not an Excel file, or it is damaged", file_has_password: "The file has a password", file_too_large: "The file is too large", file_too_many_sheets: "The file has too many sheets",
  file_too_many_rows: "The file has too many lines", file_not_json: "The file is not valid JSON", file_not_a_list: "The JSON file is not a list", file_no_prices: "No sheet has both prices and codes",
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
  const check = esims.client ? await lastPriceCheck(db, await accountOf(db, esims, now())) : undefined;
  const imports = await listImports(db, (shown - 1) * pageSize, pageSize + 1);
  const saved = noticeIn(c, notices);
  const canEdit = canEditEsims(c) && esims.client !== null;
  return page(c, "eSIM imports", html`<div class="title"><h1>eSIM imports</h1>${canEditEsims(c) ? html`<a class="button" href="${area}/upload">Upload a file</a>` : ""}</div>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${esims.client ? "" : notice([messages.not_connected!, true])}
${canEdit && check?.unit ? html`<div class="actions"><form method="post" action="${area}/imports"><button class="primary" type="submit">Read the catalogue</button></form></div>
<form class="lookup" method="post" action="${area}/imports"><label for="sku">SKU</label>
<div><input id="sku" name="sku" maxlength="200" autocomplete="off" spellcheck="false" required><button type="submit">Read one product</button></div></form>` : ""}
${esims.client ? html`<section class="panel"><div class="title"><h2>Supplier's prices</h2>${pill(check?.unit ? "Match" : check ? "Do not match" : "Not checked", check?.unit ? "good" : "bad")}</div>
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

const showUpload = (c: Ctx, problem?: string) => page(c, "Upload", html`<p><a href="${area}">eSIM imports</a></p>
<h1>Upload a file</h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : ""}
<form class="panel" method="post" action="${area}/upload" enctype="multipart/form-data">
<label for="file">File (CSV, JSON or Excel)</label><input id="file" name="file" type="file" accept=".csv,.json,.xlsx" required>
<fieldset><legend>Contents</legend>${kinds.map((kind) => html`<label class="choice"><input type="radio" name="kind" value="${kind}" required> ${kindNames[kind]}</label>`)}</fieldset>
<label for="file-currency">Currency (Excel only)</label><input id="file-currency" name="currency" maxlength="3" autocomplete="off">
<fieldset><legend>Complete list of these families</legend>${families.map((family) => html`<label class="choice"><input type="checkbox" name="families" value="${family}"> ${family}</label>`)}</fieldset>
<button class="primary" type="submit">Upload</button></form>
<h2>Templates</h2>
<ul>${kinds.map((kind) => html`<li><a href="${area}/templates/${kind}">${kindNames[kind]}</a></li>`)}</ul>`, problem ? 400 : 200);

async function uploadFromForm(c: Ctx) {
  // A little more than the file, for the rest of the form.
  const sent = await readFile(c, mostBytes.csv + 10_000);
  if (!sent) return showUpload(c, "upload_too_large");
  const form = await new Response(sent, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData().catch(() => { throw requestFailed(400); });
  const [file, kind, currency] = [form.get("file"), form.get("kind"), form.get("currency")];
  if (!(file instanceof File) || file.size === 0) return showUpload(c, "upload_empty");
  const format = /\.(\w+)$/.exec(file.name.toLowerCase())?.[1] as UploadFormat;
  if (!formats.includes(format)) return showUpload(c, "upload_format_unknown");
  if (!kinds.includes(kind as UploadKind)) return showUpload(c, "upload_kind_required");
  const chosen = form.getAll("families");
  if (chosen.some((family) => !families.includes(family as Family))) return showUpload(c, "upload_invalid");
  const started = await startUpload(c.get("services"), signedIn(c).subject, {
    kind: kind as UploadKind, format, fileName: file.name, currency: typeof currency === "string" ? currency.trim().toUpperCase() || null : null,
    families: chosen.length > 0 ? chosen as Family[] : null, file: new Uint8Array(await file.arrayBuffer()),
  });
  return typeof started === "string" ? showUpload(c, started) : c.redirect(`${area}/imports/${started.id}`, 303);
}

const download = (name: string, text: string) => new Response(text, {
  headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}.csv"`, "cache-control": "no-store", "x-content-type-options": "nosniff" },
});
function downloadTemplate(c: Ctx) {
  const kind = c.req.param("kind") as UploadKind;
  if (!kinds.includes(kind)) throw requestFailed(404);
  return download(`esim-${kind.toLowerCase()}-template`, csv(templates[kind].headings, templates[kind].rows));
}
async function downloadProblems(c: Ctx) {
  const one = await find(c);
  const rows = await rowsOf(c.get("services").db, one.id, "held", 0, 200_000, false);
  return download(`esim-import-${one.id}-problems`, csv(["sheet", one.source === "Upload" ? "line" : "page", "sku", "problems"], rows.map(({ sheet, page: line, sku, problems }) => [sheet ?? "", line, sku ?? "", problems.map(words).join("; ")])));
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
${one.warnings.length > 0 ? html`<div class="notice error" role="alert">${one.warnings.map((warning) => html`<div>${words(warning.split(":")[0]!)}:${warning.split(":").slice(1).join(":")}</div>`)}</div>` : ""}
<section class="panel">${facts([
    ["Scope", scopeText(one)], ["Started", time(one.createdAt)], ["Started by", one.createdBy ?? "Schedule"], ["Read", one.readAt ? time(one.readAt) : none],
    ...(one.source === "Upload" ? [["Lines", String(one.rows)], ...(one.families ? [["Complete list of", one.families.join(", ")]] : [])] as [string, string][] : []),
    ...(one.scope === "Catalogue" && one.source === "SupplierApi" ? [["Pages", String(one.pagesRead)], ["Complete", one.isComplete ? "Yes" : "No"]] as [string, string][] : []), ["Unchanged", String(one.same)],
    ...(one.decidedAt ? [["Decided by", one.decidedBy!], ["Decided", time(one.decidedAt)], ["Reason", one.reason!]] as [string, string][] : []),
  ])}</section>
${isDecidable && canPublishEsims(c) && one.added + one.changed + one.same > 0 ? html`<form class="panel" method="post" action="${path}/approve"><input type="hidden" name="key" value="${await previewKey(db, one.id)}">
<label for="reason">Reason</label><input id="reason" name="reason" maxlength="500" autocomplete="off" required><button class="primary" type="submit">${one.kind === "Retail" ? "Make a price draft" : "Publish"}</button></form>` : ""}
${["Reading", "Comparing", "Ready"].includes(one.status) && canEditEsims(c) ? html`<details><summary>Discard</summary><form method="post" action="${path}/discard">
<label for="discard-reason">Reason</label><input id="discard-reason" name="reason" maxlength="500" autocomplete="off" required><button type="submit">Discard the import</button></form></details>` : ""}
<nav class="views" aria-label="Products">${groups.map((name) => html`<a href="${path}?show=${name}"${name === group ? html` aria-current="page"` : ""}>${groupNames[name]} (${counts[name]})</a>`)}</nav>
${group === "held" && one.held > 0 ? html`<div class="actions"><a class="button" href="${path}/problems">Download CSV</a></div>` : ""}
${counts[group] === 0 ? empty("No products here.") : isRowGroup(group)
    ? table(["SKU", "Name", ...(one.kind === "Retail" ? ["Price now", "New price"] : ["Cost now", "New cost"]), ...(group === "held" ? ["Problem"] : [])], rows.map((row) => [nameOf(row), row.item?.name ?? none,
      ...(one.kind === "Retail" ? [minor(row.currency, row.lastAmountMinor), minor(row.currency, row.amountMinor)] : [cost(row.currency, row.lastCost), cost(row.currency, row.cost)]),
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
<section class="panel">${facts([["SKU", row.sku === null ? none : code(row.sku)], ...(one.kind === "Retail" ? [["Price now", minor(row.currency, row.lastAmountMinor)], ["New price", minor(row.currency, row.amountMinor)]] : [["Cost now", cost(row.currency, row.lastCost)], ["New cost", cost(row.currency, row.cost)]]) as [string, Html | string][], [one.source === "Upload" ? "Line" : "Page", `${row.sheet ? `${row.sheet}, ` : ""}${row.page}`], ["Checksum", code(row.checksum)]])}</section>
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
  .get("/upload", withRole(canEditEsims, (c) => showUpload(c)))
  .post("/upload", withRole(canEditEsims, uploadFromForm))
  .get("/templates/:kind", withRole(canEditEsims, downloadTemplate))
  .get("/imports/:id/problems", downloadProblems)
  .get("/imports/:id", (c) => showImport(c))
  .get("/imports/:id/rows/:number", showRow)
  .post("/imports/:id/approve", withRole(canPublishEsims, (c) => decide(c, "approve")))
  .post("/imports/:id/discard", withRole(canEditEsims, (c) => decide(c, "discard")));
