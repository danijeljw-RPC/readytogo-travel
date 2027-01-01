import { z } from "zod";
import { sha256Hex } from "../lib/ids.ts";
import { csvRows, SheetError, type SheetRow } from "../lib/sheets.ts";
import { type Allowance, activations, type CoveredCountry, families, type Item, type Network, normalised, problemsOf } from "./items.ts";

// Reads the files that staff upload. Each product or price comes out by itself, with what is wrong with it, so that one bad line stops no other.

export const kinds = ["Items", "Costs", "Retail"] as const;
export type UploadKind = (typeof kinds)[number];
export const formats = ["csv", "json", "xlsx"] as const;
export type UploadFormat = (typeof formats)[number];
export const mostRows = 100_000;

/** One product or price from a file. */
export interface Staged {
  sheet: string | null; line: number; sku: string | null; item: Item | null;
  cost: number | null; amountMinor: number | null; currency: string | null; checksum: string; problems: string[];
}

const currencies = new Set(Intl.supportedValuesOf("currency"));
export const isCurrency = (code: string): boolean => currencies.has(code);
/** How many decimals the currency has: 2 for dollars, 0 for yen, 3 for Kuwaiti dinars. */
export const digitsOf = (currency: string): number => new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits!;

/** An amount as it was typed, in units of ten to the minus `digits`. Exact, and null when it is no such amount. */
export function exactUnits(typed: string, digits: number): number | null {
  const found = /^(\d{1,15})(?:\.(\d+))?$/.exec(typed.trim());
  if (!found) return null;
  const decimals = (found[2] ?? "").replace(/0+$/, "");
  if (decimals.length > digits) return null;
  const units = Number(found[1]! + decimals.padEnd(digits, "0"));
  return Number.isSafeInteger(units) ? units : null;
}
const isSku = (typed: string) => /^[!-~]{1,200}$/.test(typed);

interface TypedPrice { sku: string; currency: string; amount: string }
/** A price of either kind. What we charge has to be exact in the currency's smallest unit, and is never rounded. */
function readPrice(kind: "Costs" | "Retail", { sku, currency, amount }: TypedPrice): Omit<Staged, "sheet" | "line" | "checksum"> {
  const problems: string[] = [];
  const code = currency.trim().toUpperCase();
  const known = isCurrency(code);
  if (!isSku(sku)) problems.push("sku_invalid");
  if (!known) problems.push("currency_invalid");
  const units = exactUnits(amount, kind === "Costs" ? 6 : known ? digitsOf(code) : 2);
  if (amount.trim() === "") problems.push("amount_missing");
  else if (units === null) problems.push(/^\s*\d{1,15}\.\d+\s*$/.test(amount) ? "amount_too_precise" : "amount_invalid");
  else if (units === 0) problems.push("amount_invalid");
  else if (kind === "Costs" && units >= 1e15) problems.push("amount_invalid");
  const isGood = problems.length === 0;
  return {
    sku: isSku(sku) ? sku : null, item: null, currency: known ? code : null, problems,
    cost: isGood && kind === "Costs" ? Number((units! / 1e6).toFixed(6)) : null, amountMinor: isGood && kind === "Retail" ? units : null,
  };
}

const priceColumns = ["sku", "currency", "amount"] as const;
const itemColumns = [
  "row", "sku", "name", "description", "groups", "family", "tier", "profile", "validity_days", "activation", "high_speed_mb", "high_speed_per", "throttle_kbps", "hotspot", "technologies", "has_roaming", "cost_currency", "cost",
  "service", "used_in", "amount", "is_unlimited", "country_code", "country_kind", "region", "has_networks", "brand", "tadig", "mcc_mnc", "certainty", "locale",
] as const;
type ItemCells = Record<(typeof itemColumns)[number], string>;

/** For staff to fill in. The products in it are invented. */
export const templates: Record<UploadKind, { headings: readonly string[]; rows: string[][] }> = {
  Items: {
    headings: itemColumns,
    rows: ([
      { row: "product", sku: "example_1GB_7D", name: "Example 1 GB", description: "1 GB for 7 days", groups: "Standard Fixed", family: "Fixed", profile: "Profile 1", validity_days: "7", activation: "OnFirstUse", hotspot: "yes", technologies: "4G;5G", has_roaming: "yes", cost_currency: "USD", cost: "1.50" },
      { row: "allowance", sku: "example_1GB_7D", service: "Data", used_in: "Standard", amount: "1000", is_unlimited: "no" },
      { row: "country", sku: "example_1GB_7D", name: "Australia", country_code: "AU", country_kind: "Base", region: "Oceania", has_networks: "yes" },
      { row: "network", sku: "example_1GB_7D", name: "Example Mobile", country_code: "AU", country_kind: "Base", brand: "Example", tadig: "AUSEX", mcc_mnc: "505-01;505-001", technologies: "4G;5G", certainty: "Confirmed" },
      { row: "country", sku: "example_1GB_7D", name: "New Zealand", country_code: "NZ", country_kind: "Roaming" },
      { row: "translation", sku: "example_1GB_7D", locale: "de", name: "Beispiel 1 GB", description: "1 GB für 7 Tage" },
    ] as Partial<ItemCells>[]).map((cells) => itemColumns.map((column) => cells[column] ?? "")),
  },
  Costs: { headings: priceColumns, rows: [["example_1GB_7D", "USD", "1.50"]] },
  Retail: { headings: priceColumns, rows: [["example_1GB_7D", "AUD", "4.90"], ["example_1GB_7D", "JPY", "480"]] },
};

/** The cells of each row by the name of their column. */
async function* namedRows<C extends string>(rows: AsyncIterable<SheetRow>, columns: readonly C[], needed: readonly C[]): AsyncGenerator<{ line: number; cells: Record<C, string> }> {
  let headings: string[] | null = null;
  for await (const { number, cells } of rows) {
    if (headings === null) {
      headings = cells.map((cell, index) => (index === 0 ? cell.replace(/^\ufeff/, "") : cell).trim().toLowerCase());
      while (headings.at(-1) === "") headings.pop();
      if (headings.some((heading) => !(columns as readonly string[]).includes(heading)) || new Set(headings).size < headings.length) throw new SheetError("file_columns_unknown");
      if (needed.some((column) => !headings!.includes(column))) throw new SheetError("file_columns_missing");
      continue;
    }
    if (cells.every((cell) => cell.trim() === "")) continue;
    if (cells.slice(headings.length).some((cell) => cell.trim() !== "")) throw new SheetError("file_row_too_long");
    const read = Object.fromEntries(columns.map((column) => [column, ""])) as Record<C, string>;
    // Our own files have this mark in front of what a spreadsheet would run as a formula.
    headings.forEach((heading, index) => { read[heading as C] = (cells[index] ?? "").replace(/^'(?=[=+\-@])/, ""); });
    yield { line: number, cells: read };
  }
  if (headings === null) throw new SheetError("file_empty");
}

async function* priceRows(kind: "Costs" | "Retail", rows: AsyncIterable<SheetRow>): AsyncGenerator<Staged> {
  for await (const { line, cells } of namedRows(rows, priceColumns, priceColumns)) {
    const price = { sku: cells.sku.trim(), currency: cells.currency, amount: cells.amount };
    yield { sheet: null, line, checksum: sha256Hex(JSON.stringify(price)), ...readPrice(kind, price) };
  }
}

const list = (typed: string): string[] => typed.split(";").map((part) => part.trim()).filter((part) => part !== "");
const orNull = (typed: string): string | null => typed.trim() || null;
/** Reads cells of one line. What is empty is unknown, and what is wrong is named. */
const reader = (cells: ItemCells, problems: Set<string>) => {
  const wrong = (column: string) => { problems.add(`${column}_invalid`); return null; };
  return {
    text: (column: keyof ItemCells) => orNull(cells[column]),
    number(column: keyof ItemCells): number | null {
      const typed = cells[column].trim();
      return typed === "" ? null : /^\d{1,15}(\.\d{1,3})?$/.test(typed) ? Number(typed) : wrong(column);
    },
    yes(column: keyof ItemCells): boolean | null {
      const typed = cells[column].trim().toLowerCase();
      return typed === "" ? null : typed === "yes" || typed === "true" ? true : typed === "no" || typed === "false" ? false : wrong(column);
    },
    one<T extends string>(column: keyof ItemCells, values: readonly T[]): T | null {
      const typed = cells[column].trim();
      return typed === "" ? null : values.find((value) => value.toLowerCase() === typed.toLowerCase()) ?? wrong(column);
    },
    codes: (column: keyof ItemCells) => (cells[column].trim() === "" ? null : list(cells[column]).map((code) => code.toUpperCase())),
  };
};

/** A product, followed by the lines that belong to it. */
async function* itemRows(rows: AsyncIterable<SheetRow>): AsyncGenerator<Staged> {
  let open: { line: number; item: Item; cost: string; currency: string; problems: Set<string>; raw: unknown[] } | null = null;
  for await (const { line, cells } of namedRows(rows, itemColumns, ["row", "sku", "name", "country_code", "country_kind"])) {
    const kind = cells.row.trim().toLowerCase();
    const sku = cells.sku.trim();
    if (kind === "product") {
      if (open) yield closeItem(open);
      const problems = new Set<string>();
      const read = reader(cells, problems);
      const megabytes = read.number("high_speed_mb");
      const per = read.one("high_speed_per", ["24 hours", "Plan"]);
      if ((megabytes === null) !== (per === null)) problems.add("high_speed_invalid");
      open = {
        line, problems, cost: cells.cost, currency: cells.cost_currency, raw: [cells],
        item: {
          sku, name: cells.name, description: read.text("description"), groups: list(cells.groups), family: read.one("family", families), tier: read.text("tier"), profile: read.text("profile"), validityDays: read.number("validity_days"),
          activation: read.one("activation", activations), highSpeed: megabytes !== null && per !== null ? { megabytes, per } : null, throttleKbps: read.number("throttle_kbps"), hotspot: read.yes("hotspot"),
          technologies: read.codes("technologies"), allowances: [], countries: [], hasRoaming: read.yes("has_roaming") ?? false, translations: [],
        },
      };
      continue;
    }
    if (!open || open.item.sku !== sku) {
      // Without its product right above it, nobody can tell what this line belongs to.
      yield { sheet: null, line, sku: isSku(sku) ? sku : null, item: null, cost: null, amountMinor: null, currency: null, checksum: sha256Hex(JSON.stringify(cells)), problems: ["row_without_product"] };
      continue;
    }
    open.raw.push(cells);
    addTo(open.item, kind, cells, open.problems);
  }
  if (open) yield closeItem(open);
}

function addTo(item: Item, kind: string, cells: ItemCells, problems: Set<string>): void {
  const read = reader(cells, problems);
  const code = cells.country_code.trim().toUpperCase();
  const countryKind = read.one("country_kind", ["Base", "Roaming"]);
  const country = () => item.countries.find((one) => one.code === code && one.kind === countryKind);
  if (kind === "allowance") {
    const service = read.one("service", ["Data", "Voice", "SMS"]);
    if (service === null) return void problems.add("service_invalid");
    item.allowances.push({ service, usedIn: read.one("used_in", ["Standard", "Roaming"]), amount: read.number("amount"), isUnlimited: read.yes("is_unlimited"), description: read.text("description") } satisfies Allowance);
  } else if (kind === "country") {
    if (countryKind === null) return void problems.add("country_kind_invalid");
    item.countries.push({ code, kind: countryKind, name: cells.name, region: read.text("region"), networks: read.yes("has_networks") ? [] : null } satisfies CoveredCountry);
    if (countryKind === "Roaming") item.hasRoaming = true;
  } else if (kind === "network") {
    const found = country();
    const certainty = read.one("certainty", ["Confirmed", "Possible"]);
    if (!found) return void problems.add("network_country_unknown");
    if (certainty === null) return void problems.add("certainty_invalid");
    (found.networks ??= []).push({ name: cells.name.trim(), brand: read.text("brand"), tadig: orNull(cells.tadig.toUpperCase()), mccMnc: list(cells.mcc_mnc), technologies: read.codes("technologies"), certainty } satisfies Network);
  } else if (kind === "translation") item.translations.push({ locale: cells.locale.trim(), name: cells.name.trim(), description: read.text("description") });
  else problems.add("row_unknown");
}

const closeItem = ({ line, item, cost, currency, problems, raw }: { line: number; item: Item; cost: string; currency: string; problems: Set<string>; raw: unknown[] }): Staged =>
  ({ sheet: null, line, checksum: sha256Hex(JSON.stringify(raw)), ...itemWithCost(item, currency, cost, problems) });
/** An item may come without its cost, which then stays as it is. */
export function itemWithCost(item: Item, currency: string, cost: string, found: Iterable<string> = []): Omit<Staged, "sheet" | "line" | "checksum"> {
  const price = cost.trim() === "" && currency.trim() === "" ? null : readPrice("Costs", { sku: item.sku, currency, amount: cost });
  const problems = [...new Set([...found, ...problemsOf(item), ...price?.problems ?? []])];
  return { sku: isSku(item.sku) ? item.sku : null, item: problems.length === 0 ? normalised(item) : item, cost: price?.cost ?? null, amountMinor: null, currency: price?.currency ?? null, problems };
}

const text = z.string();
const optional = text.nullish().transform((value) => value ?? null);
const count = z.number().nullish().transform((value) => value ?? null);
const yesNo = z.boolean().nullish().transform((value) => value ?? null);
const codes = z.array(text).nullish().transform((value) => value ?? null);
const amount = z.union([text, z.number()]).transform(String);
const jsonPrice = z.strictObject({ sku: text, currency: text, amount });
const jsonItem = z.strictObject({
  sku: text, name: text, description: optional, groups: z.array(text).default([]), family: z.enum(families).nullish().transform((value) => value ?? null), tier: optional, profile: optional, validityDays: count,
  activation: z.enum(activations).nullish().transform((value) => value ?? null), highSpeed: z.strictObject({ megabytes: z.number(), per: z.enum(["24 hours", "Plan"]) }).nullish().transform((value) => value ?? null),
  throttleKbps: count, hotspot: yesNo, technologies: codes,
  allowances: z.array(z.strictObject({ service: z.enum(["Data", "Voice", "SMS"]), usedIn: z.enum(["Standard", "Roaming"]).nullish().transform((value) => value ?? null), amount: count, isUnlimited: yesNo, description: optional })).default([]),
  countries: z.array(z.strictObject({
    code: text, kind: z.enum(["Base", "Roaming"]), name: text, region: optional,
    networks: z.array(z.strictObject({ name: text, brand: optional, tadig: optional, mccMnc: z.array(text).default([]), technologies: codes, certainty: z.enum(["Confirmed", "Possible"]) })).nullish().transform((value) => value ?? null),
  })),
  hasRoaming: z.boolean().default(false), translations: z.array(z.strictObject({ locale: text, name: text, description: optional })).default([]),
  cost: z.strictObject({ currency: text, amount }).nullish().transform((value) => value ?? null),
});

async function* jsonRows(kind: UploadKind, stream: ReadableStream<Uint8Array>): AsyncGenerator<Staged> {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await new Response(stream).arrayBuffer()));
  } catch {
    throw new SheetError("file_not_json");
  }
  if (!Array.isArray(body)) throw new SheetError("file_not_a_list");
  if (body.length === 0) throw new SheetError("file_empty");
  for (const [index, raw] of body.entries()) {
    const at = { sheet: null, line: index + 1, checksum: sha256Hex(JSON.stringify(raw) ?? "") };
    const parsed = kind === "Items" ? jsonItem.safeParse(raw) : jsonPrice.safeParse(raw);
    if (!parsed.success) {
      const sku = (raw as { sku?: unknown } | null)?.sku;
      const fields = new Set(parsed.error.issues.map(({ path, code }) => (code === "unrecognized_keys" ? "field_unknown" : `${String(path.find((part) => typeof part === "string") ?? "entry").slice(0, 40)}_invalid`)));
      yield { ...at, sku: typeof sku === "string" && isSku(sku) ? sku : null, item: null, cost: null, amountMinor: null, currency: null, problems: [...fields] };
    } else if ("countries" in parsed.data) {
      const { cost, ...item } = parsed.data;
      yield { ...at, ...itemWithCost(item, cost?.currency ?? "", cost?.amount ?? "") };
    } else yield { ...at, ...readPrice(kind as "Costs" | "Retail", parsed.data) };
  }
}

/** Reads a CSV or JSON file. Excel files are the supplier's own, and are read in rate-sheets.ts. */
export async function* readUpload(kind: UploadKind, format: "csv" | "json", stream: ReadableStream<Uint8Array>): AsyncGenerator<Staged> {
  let count = 0;
  for await (const row of format === "json" ? jsonRows(kind, stream) : kind === "Items" ? itemRows(csvRows(stream)) : priceRows(kind, csvRows(stream))) {
    count += 1;
    if (count > mostRows) throw new SheetError("file_too_many_rows");
    yield row;
  }
  if (count === 0) throw new SheetError("file_empty");
}
