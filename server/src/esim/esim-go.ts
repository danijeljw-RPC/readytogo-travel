import { type Fetcher, callSupplier } from "../suppliers/http.ts";
import { flag, instant, items, type Json, number, text } from "../suppliers/json.ts";
import { causeOf } from "../lib/db.ts";
import { sha256Hex } from "../lib/ids.ts";
import { type Allowance, type CoveredCountry, type Item, type Network, normalised, problemsOf } from "./items.ts";

// eSIM Go's API, version 2.5. See docs/integrations/esim-go.md.

export const ESIM_GO = "eSIM Go" as const;
const baseUrl = "https://api.esim-go.com/v2.5";
export const perPage = 50;
/** Customers wait for these. */
const waitsMs = 10_000;

/** Who the key belongs to, and what we have there, in an unknown unit. The balance has the test credit in it. */
export interface Organisation { name: string | null; currency: string | null; balance: number | null; testCredit: number | null }
export interface OrderLine { sku: string; quantity: number; /** The eSIM that it is for. Without one, each gets a new eSIM. */ iccid?: string }
/** What an order would cost, in an unknown unit. */
export interface ValidatedOrder { isValid: boolean | null; currency: string | null; total: number | null; lines: { sku: string | null; quantity: number | null; price: number | null }[] }

export interface InstallDetails { iccid: string | null; matchingId: string | null; smdpAddress: string | null }
/** An order as it stands at the supplier. Its total is in an unknown unit. */
export interface SupplierOrder {
  reference: string | null; createdAt: Date | null; currency: string | null; total: number | null;
  lines: { sku: string | null; quantity: number | null; esims: InstallDetails[] }[];
}

/** How an eSIM stands. */
export interface ProfileState { status: string | null; firstInstalledAt: Date | null }
/** How a bundle on an eSIM stands. */
export interface PlanState { sku: string; /** Its own reference, as one eSIM can have the same bundle twice. */ assignment: string | null; assignedAt: Date | null; state: string | null; initialBytes: number | null; remainingBytes: number | null; isUnlimited: boolean | null; startsAt: Date | null; endsAt: Date | null }

export interface EsimGoClient {
  /** The answer also holds the key, our address and our people, which go no further than this. */
  organisation(): Promise<Organisation>;
  /** Asks what these bundles would cost. It buys nothing. */
  validate(lines: OrderLine[]): Promise<ValidatedOrder>;
  /** Buys one of this bundle out of our balance, on a new eSIM or on the one that is given. A repeat buys another one. */
  buy(sku: string, iccid?: string): Promise<SupplierOrder>;
  /** Whether the bundle can go on this eSIM. Null when the answer says neither. */
  isCompatible(iccid: string, sku: string): Promise<boolean | null>;
  order(reference: string): Promise<SupplierOrder>;
  /** Every order that was made between these times. Null when the answer is no list. */
  orders(from: Date, to: Date): Promise<SupplierOrder[] | "too_many" | null>;
  installDetails(reference: string): Promise<InstallDetails[]>;
  profile(iccid: string): Promise<ProfileState>;
  /** Every bundle on an eSIM, also those that are over, in the order that they were put there. */
  plansOn(iccid: string): Promise<PlanState[]>;
  /** Null when the answer is no list. */
  catalogue(page: number): Promise<Json[] | null>;
  bundle(sku: string): Promise<Json>;
}

const ordersPerPage = 50;
const mostOrderPages = 20;
const mostPlansOnOne = 200;
/** `allowReassign` would put a bundle that does not fit on a new eSIM. */
const bundleLine = ({ sku, quantity, iccid }: OrderLine) => ({ type: "bundle", item: sku, quantity, ...(iccid === undefined ? {} : { iccids: [iccid] }), allowReassign: false });
const readDetails = (body: Json): InstallDetails => ({ iccid: text(body, "iccid"), matchingId: text(body, "matchingId"), smdpAddress: text(body, "smdpAddress") });
/** Some answers only give the numbers of the eSIMs. */
const esimsIn = (line: Json): InstallDetails[] => {
  const esims = items(line, "esims").map(readDetails);
  return esims.length > 0 ? esims : (list(line, "iccids") ?? []).map((iccid) => ({ iccid, matchingId: null, smdpAddress: null }));
};
const readOrder = (body: Json): SupplierOrder => ({
  reference: text(body, "orderReference"), createdAt: instant(body, "createdDate"), currency: text(body, "currency"), total: number(body, "total"),
  lines: items(body, "order").map((line) => ({ sku: text(line, "item"), quantity: number(line, "quantity"), esims: esimsIn(line) })),
});

export function createEsimGoClient(fetcher: Fetcher, key: string): EsimGoClient {
  const call = (operation: string, path: string, body?: unknown, timeoutMs = 30_000) => callSupplier(fetcher, {
    provider: ESIM_GO, operation, url: baseUrl + path, method: body === undefined ? "GET" : "POST", headers: { "X-API-Key": key }, ...(body === undefined ? {} : { body }), timeoutMs,
    explain: (status, body) => ({
      kind: status === 401 || status === 403 ? "Unauthorised" : status === 404 ? "NotFound" : status === 429 || status >= 500 ? "Unavailable" : "Rejected",
      code: null, description: text(body, "message"),
    }),
  });
  return {
    async organisation() {
      const body = await call("organisation", "/organisation", undefined, waitsMs);
      return { name: text(body, "name"), currency: text(body, "currency"), balance: number(body, "balance"), testCredit: number(body, "testCredit") };
    },
    async validate(lines) {
      const order = lines.map(bundleLine);
      const body = await call("validate", "/orders", { type: "validate", assign: true, order }, waitsMs);
      return {
        isValid: flag(body, "valid"), currency: text(body, "currency"), total: number(body, "total"),
        lines: items(body, "order").map((line) => ({ sku: text(line, "item"), quantity: number(line, "quantity"), price: number(line, "pricePerUnit") })),
      };
    },
    async buy(sku, iccid) {
      const order = [bundleLine({ sku, quantity: 1, iccid })];
      return readOrder(await call("order", "/orders", { type: "transaction", assign: true, order }));
    },
    order: async (reference) => readOrder(await call("order check", `/orders/${encodeURIComponent(reference)}`)),
    async orders(from, to) {
      const found: SupplierOrder[] = [];
      for (let page = 1; page <= mostOrderPages; page++) {
        const asked = new URLSearchParams({ includeIccids: "true", page: String(page), limit: String(ordersPerPage) });
        for (const limit of [`gte:${from.toISOString()}`, `lte:${to.toISOString()}`]) asked.append("createdAt", limit);
        const body = await call("orders", `/orders?${asked}`);
        // The documentation shows one order where there must be several, so both ways to write a list are read.
        const list = Array.isArray(body) ? body : typeof body === "object" && body !== null && "orders" in body ? items(body, "orders") : text(body, "orderReference") ? [body] : null;
        if (!list) return null;
        found.push(...list.map(readOrder));
        if (list.length < ordersPerPage) return found;
      }
      return "too_many";
    },
    async installDetails(reference) {
      const body = await call("install details", `/esims/assignments?${new URLSearchParams({ reference })}`);
      return (Array.isArray(body) ? body : [body]).map(readDetails);
    },
    async profile(iccid) {
      const body = await call("eSIM check", `/esims/${encodeURIComponent(iccid)}`, undefined, waitsMs);
      const installed = number(body, "firstInstalledDateTime");
      return { status: text(body, "profileStatus"), firstInstalledAt: installed ? new Date(installed) : null };
    },
    async isCompatible(iccid, sku) {
      return flag(await call("top-up check", `/esims/${encodeURIComponent(iccid)}/compatible/${encodeURIComponent(sku)}`, undefined, waitsMs), "compatible");
    },
    async plansOn(iccid) {
      const body = await call("plan check", `/esims/${encodeURIComponent(iccid)}/bundles?includeUsed=true&limit=${mostPlansOnOne}`, undefined, waitsMs);
      return items(body, "bundles").flatMap((bundle) => {
        const sku = text(bundle, "name");
        return sku === null ? [] : items(bundle, "assignments").map((found) => ({
          sku, assignment: text(found, "assignmentReference") ?? text(found, "id"), assignedAt: instant(found, "assignmentDateTime"), state: text(found, "bundleState"),
          initialBytes: number(found, "initialQuantity"), remainingBytes: number(found, "remainingQuantity"), isUnlimited: flag(found, "unlimited"), startsAt: instant(found, "startTime"), endsAt: instant(found, "endTime"),
        }));
      }).sort((one, other) => (one.assignedAt?.getTime() ?? 0) - (other.assignedAt?.getTime() ?? 0));
    },
    async catalogue(page) {
      const body = await call("catalogue", `/catalogue?page=${page}&perPage=${perPage}&orderBy=name&direction=asc`);
      return Array.isArray(body) ? body : null;
    },
    bundle: (sku) => call("bundle", `/catalogue/bundle/${encodeURIComponent(sku)}`),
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
