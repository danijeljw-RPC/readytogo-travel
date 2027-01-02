import { describe, expect, it } from "vitest";
import { createEsimGoClient, keepingOurs, readBundle } from "../src/esim/esim-go.ts";
import { SupplierError } from "../src/suppliers/http.ts";

const au = { name: "Australia", region: "Oceania", iso: "AU" };
const network = { name: "Example Mobile", brandName: "Example", tadig: "AUSEX", mccMnc: ["505-01", "505-001"], speeds: ["4g", "5G"] };
/** An invented bundle, written as the list does. */
const bundle = {
  name: "esim_1GB_7D_AU_V2", description: "eSIM, 1GB, 7 Days, Australia", groups: ["Standard Fixed"], countries: [au],
  countryNetworks: [{ country: au, networks: [network], potentialNetworks: [{ name: "Other", speeds: null }] }],
  dataAmount: 1000, duration: 7, speed: ["4G"], autostart: true, unlimited: false, roamingEnabled: [{ name: "New Zealand", region: "Oceania", iso: "NZ" }], price: 1.5, billingType: "FixedCost", profileName: "Profile 1",
  allowances: [{ type: "DATA", service: "STANDARD", description: "Data", amount: 1000, unit: "MB", unlimited: false }],
};

describe("a bundle from eSIM Go", () => {
  it("is read with its networks, and what is not said stays unknown", () => {
    expect(readBundle(bundle)).toMatchObject({ sku: bundle.name, price: 1.5, problems: [] });
    expect(readBundle(bundle).item).toEqual({
      sku: bundle.name, name: bundle.description, description: bundle.description, groups: ["Standard Fixed"], family: null, tier: null, profile: "Profile 1", validityDays: 7, activation: null,
      highSpeed: null, throttleKbps: null, hotspot: null, technologies: ["4G"], hasRoaming: true, translations: [],
      allowances: [{ service: "Data", usedIn: "Standard", amount: 1000, isUnlimited: false, description: "Data" }],
      countries: [
        { code: "AU", kind: "Base", name: "Australia", region: "Oceania", networks: [
          { name: "Example Mobile", brand: "Example", tadig: "AUSEX", mccMnc: ["505-001", "505-01"], technologies: ["4G", "5G"], certainty: "Confirmed" },
          { name: "Other", brand: null, tadig: null, mccMnc: [], technologies: null, certainty: "Possible" },
        ] },
        { code: "NZ", kind: "Roaming", name: "New Zealand", region: "Oceania", networks: null },
      ],
    });
  });

  it("is the same item from the list and by itself", () => {
    const { countryNetworks, groups, ...rest } = bundle;
    const alone = readBundle({ ...rest, group: groups, countries: countryNetworks });
    expect(alone.problems).toEqual([]);
    expect(alone.item).toEqual(readBundle(bundle).item);
  });

  it("is the same item from both when the countries for roaming have their networks too", () => {
    const [nz, fr] = [{ name: "New Zealand", region: "Oceania", iso: "NZ" }, { name: "France", region: "Europe", iso: "FR" }];
    const nested = [{ country: nz, networks: [{ ...network, tadig: "NZLEX" }] }, { country: au, networks: [network] }, { country: fr }];
    const { countryNetworks, ...rest } = bundle;
    const alone = readBundle({ ...rest, countries: [{ country: au, networks: [network] }], roamingEnabled: nested });
    expect(alone.problems).toEqual([]);
    expect(alone.item!.countries.map(({ code, kind, networks }) => [code, kind, networks?.map(({ tadig }) => tadig) ?? null])).toEqual([["AU", "Base", ["AUSEX"]], ["AU", "Roaming", ["AUSEX"]], ["FR", "Roaming", null], ["NZ", "Roaming", ["NZLEX"]]]);
    expect(alone.item).toEqual(readBundle({ ...bundle, countryNetworks: nested.slice(0, 2), roamingEnabled: [nz, au, fr] }).item);
  });

  it("is unlimited without an amount, and has the data that only the bundle names", () => {
    const data = (change: object) => readBundle({ ...bundle, ...change }).item!.allowances;
    expect(data({ allowances: [{ type: "DATA", service: "ROAMING", amount: -1, unit: "MB", unlimited: true }] })).toEqual([{ service: "Data", usedIn: "Roaming", amount: null, isUnlimited: true, description: null }]);
    expect(data({ allowances: [] })).toEqual([{ service: "Data", usedIn: null, amount: 1000, isUnlimited: false, description: null }]);
    expect(data({ allowances: null, unlimited: true, dataAmount: -1 })).toEqual([{ service: "Data", usedIn: null, amount: null, isUnlimited: true, description: null }]);
    expect(data({ allowances: null, unlimited: null, dataAmount: null })).toEqual([]);
    expect(readBundle({ ...bundle, countryNetworks: undefined, roamingEnabled: undefined }).item).toMatchObject({ hasRoaming: false, countries: [{ networks: null }] });
    expect(readBundle({ ...bundle, countryNetworks: [{ country: au, networks: [] }] }).item).toMatchObject({ countries: [{ networks: [] }, {}] });
  });

  it.each([
    [{ name: null }, "sku_invalid"], [{ countries: [] }, "network_country_unknown"], [{ allowances: [{ type: "FAX", unit: "MB" }] }, "allowance_unknown"], [{ duration: 0 }, "validity_invalid"],
    [{ allowances: [{ type: "DATA", amount: 1, unit: "GB" }] }, "allowance_unit_unknown"], [{ allowances: [{ type: "DATA", amount: -1, unit: "MB" }] }, "allowance_invalid"],
    [{ countries: [{ ...au, iso: "Australia" }], countryNetworks: [] }, "country_invalid"], [{ countryNetworks: [{ country: au, networks: [{ ...network, mccMnc: ["50501"] }] }] }, "mcc_mnc_invalid"],
  ])("is held back when it cannot be understood: %j", (change, problem) => {
    expect(readBundle({ ...bundle, ...change }).problems).toContain(problem);
  });
  it("is held back when it is no bundle", () => {
    for (const raw of [null, undefined, "text", 5, []]) expect(readBundle(raw).problems, String(raw)).toEqual(["sku_invalid"]);
  });

  it("is held back when a part of it is missing, and never stops the others", () => {
    for (const nothing of [null, 5, "text", []]) {
      for (const change of [{ countries: [{ country: au, networks: [network] }, nothing] }, { countries: [nothing, au] }, { countryNetworks: [nothing] }, { roamingEnabled: [nothing] }, { allowances: [nothing] },
        { countryNetworks: [{ country: nothing, networks: [] }] }, { countryNetworks: [{ country: au, networks: [nothing] }] }]) expect(readBundle({ ...bundle, ...change }).problems.length, JSON.stringify(change)).toBeGreaterThan(0);
    }
  });

  it("is held back when it has words that mean something to JavaScript, or cannot be read at all", () => {
    for (const word of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(readBundle({ ...bundle, allowances: [{ type: word, service: word, description: word, amount: 1, unit: word, unlimited: false }] }).problems, word).toContain("allowance_unknown");
      expect(() => readBundle({ ...bundle, speed: [word], autostart: word, countries: [{ name: word, iso: word }], groups: [word] })).not.toThrow();
    }
    const broken = Object.defineProperty({ ...bundle }, "countries", { enumerable: false, get: () => { throw new Error("surprise"); } });
    expect(readBundle(broken)).toMatchObject({ sku: bundle.name, item: null, price: null, problems: ["entry_unreadable"] });
  });

  it("keeps what only we know", () => {
    const { item } = readBundle(bundle);
    const ours = { family: "Lite", tier: "Gold", activation: "OnFirstUse", highSpeed: { megabytes: 5, per: "Plan" }, throttleKbps: 512, hotspot: true, translations: [{ locale: "de", name: "A", description: null }] } as const;
    expect(keepingOurs(item!, { ...item!, name: "Old", validityDays: 1, ...ours, translations: [...ours.translations] })).toEqual({ ...item, ...ours });
  });
});

describe("the eSIM Go client", () => {
  const client = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const calls: [string, RequestInit][] = [];
    return { calls, api: createEsimGoClient(async (url, init) => { calls.push([url, init]); return new Response(JSON.stringify(body), { status, headers }); }, "test-key") };
  };

  it("sends its key in a header, and asks for an exact SKU", async () => {
    const { api, calls } = client(200, bundle);
    await api.bundle("esim_A/b c");
    expect(calls[0]![0]).toBe("https://api.esim-go.com/v2.5/catalogue/bundle/esim_A%2Fb%20c");
    expect(calls[0]![1].headers).toMatchObject({ "X-API-Key": "test-key" });
    expect(await client(200, { message: "no list" }).api.catalogue(1)).toBeNull();
  });
  it("passes on no more of the organisation than its name, currency and balance", async () => {
    expect(await client(200, { name: "Example", currency: "USD", apiKey: "secret", addr1: "1 Street", users: [{ firstName: "x" }], balance: 10000, testCredit: 500 }).api.organisation())
      .toEqual({ name: "Example", currency: "USD", balance: 10_000, testCredit: 500 });
    expect(await client(200, {}).api.organisation()).toEqual({ name: null, currency: null, balance: null, testCredit: null });
  });
  it("asks what an order would cost without buying it", async () => {
    // As in the documentation.
    const { api, calls } = client(200, { order: [{ type: "bundle", item: "esim_1GB_7D_AX_V2", quantity: 2, subTotal: 4.56, pricePerUnit: 2.28, AllowReassign: false }], total: 4.56, valid: true, currency: "USD", createdDate: "2025-03-28T14:47:26Z", assigned: true });
    expect(await api.validate([{ sku: "esim_1GB_7D_AX_V2", quantity: 2 }])).toEqual({ isValid: true, currency: "USD", total: 4.56, lines: [{ sku: "esim_1GB_7D_AX_V2", quantity: 2, price: 2.28 }] });
    const [url, init] = calls[0]!;
    expect([url, init.method, JSON.parse(init.body as string)]).toEqual(["https://api.esim-go.com/v2.5/orders", "POST",
      { type: "validate", assign: true, order: [{ type: "bundle", item: "esim_1GB_7D_AX_V2", quantity: 2, allowReassign: false }] }]);
    expect(await client(200, { message: "x" }).api.validate([])).toEqual({ isValid: null, currency: null, total: null, lines: [] });
  });
  const made = {
    order: [{ type: "bundle", item: "esim_5GB_30D_EU_V3", quantity: 1, subTotal: 9.99, pricePerUnit: 9.99, AllowReassign: false, iccids: ["8912345678901234567"], esims: [{ iccid: "8912345678901234567", matchingId: "AB-12C3DE-4FGHIJ5", smdpAddress: "http://rsp.mockprovider.com" }] }],
    total: 9.99, currency: "USD", status: "completed", statusMessage: "Order completed: 1 eSIMs assigned", orderReference: "1a2b-3c", createdDate: "2023-06-15T10:30:45.123456789Z", assigned: true,
  };
  const read = {
    reference: "1a2b-3c", createdAt: new Date("2023-06-15T10:30:45.123Z"), currency: "USD", total: 9.99,
    lines: [{ sku: "esim_5GB_30D_EU_V3", quantity: 1, esims: [{ iccid: "8912345678901234567", matchingId: "AB-12C3DE-4FGHIJ5", smdpAddress: "http://rsp.mockprovider.com" }] }],
  };
  it("buys one new eSIM, and reads the order again", async () => {
    const { api, calls } = client(200, made);
    expect(await api.buy("esim_5GB_30D_EU_V3")).toEqual(read);
    expect(JSON.parse(calls[0]![1].body as string)).toEqual({ type: "transaction", assign: true, order: [{ type: "bundle", item: "esim_5GB_30D_EU_V3", quantity: 1, allowReassign: false }] });
    expect(await api.order("1a/2b")).toEqual(read);
    expect(calls[1]![0]).toBe("https://api.esim-go.com/v2.5/orders/1a%2F2b");
  });
  it("lists the orders of a time, however the list is written", async () => {
    const [from, to] = [new Date("2023-06-15T10:00:00Z"), new Date("2023-06-15T11:00:00Z")];
    for (const body of [[made], { orders: [made] }, made]) expect(await client(200, body).api.orders(from, to)).toEqual([read]);
    expect(await client(200, { message: "x" }).api.orders(from, to)).toBeNull();
    const { api, calls } = client(200, Array.from({ length: 50 }, () => made));
    // Too many to know all of them.
    expect(await api.orders(from, to)).toBe("too_many");
    const asked = new URL(calls[1]![0]).searchParams;
    expect([asked.getAll("createdAt"), asked.get("page"), asked.get("includeIccids")]).toEqual([["gte:2023-06-15T10:00:00.000Z", "lte:2023-06-15T11:00:00.000Z"], "2", "true"]);
  });
  it("reads what installs an eSIM", async () => {
    const { api, calls } = client(200, { iccid: "8944123456789012345", matchingId: "A1B2", smdpAddress: "http://smdp.example.com", pin: "1234" });
    expect(await api.installDetails("1a 2b")).toEqual([{ iccid: "8944123456789012345", matchingId: "A1B2", smdpAddress: "http://smdp.example.com" }]);
    expect(calls[0]![0]).toBe("https://api.esim-go.com/v2.5/esims/assignments?reference=1a+2b");
  });
  it("reads how an eSIM and its bundle stand, as the documentation shows them", async () => {
    const profile = client(200, { iccid: "894123456789123456", pin: "0000", profileStatus: "Installed", firstInstalledDateTime: 1723541877280, lastDevice: { imei: "350089571234565" } });
    expect(await profile.api.profile("894123456789123456")).toEqual({ status: "Installed", firstInstalledAt: new Date(1723541877280) });
    expect(profile.calls[0]![0]).toBe("https://api.esim-go.com/v2.5/esims/894123456789123456");
    expect(await client(200, { iccid: "1", profileStatus: "Released" }).api.profile("1")).toEqual({ status: "Released", firstInstalledAt: null });
    const assignment = {
      id: "215009266", callTypeGroup: "data", initialQuantity: 1000000000, remainingQuantity: 750000000, assignmentDateTime: "2024-12-11T10:47:00.34523Z",
      assignmentReference: "3a6e2e40-c674-45e9-b289-b35027bf72a9-0", bundleState: "active", unlimited: false,
    };
    const plans = client(200, { bundles: [
      { name: "esim_1GB_7D_GB_V2", assignments: [{ ...assignment, startTime: "2024-12-12T10:00:00Z", endTime: "2024-12-19T10:00:00Z" }] },
      { name: "esim_2GB_7D_GB_V2", assignments: [{ ...assignment, assignmentReference: undefined, assignmentDateTime: "2024-12-10T10:47:00Z", bundleState: "expired" }] },
    ] });
    expect(await plans.api.plansOn("1")).toMatchObject([{ sku: "esim_2GB_7D_GB_V2", assignment: "215009266", state: "expired", startsAt: null }, {
      sku: "esim_1GB_7D_GB_V2", assignment: "3a6e2e40-c674-45e9-b289-b35027bf72a9-0", state: "active", initialBytes: 1000000000, remainingBytes: 750000000, isUnlimited: false,
      startsAt: new Date("2024-12-12T10:00:00Z"), endsAt: new Date("2024-12-19T10:00:00Z"),
    }]);
    expect(plans.calls[0]![0]).toBe("https://api.esim-go.com/v2.5/esims/1/bundles?includeUsed=true&limit=200");
    expect(await client(200, { bundles: [] }).api.plansOn("1")).toEqual([]);
  });

  it("asks whether a bundle fits an eSIM, and puts it on that one only", async () => {
    const check = client(200, { compatible: false });
    expect(await check.api.isCompatible("894", "esim_1GB_7D_GB_V2")).toBe(false);
    expect(check.calls[0]![0]).toBe("https://api.esim-go.com/v2.5/esims/894/compatible/esim_1GB_7D_GB_V2");
    expect(await client(200, { message: "?" }).api.isCompatible("894", "x")).toBeNull();
    const order = client(200, { orderReference: "r", order: [{ item: "x", quantity: 1, iccids: ["894"] }] });
    expect((await order.api.buy("x", "894")).lines).toEqual([{ sku: "x", quantity: 1, esims: [{ iccid: "894", matchingId: null, smdpAddress: null }] }]);
    expect(JSON.parse(String(order.calls[0]![1]!.body))).toEqual({ type: "transaction", assign: true, order: [{ type: "bundle", item: "x", quantity: 1, iccids: ["894"], allowReassign: false }] });
  });
  it.each([[400, "Rejected"], [401, "Unauthorised"], [403, "Unauthorised"], [404, "NotFound"], [429, "Unavailable"], [500, "Unavailable"], [503, "Unavailable"]])("knows what %i means", async (status, kind) => {
    const failure = await client(status, { message: "x" }, { "retry-after": "7" }).api.catalogue(1).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SupplierError);
    expect(failure).toMatchObject({ kind, retryAfterSeconds: 7 });
    expect(String(failure)).not.toContain("test-key");
  });
});
