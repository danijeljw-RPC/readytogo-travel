import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { createApp } from "../src/app.ts";
import { accountIdOf, saveCosts, saveItems } from "../src/esim/catalogue.ts";
import type { Services } from "../src/lib/api.ts";
import { testServices, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";

for (const name of ["info", "warn", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {});
const origin = "https://admin.example.test";
const area = "/staff/esims/prices";
const [viewer, editor, publisher] = [["esim-viewer"], ["esim-editor"], ["esim-publisher"]];

describe("eSIM prices for staff", () => {
  const database = useDatabase();
  let services: Services;
  let now: Date;
  let ids: string[];
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists, esim.price_drafts cascade");
    now = new Date("2027-01-10T00:00:00.000Z");
    services = { ...testServices(database.db), now: () => now };
    const account = await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Test" }, now);
    const saved = await database.db.transaction((tx) => saveItems(tx, account, ["a", "b"].map((sku, index) => ({
      sku, name: sku, description: null, groups: [], family: null, tier: null, profile: null, validityDays: null, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null, allowances: [], hasRoaming: false, translations: [],
      countries: [{ code: ["AU", "FR"][index]!, kind: "Base" as const, name: "x", region: ["Oceania", "Europe & UK"][index]!, networks: null }],
    })), { source: "SupplierApi", createdBy: null, at: now }));
    ids = [...saved.values()].map(({ productId }) => productId);
  });
  const site = (roles: string[]) => {
    const app = createAdminApp({ ...services, authenticate: async () => ({ subject: `staff-${roles[0]}`, email: "staff@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: URLSearchParams | Record<string, string>) => read(await app.request(origin + path, { method: "POST", body: new URLSearchParams(form), headers: { origin } })),
    };
  };
  const draft = async (...prices: [product: number, currency: string, amount: number][]) => {
    const id = randomUUID();
    await database.db.run("insert into esim.price_drafts (id, name, created_by, created_at) values ($1, 'June <b>.csv', 'staff-1', $2)", [id, now]);
    for (const [product, ...price] of prices) await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) values ($1, $2, $3, $4)", [id, ids[product], ...price]);
    return `${area}/preview?draft=${id}`;
  };
  /** What a browser sends for the form that publishes. */
  const formIn = (html: string, change: Record<string, string> = {}) => {
    const part = html.slice(html.indexOf(`action="${area}/publish"`));
    const form = new URLSearchParams([...part.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name!, value!.replaceAll("&amp;", "&")]));
    for (const [name, value] of Object.entries({ start: "now", startsAt: "", reason: "Winter", removals: "yes", breaches: "yes", ...change })) form.set(name, value);
    return form;
  };
  const publish = async (path: string, change: Record<string, string> = {}) => site(publisher!).post(`${area}/publish`, formIn((await site(publisher!).get(path)).html, change));
  const api = async (path: string, roles = viewer!) => {
    const app = createApp({ ...services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles }) });
    const response = await app.request(`/api/v1/staff/esims${path}`);
    return { status: response.status, body: await response.json() as any };
  };

  it("go from a draft to prices, and back to the list before", async () => {
    const first = await draft([0, "AUD", 900], [0, "JPY", 880], [1, "AUD", 1100]);
    expect((await site(viewer!).get(area)).html).toMatch(/No prices are published[\s\S]*June &lt;b&gt;\.csv[\s\S]*AUD, JPY/);
    expect(await publish(first)).toMatchObject({ status: 303, location: `${area}?done=published` });
    now = new Date(now.getTime() + 3_600_000);
    await saveCosts(database.db, [{ productId: ids[0]!, currency: "AUD", amount: 7 }], { source: "Staff", createdBy: "x", at: now });
    const second = `${await draft([0, "AUD", 650])}&mode=Scope&currencies=aud&regions=Oceania&regions=Europe+%26+UK`;
    const { html } = await site(publisher!).get(second);
    expect(html).toMatch(/New \(0\)[\s\S]*Changed \(1\)[\s\S]*Removed \(1\)[\s\S]*Not above cost \(1\)[\s\S]*Unchanged \(1\)[\s\S]*AUD 9\.00[\s\S]*AUD 6\.50[\s\S]*AUD 7\.00[\s\S]*Remove 1 price<[\s\S]*Sell at 1 price that is not above cost/);
    expect((await site(publisher!).get(`${second}&show=removed`)).html).toMatch(/<code>b<\/code>[\s\S]*AUD 11\.00/);
    expect(await publish(second, { removals: "" })).toMatchObject({ status: 400, html: expect.stringContaining("Confirm that prices are removed") });
    expect(await publish(second)).toMatchObject({ status: 303 });
    expect((await api("/prices")).body).toMatchObject({ prices: [{ sku: "a", currency: "AUD", amountMinor: 650 }, { sku: "a", currency: "JPY", amountMinor: 880 }] });
    expect((await api("/prices?at=2027-01-10T00:30:00Z&currency=AUD")).body.prices.map(({ amountMinor }: any) => amountMinor)).toEqual([900, 1100]);
    const list = /href="(\/staff\/esims\/prices\/lists\/\d+)"/g;
    const [, old] = [...(await site(viewer!).get(area)).html.matchAll(list)].map(([, path]) => path!);
    const back = (await site(viewer!).get(old!)).html;
    expect(back).toMatch(/JPY 880</);
    now = new Date(now.getTime() + 3_600_000);
    expect(await publish(/href="([^"]*preview\?list=\d+)"/.exec(back)![1]!)).toMatchObject({ status: 303 });
    expect((await api("/prices?sku=b")).body.prices).toEqual([{ sku: "b", currency: "AUD", amountMinor: 1100 }]);
    expect((await site(viewer!).get(area)).html).toMatch(/Current[\s\S]*Ended[\s\S]*Ended/);
  });

  it("start at a time in Sydney, and can be cancelled before", async () => {
    await publish(await draft([0, "AUD", 900]));
    const next = await draft([0, "AUD", 950]);
    for (const [startsAt, text] of [["", "exist in Sydney"], ["2027-10-03T02:30", "exist in Sydney"], ["2027-04-04T02:30", "twice that night"], ["2027-01-01T00:00", "still to come"]]) {
      expect(await publish(next, { start: "later", startsAt: startsAt! }), startsAt).toMatchObject({ status: 400, html: expect.stringContaining(text!) });
    }
    // Summer time has ended by then, so Sydney is ten hours ahead and not eleven.
    expect(await publish(next, { start: "later", startsAt: "2027-07-01T00:00" })).toMatchObject({ status: 303, location: `${area}?done=scheduled` });
    const before = (await api("/prices?at=2027-06-30T13:59:59Z")).body.prices[0].amountMinor;
    expect([before, (await api("/prices?at=2027-06-30T14:00:00Z")).body.prices[0].amountMinor]).toEqual([900, 950]);
    expect(await publish(await draft([0, "AUD", 1]))).toMatchObject({ status: 409, html: expect.stringContaining("Cancel it first") });
    const { html } = await site(publisher!).get(area);
    expect(html).toMatch(/Scheduled for 1 Jul 2027, 00:00 Sydney/);
    const cancel = /action="([^"]*cancel)"/.exec(html)![1]!;
    expect((await site(viewer!).get(area)).html).not.toContain("/cancel");
    expect((await site(editor!).post(cancel, { reason: "x" })).status).toBe(403);
    expect(await site(publisher!).post(cancel, { reason: "Too soon" })).toMatchObject({ status: 303, location: `${area}?done=cancelled` });
    expect((await site(publisher!).post(cancel, { reason: "Too soon" })).status).toBe(409);
    expect((await api("/prices?at=2027-08-01T00:00:00Z")).body.prices[0].amountMinor).toBe(900);
  });

  it("are published once for one form, and only by publishers", async () => {
    const path = await draft([0, "AUD", 900]);
    const form = formIn((await site(publisher!).get(path)).html);
    for (const roles of [viewer!, editor!]) {
      expect((await site(roles).get(path)).html).not.toContain("/publish");
      expect((await site(roles).post(`${area}/publish`, form)).status).toBe(403);
    }
    expect((await site(["support-agent"]).get(area)).status).toBe(403);
    expect((await Promise.all([1, 2].map(() => site(publisher!).post(`${area}/publish`, form)))).map(({ status }) => status)).toEqual([303, 303]);
    expect((await api("/price-lists")).body).toHaveLength(1);
    for (const wrong of ["/preview", "/preview?draft=x", `/preview?draft=${randomUUID()}`, "/preview?list=99999", "/lists/0", "/lists/99999"]) expect((await site(viewer!).get(area + wrong)).status, wrong).toBe(404);
    expect(await site(viewer!).get(`${path}&mode=Scope`)).toMatchObject({ status: 400, html: expect.stringContaining("Choose a currency or a region") });
  });

  it("show every draft and list, page by page", async () => {
    await publish(await draft([0, "AUD", 900]));
    await database.db.run("insert into esim.price_drafts (id, name, created_by, created_at) select gen_random_uuid(), 'Many ' || i, 'x', $1::timestamptz + i * interval '1 second' from generate_series(1, 120) i", [now]);
    await database.db.run("insert into esim.price_list_activations (request_id, list_id, starts_at, reason, created_by, created_at) select gen_random_uuid(), (select max(id) from esim.price_lists), $1::timestamptz + i * interval '1 second', 'Again ' || i, 'x', $1::timestamptz + i * interval '1 second' from generate_series(1, 60) i", [now]);
    now = new Date(now.getTime() + 3_600_000);
    const pages = await Promise.all(["", "?drafts=2&lists=2", "?drafts=3"].map(async (query) => (await site(viewer!).get(area + query)).html));
    expect(pages.flatMap((html) => html.match(/Many \d+/g) ?? [])).toHaveLength(120);
    expect([pages[0], pages[1]].flatMap((html) => html!.match(/Again \d+/g) ?? [])).toHaveLength(60);
    expect(pages[1]).toMatch(/lists=1&amp;drafts=2[\s\S]*lists=2&amp;drafts=1[\s\S]*lists=2&amp;drafts=3/);
  });

  it("answer as docs/api/openapi.json describes", async () => {
    expect((await api("/prices")).body).toEqual({ at: now.toISOString(), listId: null, prices: [] });
    await publish(await draft([0, "AUD", 900]));
    await publish(`${await draft([0, "AUD", 950])}&mode=Scope&currencies=AUD&regions=Oceania`);
    const [prices, none, lists] = [(await api("/prices")).body, (await api("/prices?at=2020-01-01T00:00:00Z")).body, (await api("/price-lists")).body];
    const schema = (path: string) => described("GET", path).responses["200"]!.content!["application/json"]!.schema;
    expectSchema(schema("/staff/esims/prices"), [prices, none], "prices");
    expectSchema(schema("/staff/esims/price-lists"), [[...lists, { ...lists[0], source: null }]], "lists");
    for (const query of ["/prices?at=yesterday", "/prices?at=2027-01-10T00:00:00", "/prices?currency=XXQ", "/prices?page=0", "/price-lists?page=x"]) expect((await api(query)).status, query).toBe(400);
    for (const roles of [["support-agent"], []]) for (const path of ["/prices", "/price-lists"]) expect((await api(path, roles)).status).toBe(403);
  });
});
