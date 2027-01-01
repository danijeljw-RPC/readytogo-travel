import { type Fetcher, callSupplier } from "../suppliers/http.ts";
import { flag, items, type Json, number, text } from "../suppliers/json.ts";
import { causeOf } from "../lib/db.ts";
import { sha256Hex } from "../lib/ids.ts";
import { type Allowance, type CoveredCountry, type Item, type Network, normalised, problemsOf } from "./items.ts";

// eSIM Go's API, version 2.5. See docs/integrations/esim-go.md.

export const ESIM_GO = "eSIM Go" as const;
const baseUrl = "https://api.esim-go.com/v2.5";
export const perPage = 50;

export interface EsimGoClient {
  /** Who the key belongs to. The answer also holds the key and our address, which go no further than this. */
  organisation(): Promise<{ name: string | null; currency: string | null }>;
  /** Null when the answer is no list. */
  catalogue(page: number): Promise<Json[] | null>;
  bundle(sku: string): Promise<Json>;
}

export function createEsimGoClient(fetcher: Fetcher, key: string): EsimGoClient {
  const get = (operation: string, path: string) => callSupplier(fetcher, {
    provider: ESIM_GO, operation, url: baseUrl + path, method: "GET", headers: { "X-API-Key": key }, timeoutMs: 30_000,
    explain: (status, body) => ({
      kind: status === 401 || status === 403 ? "Unauthorised" : status === 404 ? "NotFound" : status === 429 || status >= 500 ? "Unavailable" : "Rejected",
      code: null, description: text(body, "message"),
    }),
  });
  return {
    async organisation() {
      const body = await get("organisation", "/organisation");
      return { name: text(body, "name"), currency: text(body, "currency") };
    },
    async catalogue(page) {
      const body = await get("catalogue", `/catalogue?page=${page}&perPage=${perPage}&orderBy=name&direction=asc`);
      return Array.isArray(body) ? body : null;
    },
    bundle: (sku) => get("bundle", `/catalogue/bundle/${encodeURIComponent(sku)}`),
  };
}

export interface Read { sku: string | null; item: Item | null; /** As it was written, so in an unknown unit. */ price: number | null; checksum: string; problems: string[] }

const list = (value: Json, name: string): string[] | null => {
  const found = (value as Record<string, Json> | null)?.[name];
  return Array.isArray(found) ? found.map((one) => (typeof one === "string" ? one.trim() : "")).filter((one) => one !== "") : null;
};
const upper = (values: string[] | null) => values?.map((value) => value.toUpperCase()) ?? null;
const units = new Map<string, [Allowance["service"], unit: string]>([["DATA", ["Data", "MB"]], ["VOICE", ["Voice", "MINS"]], ["SMS", ["SMS", "SMS"]]]);

/** Turns one bundle into an item, from the list or by itself: the two are written differently. What is missing stays unknown. */
export function readBundle(raw: Json): Read {
  const checksum = sha256Hex(JSON.stringify(raw) ?? "");
  const name = text(raw, "name");
  const sku = name !== null && /^[!-~]{1,200}$/.test(name) ? name : null;
  if (typeof raw !== "object" || raw === null || sku === null) return { sku, item: null, price: number(raw, "price"), checksum, problems: ["sku_invalid"] };
  try {
    return { sku, checksum, price: number(raw, "price"), ...itemIn(raw, sku) };
  } catch (error) {
    // One product that nobody thought of must not stop all the others.
    console.warn(JSON.stringify({ message: "eSIM product could not be read", sku, ...causeOf(error) }));
    return { sku, item: null, price: null, checksum, problems: ["entry_unreadable"] };
  }
}
function itemIn(raw: Json, sku: string): Pick<Read, "item" | "problems"> {
  const problems = new Set<string>();

  const allowances = items(raw, "allowances").map((allowance): Allowance => {
    const [service, unit] = units.get(text(allowance, "type") ?? "") ?? ["Data", ""];
    const used = text(allowance, "service");
    const usedIn = used === "STANDARD" ? "Standard" : used === "ROAMING" ? "Roaming" : null;
    if (unit === "" || (used !== null && usedIn === null)) problems.add("allowance_unknown");
    else if (text(allowance, "unit") !== unit) problems.add("allowance_unit_unknown");
    const isUnlimited = flag(allowance, "unlimited");
    return { service, usedIn, amount: isUnlimited ? null : number(allowance, "amount"), isUnlimited, description: text(allowance, "description") };
  });
  if (!allowances.some(({ service }) => service === "Data")) {
    const isUnlimited = flag(raw, "unlimited");
    const amount = isUnlimited ? null : number(raw, "dataAmount");
    if (isUnlimited || amount !== null) allowances.push({ service: "Data", usedIn: null, amount, isUnlimited, description: null });
  }

  const read = ([kind, value]: readonly [CoveredCountry["kind"], Json]): CoveredCountry => {
    const code = text(value, "iso") ?? "";
    return { code, kind, name: text(value, "name") ?? code, region: text(value, "region"), networks: null };
  };
  const networksIn = (value: Json, field: string, certainty: Network["certainty"]) => items(value, field).map((network): Network => ({
    name: text(network, "name") ?? "", brand: text(network, "brandName"), tadig: text(network, "tadig"), mccMnc: list(network, "mccMnc") ?? [], technologies: upper(list(network, "speeds")), certainty,
  }));
  // One bundle by itself has each country inside an entry with its networks. The list has the countries alone, and the networks next to them.
  const listed = (["countries", "roamingEnabled"] as const).flatMap((field) => items(raw, field).map((entry) => {
    const isNested = typeof entry === "object" && entry !== null && "country" in entry;
    return { entry, isNested, country: read([field === "countries" ? "Base" : "Roaming", isNested ? entry.country as Json : entry]) };
  }));
  const countries = new Map(listed.map(({ country }) => [`${country.code} ${country.kind}`, country]));
  const addNetworks = (entry: Json, covered: CoveredCountry[]) => {
    if (list(entry, "networks") === null && list(entry, "potentialNetworks") === null) return;
    for (const country of covered) country.networks = [...country.networks ?? [], ...networksIn(entry, "networks", "Confirmed"), ...networksIn(entry, "potentialNetworks", "Possible")];
  };
  for (const { entry, isNested, country } of listed) if (isNested) addNetworks(entry, [countries.get(`${country.code} ${country.kind}`)!]);
  for (const entry of items(raw, "countryNetworks")) {
    const { code } = read(["Base", (entry as { country: Json } | null)?.country ?? null]);
    const covered = [...countries.values()].filter((country) => country.code === code);
    if (covered.length === 0) problems.add("network_country_unknown");
    addNetworks(entry, covered);
  }

  const description = text(raw, "description")?.trim() ?? null;
  const item: Item = {
    sku, name: description?.slice(0, 300) ?? sku, description, groups: list(raw, "groups") ?? list(raw, "group") ?? [],
    profile: text(raw, "profileName"), validityDays: number(raw, "duration"), technologies: upper(list(raw, "speed")), allowances,
    countries: [...countries.values()], hasRoaming: Array.isArray((raw as Record<string, Json>).roamingEnabled),
    // Nothing in the answer says these. `autostart` is not explained, so it is not read as an answer.
    family: null, tier: null, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, translations: [],
  };
  for (const problem of problemsOf(item)) problems.add(problem);
  return { item: problems.size === 0 ? normalised(item) : item, problems: [...problems] };
}

/** What eSIM Go never says stays as staff or an upload gave it. */
export const keepingOurs = (item: Item, last: Item): Item => ({
  ...item, family: last.family, tier: last.tier, activation: last.activation, highSpeed: last.highSpeed, throttleKbps: last.throttleKbps, hotspot: last.hotspot, translations: last.translations,
});
