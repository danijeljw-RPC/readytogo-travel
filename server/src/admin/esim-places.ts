import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { locales } from "../consumer/rules.ts";
import { findGroup, findPlace, type Group, type GroupKind, groupKinds, listCodes, listGroups, listPlaces, type Names, type Place, type PlaceChange, placeChanges, placeName, placesForSale, plansInGroups, saveCode, saveGroup, savePlace, unknownCodes } from "../esim/places.ts";
import { artwork } from "../esim/artwork.ts";
import { isCurrency } from "../lib/currencies.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { minor } from "./esim-layout.ts";
import { readForm } from "./forms.ts";
import { canEditEsims, code, empty, facts, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";

// Where staff look after the countries, regions and collections that customers choose from.

const area = "/staff/esims/places";
const historyShown = 20;
const messages: Record<string, string> = {
  place_changed: "Somebody else changed it. Check it, then try again.", name_invalid: "Enter an English name. Names have up to 100 characters.", aliases_invalid: "Enter up to 100 other names, one in each line, of up to 100 characters.",
  asset_invalid: "Choose a picture from the list.", code_invalid: "Enter a code of 2 to 10 capitals, digits or hyphens.", code_used: "This code is already a country or a supplier's code.", place_unknown: "Enter codes of countries that are in the list.",
  key_invalid: "Enter a key of small letters, digits and single hyphens.", key_used: "This key is already used.", sort_invalid: "Enter a whole number from 0 to 100000 as the order.",
};
const notices: Record<string, Notice> = { saved: ["Saved."] };
const messageFor = (problem: string) => notice([messages[problem] ?? words(problem), true]);
const english = "en-AU";
const currencyIn = (c: Ctx) => { const typed = (c.req.query("currency") ?? "").trim().toUpperCase(); return isCurrency(typed) ? typed : "AUD"; };

/** What a save changed, by the names of its parts. */
const changed = ({ before, after }: PlaceChange): string => after === null ? "Removed" : before === null ? "Added" : Object.keys(after).filter((name) => JSON.stringify(after[name]) !== JSON.stringify(before[name])).map(words).join(", ") || "Nothing";
const history = (changes: PlaceChange[]) => (changes.length === 0 ? "" : html`<h2>Changes</h2>${table(["Changed", "When", "Who"], changes.map((change) => [changed(change), time(change.createdAt), change.createdBy]))}`);

const nameFields = (names: Names) => locales.map(({ code: locale, displayName }) => html`<label for="name-${locale}">Name, ${displayName}</label><input id="name-${locale}" name="name-${locale}" value="${names[locale] ?? ""}" maxlength="100" lang="${locale}" dir="auto" autocomplete="off">`);
// The same files that the app ships, which public/artwork links to.
const picture = (key: string) => html`<img class="artwork" src="/artwork/${key.replace(".", "/")}.svg" alt="${artwork[key]!}" width="96" height="72" loading="lazy">`;
const pictureKinds = [["flag", "Flags"], ["region", "Regions"], ["collection", "Collections"], ["cruise", "Cruises"], ["fallback", "Others"]] as const;
const keysOf = (kind: string) => Object.keys(artwork).filter((key) => key.startsWith(`${kind}.`)).sort((one, other) => artwork[one]!.localeCompare(artwork[other]!, english));
const showPictures = (c: Ctx) => page(c, "Pictures", html`<p><a href="${area}">Regions and collections</a></p>
<h1>Pictures</h1>
${pictureKinds.map(([kind, title]) => html`<h2>${title}</h2><ul class="artworks">${keysOf(kind).map((key) => html`<li>${picture(key)}<br>${artwork[key]!}<br>${code(key)}</li>`)}</ul>`)}`);
const sharedFields = ({ names, aliases, assetKey }: Pick<Place, "names" | "aliases" | "assetKey">) => html`${nameFields(names)}
<label for="aliases">Other names, one in each line</label><textarea id="aliases" name="aliases" rows="6" dir="auto">${aliases.join("\n")}</textarea>
<label for="assetKey">Picture</label>${Object.hasOwn(artwork, assetKey) ? picture(assetKey) : ""}<select id="assetKey" name="assetKey" required><option value="">Choose</option>
${pictureKinds.map(([kind, title]) => html`<optgroup label="${title}">${keysOf(kind).map((key) => html`<option value="${key}"${key === assetKey ? html` selected` : ""}>${artwork[key]!}</option>`)}</optgroup>`)}</select>
<p><a href="${area}/pictures">See all pictures</a></p>`;
/** The same for staff who may only look. */
const sharedFacts = ({ names, aliases, assetKey }: Pick<Place, "names" | "aliases" | "assetKey">): [string, ReturnType<typeof html> | string][] => [
  ...locales.map(({ code: locale, displayName }): [string, ReturnType<typeof html> | string] => [`Name, ${displayName}`, names[locale] ? html`<bdi lang="${locale}">${names[locale]}</bdi>` : none]),
  ["Other names", aliases.length === 0 ? none : html`<bdi>${aliases.join(", ")}</bdi>`], ["Picture", html`${Object.hasOwn(artwork, assetKey) ? html`${picture(assetKey)}<br>` : ""}${code(assetKey)}`],
];
const readShared = async (c: Ctx): Promise<{ names: Names; aliases: string[]; assetKey: string; seen: number }> => {
  const typed = await readForm(c, locales.map(({ code: locale }) => `name-${locale}`));
  const { aliases, assetKey, seen } = await readForm(c, ["aliases", "assetKey", "seen"] as const);
  return {
    names: Object.fromEntries(locales.flatMap(({ code: locale }) => (typed[`name-${locale}`] ? [[locale, typed[`name-${locale}`]!]] : []))),
    aliases: [...new Set(aliases.split("\n").map((alias) => alias.trim()).filter(Boolean))], assetKey, seen: Number(/^\d{1,15}$/.exec(seen)?.[0] ?? -1),
  };
};

async function showAll(c: Ctx, problem?: string) {
  const { db, now } = c.get("services");
  const [at, currency] = [now(), currencyIn(c)];
  const [groups, forSale, plans, places, unknown, codes] = [await listGroups(db), await placesForSale(db, at, currency), await plansInGroups(db, at, currency), await listPlaces(db), await unknownCodes(db, at), await listCodes(db)];
  const saved = noticeIn(c, notices);
  const canEdit = canEditEsims(c);
  return page(c, "eSIM regions", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>Regions and collections</h1>${canEdit ? html`<div class="actions"><a class="button" href="${area}/countries/new">Add a country</a><a class="button primary" href="${area}/groups/new">Add a collection</a></div>` : ""}</div>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
<form class="lookup" method="get" action="${area}"><label for="currency">Currency</label><div><input id="currency" name="currency" value="${currency}" maxlength="3" autocomplete="off"><button type="submit">Show</button></div></form>
${table(["Order", "Name", "Status", "Countries for sale", "Plans"], groups.map((group) => {
    const available = group.places.filter((place) => forSale.has(place)).length;
    return [String(group.sort), html`<a href="${area}/groups/${group.key}">${group.names[english]!}</a><br>${group.kind}`, !group.isShown ? pill("Hidden", "plain") : available === 0 ? pill("Empty", "wait") : pill("Shown", "good"), `${available} of ${group.places.length}`, String(plans.get(group.key) ?? 0)];
  }))}
<h2>Unknown supplier codes</h2>
${unknown.length === 0 ? empty("Every published product is in countries that we know.") : table(["Code", "Supplier's name", "Products", ...(canEdit ? ["Country"] : [])], unknown.map((one) => [code(one.code), one.name, String(one.products), ...(canEdit ? [html`<form class="lookup" method="post" action="${area}/codes"><input type="hidden" name="supplierCode" value="${one.code}">
<label for="code-${one.code}">Code of the country</label><div><input id="code-${one.code}" name="placeCode" maxlength="10" autocomplete="off" required><button type="submit">Save</button></div></form>`] : [])]))}
${codes.length === 0 ? "" : table(["Supplier's code", "Country", ...(canEdit ? [""] : [])], codes.map((one) => [code(one.supplierCode), html`<a href="${area}/countries/${one.placeCode}">${code(one.placeCode)}</a>`, ...(canEdit ? [html`<form method="post" action="${area}/codes"><input type="hidden" name="supplierCode" value="${one.supplierCode}"><button type="submit">Remove</button></form>`] : [])]))}
<h2>Countries</h2>
${table(["Code", "Name", `From, in ${currency}`, "Other names"], places.map((place) => [html`<a href="${area}/countries/${place.code}">${code(place.code)}</a>`, placeName(place.code, place.names, english), minor(currency, forSale.get(place.code) ?? null), place.aliases.length === 0 ? none : html`<bdi>${place.aliases.join(", ")}</bdi>`]))}`, problem ? 400 : 200);
}

const newGroup: Group = { key: "", kind: "Collection", names: {}, aliases: [], assetKey: "", sort: 1000, isShown: true, isEverywhere: false, places: [] };
async function showGroup(c: Ctx, problem?: string, typed?: Group) {
  const { db } = c.get("services");
  const key = c.req.param("key")!;
  if (key === "new" && !canEditEsims(c)) throw requestFailed(403);
  const saved = key === "new" ? newGroup : await findGroup(db, key);
  if (!saved) throw requestFailed(404);
  const group = typed ?? saved;
  const changes = key === "new" ? [] : await placeChanges(db, "Group", key, historyShown);
  const title = saved.names[english] ?? "Add a collection";
  const done = noticeIn(c, notices);
  return page(c, title, html`<p><a href="${area}">Regions and collections</a></p>
<h1>${title}</h1>
${problem ? messageFor(problem) : done ? notice(done) : ""}
${canEditEsims(c) ? html`<form class="panel" method="post" action="${area}/groups/${key}"><input type="hidden" name="seen" value="${changes[0]?.id ?? 0}">
${key === "new" ? html`<label for="key">Key</label><input id="key" name="key" value="${group.key}" maxlength="60" autocomplete="off" spellcheck="false" required>` : ""}
<label for="kind">Kind</label><select id="kind" name="kind">${groupKinds.map((kind) => html`<option${kind === group.kind ? html` selected` : ""}>${kind}</option>`)}</select>
<label for="sort">Order</label><input id="sort" name="sort" value="${Number.isNaN(group.sort) ? "" : group.sort}" inputmode="numeric" maxlength="6" autocomplete="off" required>
<label for="shown">Shown to customers</label><select id="shown" name="shown"><option value="yes">Yes</option><option value="no"${group.isShown ? "" : html` selected`}>No</option></select>
${saved.isEverywhere ? "" : html`<label for="places">Codes of its countries</label><textarea id="places" name="places" rows="5" spellcheck="false" required>${group.places.join(" ")}</textarea>`}
${sharedFields(group)}<button class="primary" type="submit">Save</button></form>`
    : html`<section class="panel">${facts([["Kind", group.kind], ["Order", String(group.sort)], ["Shown to customers", group.isShown ? "Yes" : "No"],
      ["Countries", html`${group.places.map((place, index) => html`${index > 0 ? ", " : ""}<a href="${area}/countries/${place}">${place}</a>`)}`], ...sharedFacts(group)])}</section>`}
${history(changes)}`, problem === "place_changed" ? 409 : problem ? 400 : 200);
}
async function saveGroupForm(c: Ctx) {
  const key = c.req.param("key")!;
  const isNew = key === "new";
  const form = await readForm(c, ["key", "kind", "sort", "shown", "places"] as const);
  const { seen, ...shared } = await readShared(c);
  if (!groupKinds.includes(form.kind as GroupKind) || seen < 0) throw requestFailed(400);
  const group = { ...shared, key: isNew ? form.key : key, kind: form.kind as GroupKind, sort: /^\d{1,6}$/.test(form.sort) ? Number(form.sort) : Number.NaN, isShown: form.shown !== "no", places: form.places.toUpperCase().split(/[\s,;]+/).filter(Boolean) };
  // "new" is the address of this form.
  const problem = isNew && group.key === "new" ? "key_used" : await saveGroup(c.get("services"), signedIn(c).subject, group, seen, isNew);
  if (problem) return showGroup(c, problem, { ...group, isEverywhere: false });
  return c.redirect(`${area}/groups/${group.key}?done=saved`, 303);
}

async function showPlace(c: Ctx, problem?: string, typed?: Place) {
  const { db } = c.get("services");
  const key = c.req.param("code")!;
  if (key === "new" && !canEditEsims(c)) throw requestFailed(403);
  const saved = key === "new" ? { code: "", names: {}, aliases: [], assetKey: "" } : await findPlace(db, key);
  if (!saved) throw requestFailed(404);
  const place = typed ?? saved;
  const changes = key === "new" ? [] : await placeChanges(db, "Place", key, historyShown);
  const title = key === "new" ? "Add a country" : placeName(saved.code, saved.names, english);
  const groups = key === "new" ? [] : (await listGroups(db)).filter(({ places }) => places.includes(key));
  const done = noticeIn(c, notices);
  return page(c, title, html`<p><a href="${area}">Regions and collections</a></p>
<h1>${title}</h1>
${problem ? messageFor(problem) : done ? notice(done) : ""}
${groups.length === 0 ? "" : html`<p>${groups.map((group, index) => html`${index > 0 ? ", " : ""}<a href="${area}/groups/${group.key}">${group.names[english]!}</a>`)}</p>`}
${canEditEsims(c) ? html`<form class="panel" method="post" action="${area}/countries/${key}"><input type="hidden" name="seen" value="${changes[0]?.id ?? 0}">
${key === "new" ? html`<label for="code">Code</label><input id="code" name="code" value="${place.code}" maxlength="10" autocomplete="off" required>` : ""}
${sharedFields(place)}<button class="primary" type="submit">Save</button></form>` : html`<section class="panel">${facts(sharedFacts(place))}</section>`}
${history(changes)}`, problem === "place_changed" ? 409 : problem ? 400 : 200);
}
async function savePlaceForm(c: Ctx) {
  const key = c.req.param("code")!;
  const { db } = c.get("services");
  const typedCode = (await readForm(c, ["code"] as const)).code.toUpperCase();
  const { seen, ...shared } = await readShared(c);
  if (seen < 0) throw requestFailed(400);
  if (key !== "new" && !await findPlace(db, key)) throw requestFailed(404);
  const place = { ...shared, code: key === "new" ? typedCode : key };
  const problem = key === "new" && await findPlace(db, place.code) ? "code_used" : await savePlace(c.get("services"), signedIn(c).subject, place, seen);
  if (problem) return showPlace(c, problem, place);
  return c.redirect(`${area}/countries/${place.code}?done=saved`, 303);
}
async function saveCodeForm(c: Ctx) {
  const { supplierCode, placeCode } = await readForm(c, ["supplierCode", "placeCode"] as const);
  const problem = await saveCode(c.get("services"), signedIn(c).subject, supplierCode, placeCode.toUpperCase() || null);
  return problem ? showAll(c, problem) : c.redirect(`${area}?done=saved`, 303);
}

const editors = (handler: (c: Ctx) => Promise<Response>) => (c: Context<AppEnv>) => { if (!canEditEsims(c)) throw requestFailed(403); return handler(c); };
export const esimPlacePages = new Hono<AppEnv>()
  .get("/", (c) => showAll(c))
  .post("/codes", editors(saveCodeForm))
  .get("/pictures", (c) => showPictures(c))
  .get("/groups/:key", (c) => showGroup(c))
  .post("/groups/:key", editors(saveGroupForm))
  .get("/countries/:code", (c) => showPlace(c))
  .post("/countries/:code", editors(savePlaceForm));
