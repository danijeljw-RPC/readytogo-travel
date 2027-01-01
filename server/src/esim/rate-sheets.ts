import { sha256Hex } from "../lib/ids.ts";
import { excelSheets, type Sheet, SheetError, type SheetRow } from "../lib/sheets.ts";
import type { Allowance, CoveredCountry, Family, Item, Network } from "./items.ts";
import { itemWithCost, mostRows, type Staged } from "./uploads.ts";

// Reads the supplier's rate sheets: wide tables with one line for each country or region, and a pair of columns, price and code, for each plan.
// Nothing is found by its place in the sheet, only by its heading, because the sheets differ from month to month.

const headerWithin = 30;
/** Words of a heading, without what differs between two headings that mean the same. */
const wordsOf = (heading: string): string => heading.toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
const isNothing = (cell: string): boolean => /^(|-|–|—|\.|n\/?a|#n\/a|none|null|tbc|tbd)$/i.test(cell.trim());

type Column = "iso" | "country" | "region" | "network" | "brand" | "tadig" | "mccmnc" | "mcc" | "mnc" | "speeds" | "profile" | "price" | "code" | "ignored";
/** The first match wins. */
const columns: [pattern: RegExp, column: Column][] = [
  [/^(iso|iso ?2|iso code|country iso|country iso code|country code|iso country code)$/, "iso"], [/^(country|country name|countries|destination)$/, "country"], [/^(region|region name|zone)$/, "region"],
  [/^(tadig|tadig code|plmn tadig)$/, "tadig"], [/^(mcc ?mnc|mccmnc|mcc mnc codes?|plmn)$/, "mccmnc"], [/^mcc$/, "mcc"], [/^mnc$/, "mnc"], [/^(network|networks|network name|operator|operator name|carrier)$/, "network"],
  [/^(brand|brand name)$/, "brand"], [/^(speed|speeds|network speeds?|technology|technologies)$/, "speeds"], [/^(profile|profile name|network profile)$/, "profile"],
  [/^(no|number|id|notes?|comments?)$/, "ignored"], [/\b(price|cost|rate)\b/, "price"], [/\b(code|sku|bundle name|bundle)\b/, "code"],
];
const columnOf = (heading: string): Column | null => columns.find(([pattern]) => pattern.test(wordsOf(heading)))?.[1] ?? null;
/** What is left of a heading when the words that say price or code are gone: the plan that both belong to. */
const planOf = (heading: string): string => wordsOf(heading).replace(/\b(price|cost|rate|code|sku|bundle name|bundle|usd|eur|gbp|aud|wholesale|per|name)\b/g, " ").replace(/\s+/g, " ").trim();
const currencyIn = (heading: string): string | null => /\b(USD|EUR|GBP|AUD)\b/.exec(heading.toUpperCase())?.[1] ?? null;

interface Table { sheet: string; headings: string[]; rows: SheetRow[] }
/** The table in a sheet, below whatever title is above it. Plans may stand in a row of their own above "Price" and "Code". */
function tableIn({ name, rows }: Sheet, isHeader: (found: (Column | null)[]) => boolean): Table | null {
  for (let index = 0; index < Math.min(rows.length, headerWithin); index += 1) {
    const cells = rows[index]!.cells;
    if (!isHeader(cells.map((cell) => (cell.trim() ? columnOf(cell) : null)))) continue;
    const above = index > 0 ? rows[index - 1]!.cells : [];
    let plan = "";
    const headings = cells.map((cell, column) => {
      const over = above[column]?.trim() ?? "";
      const kind = columnOf(over);
      const isPlace = kind !== null && kind !== "price" && kind !== "code";
      // Cells that are joined over both rows have their text in the upper one.
      if (isPlace) return cell.trim() || over;
      plan = over || plan;
      const found = columnOf(cell);
      return (found === "price" || found === "code") && planOf(cell) === "" && plan ? `${plan} ${cell}` : cell.trim();
    });
    return { sheet: name, headings, rows: rows.slice(index + 1) };
  }
  return null;
}
const has = (...needed: Column[]) => (found: (Column | null)[]) => needed.every((column) => found.includes(column));

const familyPatterns: [pattern: RegExp, family: Family][] = [[/\blong duration\b/, "Long Duration"], [/\blite\b/, "Lite"], [/\bessential\b/, "Essential"], [/\bplus\b/, "Plus"], [/\bpremium\b/, "Premium"], [/\bfixed\b/, "Fixed"]];
const familyIn = (...texts: string[]): Family | null => texts.map((text) => familyPatterns.find(([pattern]) => pattern.test(wordsOf(text)))?.[1]).find((family) => family !== undefined) ?? null;
/** eSIM Go counts 1000 MB in a GB. */
function dataIn(plan: string): Allowance[] {
  const found = /(\d+(?:\.\d+)?) ?(gb|mb)\b/.exec(plan);
  const isUnlimited = /\bunlimited\b/.test(plan);
  if (!found && !isUnlimited) return [];
  const amount = found && !isUnlimited ? Math.round(Number(found[1]) * (found[2] === "gb" ? 1000 : 1) * 1000) / 1000 : null;
  return [{ service: "Data", usedIn: null, amount, isUnlimited, description: null }];
}
const daysIn = (plan: string): number | null => Number(/(\d+) ?(?:d|days?)\b/.exec(plan)?.[1] ?? 0) || null;

interface Place { code: string; name: string }
interface Networks { profile: string | null; network: Network }

/** Every product in the file, in its own line of `rows`. Warnings name what is in the file and not understood. */
export async function readRateSheets(file: Uint8Array, currency: string): Promise<{ rows: Staged[]; warnings: string[] }> {
  const warnings = new Set<string>();
  const warn = (code: string, ...where: string[]) => { if (warnings.size < 50) warnings.add([code, ...where.map((part) => part.trim().slice(0, 80))].join(": ")); };
  const codes = new Map<string, string>();
  const regions = new Map<string, Map<string, Place>>();
  const networks = new Map<string, Networks[]>();
  const priced: Table[] = [];

  for (const sheet of await excelSheets(file)) {
    const prices = tableIn(sheet, has("price", "code"));
    const others = prices ?? tableIn(sheet, has("network")) ?? tableIn(sheet, has("region", "country"));
    if (!others) {
      if (sheet.rows.length > 0) warn("sheet_unknown", sheet.name);
      continue;
    }
    const found = others.headings.map((heading) => (heading ? columnOf(heading) : "ignored"));
    others.headings.forEach((heading, index) => { if (found[index] === null) warn("column_unknown", sheet.name, heading); });
    const cellOf = (row: SheetRow, column: Column) => { const index = found.indexOf(column); return index === -1 ? "" : (row.cells[index] ?? "").trim(); };
    for (const row of others.rows) {
      const [code, name, region] = [cellOf(row, "iso").toUpperCase(), cellOf(row, "country"), cellOf(row, "region")];
      if (code && name && !isNothing(code)) codes.set(name.toLowerCase(), code);
      if (prices) continue;
      // Without a code of its own, the country is found by its name once all sheets are read.
      if (region && name && !found.includes("network")) regions.set(region.toLowerCase(), (regions.get(region.toLowerCase()) ?? new Map()).set(name.toLowerCase(), { code, name }));
      if (found.includes("network") && !isNothing(cellOf(row, "network"))) {
        const key = code || name.toLowerCase();
        const pairs = cellOf(row, "mccmnc") || (cellOf(row, "mcc") && cellOf(row, "mnc") ? `${cellOf(row, "mcc")}-${cellOf(row, "mnc")}` : "");
        const speeds = cellOf(row, "speeds");
        networks.set(key, [...networks.get(key) ?? [], { profile: cellOf(row, "profile") || null, network: {
          name: cellOf(row, "network"), brand: cellOf(row, "brand") || null, tadig: cellOf(row, "tadig").toUpperCase() || null, mccMnc: pairs.split(/[,;/\s]+/).filter(Boolean),
          technologies: speeds ? speeds.toUpperCase().split(/[,;/\s]+/).filter(Boolean) : null, certainty: "Confirmed",
        } }]);
      }
    }
    if (prices) priced.push(prices);
  }
  if (priced.length === 0) throw new SheetError("file_no_prices");

  const networksOf = (place: Place, profile: string | null): Network[] | null => {
    const known = networks.get(place.code) ?? networks.get(place.name.toLowerCase());
    if (!known) return null;
    // Networks that depend on a profile say nothing about a product whose profile is unknown.
    if (known.some((one) => one.profile !== null)) return profile === null ? null : known.filter((one) => one.profile?.toLowerCase() === profile.toLowerCase()).map(({ network }) => network);
    return known.map(({ network }) => network);
  };

  const rows = new Map<string, { sheet: string; line: number; item: Item; price: string; found: Set<string>; currency: string }>();
  for (const { sheet, headings, rows: lines } of priced) {
    const found = headings.map(columnOf);
    const at = (column: Column) => found.indexOf(column);
    const ofKind = (column: Column) => headings.flatMap((heading, index) => (found[index] === column ? [{ index, heading, plan: planOf(heading) }] : []));
    const [prices, skus] = [ofKind("price"), ofKind("code")];
    const isOnly = prices.length === 1 && skus.length === 1;
    const pairs = prices.flatMap((price) => {
      const partners = isOnly ? skus : skus.filter(({ plan }) => plan === price.plan);
      const isClear = partners.length === 1 && prices.filter(({ plan }) => plan === price.plan).length === 1;
      if (!isClear) warn(partners.length === 0 ? "price_without_code" : "column_repeated", sheet, price.heading);
      return isClear ? [{ price, sku: partners[0]!, plan: price.plan || partners[0]!.plan }] : [];
    });
    for (const sku of skus) if (!isOnly && !prices.some(({ plan }) => plan === sku.plan)) warn("code_without_price", sheet, sku.heading);
    for (const { number: line, cells } of lines) {
      const cell = (column: Column) => (at(column) === -1 ? "" : (cells[at(column)] ?? "").trim());
      const [country, region, profile] = [cell("country"), cell("region"), cell("profile") || null];
      const name = country || region;
      const inRegion = regions.get(name.toLowerCase());
      const places: Place[] = country && (cell("iso") || !inRegion) ? [{ code: cell("iso").toUpperCase() || codes.get(country.toLowerCase()) || "", name: country }]
        : [...inRegion?.values() ?? []].map((place) => ({ ...place, code: place.code || codes.get(place.name.toLowerCase()) || "" }));
      for (const { price, sku, plan } of pairs) {
        const [amount, code] = [cells[price.index] ?? "", (cells[sku.index] ?? "").trim()];
        if (isNothing(amount) && isNothing(code)) continue;
        const problems = new Set<string>();
        if (isNothing(amount)) problems.add("cost_missing");
        if (isNothing(code)) problems.add("sku_missing");
        if (!name || places.length === 0 || places.some((place) => place.code === "")) problems.add("country_code_unknown");
        if (currencyIn(price.heading) !== null && currencyIn(price.heading) !== currency) problems.add("currency_differs");
        // Excel writes 1.1 as 1.1000000000000001.
        const typed = /^[\d.]+(e-?\d+)?$/i.test(amount.trim()) ? String(Number(Number(amount).toFixed(6))) : amount.replace(/^\s*(?:US)?\$\s*/, "");
        const key = JSON.stringify([isNothing(code) ? [sheet, line, sku.index] : code, typed, plan]);
        const same = rows.get(key);
        const covered = places.map((place): CoveredCountry => ({ code: place.code, kind: "Base", name: place.name, region: inRegion ? name : region || null, networks: networksOf(place, profile) }));
        if (same) {
          // One plan for several countries, with a line for each.
          for (const place of covered) if (!same.item.countries.some((one) => one.code === place.code)) same.item.countries.push(place);
          for (const problem of problems) same.found.add(problem);
          continue;
        }
        if (rows.size >= mostRows) throw new SheetError("file_too_many_rows");
        const title = `${name} ${plan}`.trim().slice(0, 300);
        rows.set(key, { sheet, line, price: isNothing(amount) ? "" : typed, currency, found: problems, item: {
          sku: isNothing(code) ? "" : code, name: title || code, description: null, groups: [], family: familyIn(plan, sheet), tier: null, profile, validityDays: daysIn(plan), activation: null, highSpeed: null, throttleKbps: null,
          hotspot: null, technologies: null, allowances: dataIn(plan), countries: covered, hasRoaming: false, translations: [],
        } });
      }
    }
  }
  return {
    warnings: [...warnings],
    rows: [...rows.values()].map(({ sheet, line, item, price, found, currency: unit }) => {
      const read = itemWithCost(item, unit, price, found);
      // These two say the same as what is already named.
      const problems = read.problems.filter((problem) => !(problem === "amount_missing" && found.has("cost_missing")) && !(problem === "sku_invalid" && found.has("sku_missing")) && !(["country_missing", "country_invalid"].includes(problem) && found.has("country_code_unknown")));
      return { sheet: sheet.slice(0, 100), line, checksum: sha256Hex(JSON.stringify([item, price])), ...read, problems };
    }),
  };
}

/** The sheet has one amount of data. It is the one at home, unless the product only has data for roaming. Everything else of `last` stays. */
function allowancesFrom(given: Allowance[], last: Allowance[]): Allowance[] {
  const data = last.filter(({ service }) => service === "Data");
  const atHome = data.filter(({ usedIn }) => usedIn !== "Roaming");
  const old = atHome.length > 0 ? atHome : data;
  const textOf = (some: Allowance[]) => some.map(({ amount, isUnlimited }) => `${amount} ${isUnlimited ?? false}`).join();
  if (given.length === 0 || textOf(given) === textOf(old)) return last;
  const usedIn = new Set(old.map((one) => one.usedIn)).size === 1 ? old[0]!.usedIn : null;
  return [...given.map((one) => ({ ...one, usedIn })), ...last.filter((one) => !old.includes(one))];
}

/** A rate sheet leaves out most of what the supplier's system says. What it does not say stays as it was. */
export function fillingFrom(item: Item, last: Item): Item {
  const before = new Map(last.countries.map((country) => [`${country.code} ${country.kind}`, country]));
  return {
    ...item, description: last.description, groups: last.groups, name: last.name, family: item.family ?? last.family, tier: last.tier, profile: item.profile ?? last.profile, validityDays: item.validityDays ?? last.validityDays,
    activation: last.activation, highSpeed: last.highSpeed, throttleKbps: last.throttleKbps, hotspot: last.hotspot, technologies: last.technologies, translations: last.translations,
    allowances: allowancesFrom(item.allowances, last.allowances),
    countries: [
      ...item.countries.map((country) => { const old = before.get(`${country.code} ${country.kind}`); return { ...country, name: old?.name ?? country.name, region: old?.region ?? country.region, networks: country.networks ?? old?.networks ?? null }; }),
      ...last.countries.filter(({ kind }) => kind === "Roaming"),
    ],
    hasRoaming: last.hasRoaming,
  };
}
