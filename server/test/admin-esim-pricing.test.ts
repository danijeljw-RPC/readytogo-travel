import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { accountIdOf, publish, saveCosts, saveItems } from "../src/esim/catalogue.ts";
import type { Services } from "../src/lib/api.ts";
import { testServices, useDatabase } from "./harness.ts";

for (const name of ["info", "warn", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {});
const origin = "https://admin.example.test";
const [pricing, margins, prices] = ["/staff/esims/pricing", "/staff/esims/margins", "/staff/esims/prices"];
const [viewer, editor, publisher] = [["esim-viewer"], ["esim-editor"], ["esim-publisher"]];

describe("eSIM rules, rates and margins for staff", () => {
  const database = useDatabase();
  let services: Services;
  let now: Date;
  let productId: string;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists, esim.price_drafts, esim.pricing_rules, fx.rates cascade");
    now = new Date("2027-01-15T18:00:00.000Z");
    const bank = "<Cube time='2027-01-15'><Cube currency='USD' rate='1.25'/><Cube currency='AUD' rate='2'/></Cube>";
    services = { ...testServices(database.db), now: () => now, fx: { fetch: async () => new Response(bank) } };
    const account = await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Test" }, now);
    const saved = (await database.db.transaction((tx) => saveItems(tx, account, [{
      sku: "a", name: "a", description: null, groups: [], family: "Fixed", tier: null, profile: null, validityDays: null, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null, allowances: [], hasRoaming: false, translations: [],
      countries: [{ code: "AU", kind: "Base", name: "x", region: null, networks: null }],
    }], { source: "SupplierApi", createdBy: null, at: now }))).get("a")!;
    productId = saved.productId;
    await publish(database.db, [saved], { startsAt: now, reason: "x", createdBy: "x", at: now });
    await saveCosts(database.db, [{ productId, currency: "USD", amount: 10 }], { source: "Staff", createdBy: "x", at: now });
  });
  const site = (roles: string[]) => {
    const app = createAdminApp({ ...services, authenticate: async () => ({ subject: `staff-${roles[0]}`, email: "staff@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}) => read(await app.request(origin + path, { method: "POST", body: new URLSearchParams(form), headers: { origin } })),
    };
  };
  const later = () => { now = new Date(now.getTime() + 3_600_000); };
  const hidden = (html: string, action: string) => Object.fromEntries([...html.slice(html.indexOf(`action="${action}"`)).split("</form>")[0]!.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name!, value!]));
  const rule = { currency: "aud", family: "", markup: "40", margin: "10", minimum: "5.00", step: "1.00", ending: "0.99", fee: "1.75", fixed: "0.30", reward: "2", reason: "First rule" };

  it("go from a rule and the bank's rates to a draft, and never to a price by themselves", async () => {
    expect(await site(editor!).post(`${pricing}/rates/read`)).toMatchObject({ status: 303, location: `${pricing}?done=read` });
    const empty = (await site(editor!).get(pricing)).html;
    expect(empty).toMatch(/No rules[\s\S]*AUD[\s\S]*15 Jan 2027[\s\S]*European Central Bank/);
    expect(await site(editor!).post(`${pricing}/rules`, { ...rule, ...hidden(empty, `${pricing}/rules`) })).toMatchObject({ status: 303, location: `${pricing}?done=rule` });
    const { html } = await site(editor!).get(pricing);
    expect(html).toMatch(/40\.00%[\s\S]*10\.00%[\s\S]*AUD 5\.00[\s\S]*1\.00, ending 0\.99[\s\S]*1\.75%[\s\S]*AUD 0\.30[\s\S]*staff-esim-editor[\s\S]*First rule/);
    const draft = await site(editor!).post(`${pricing}/suggest`, { ...hidden(html, `${pricing}/suggest`), "suggest-currency": "aud", family: "" });
    expect(draft.status).toBe(303);
    // 10 USD are 16 AUD, with 40 percent 22.40.
    expect((await site(editor!).get(draft.location!)).html).toMatch(/Suggested|AUD 22\.99[\s\S]*USD 10\.00[\s\S]*25\.35%/);
    expect(await database.db.one("select 1 from esim.price_lists")).toBeUndefined();
  });

  it("show a rule to change, and take it back", async () => {
    const save = async (form: object, path = pricing) => site(editor!).post(`${pricing}/rules`, { ...rule, ...hidden((await site(editor!).get(path)).html, `${pricing}/rules`), ...form });
    await save({});
    const link = /href="([^"]*rule=\d+#rule)"/.exec((await site(editor!).get(pricing)).html)![1]!;
    expect((await site(editor!).get(link.split("#")[0]!)).html).toMatch(/Change the rule[\s\S]*value="AUD"[\s\S]*value="5\.00"/);
    expect(await save({ withdraw: "yes" })).toMatchObject({ status: 303, location: `${pricing}?done=withdrawn` });
    expect((await site(editor!).get(pricing)).html).toContain("No rules.");
    for (const [change, text] of [[{ currency: "XXQ" }, "currency code"], [{ markup: "" }, "markup from 0"], [{ markup: "1.005" }, "markup from 0"], [{ minimum: "5.001" }, "decimals of their currency"], [{ currency: "JPY", minimum: "5.5" }, "decimals of their currency"],
      [{ ending: "1.00" }, "less than the step"], [{ margin: "97" }, "less than 100"], [{ family: "Basic" }, "Choose a family"], [{ reason: "" }, "Enter a reason"]] as const) {
      expect(await save(change), text).toMatchObject({ status: 400, html: expect.stringContaining(text) });
    }
    expect(await site(editor!).post(`${pricing}/suggest`, { "suggest-currency": "AUD", family: "", form: crypto.randomUUID() })).toMatchObject({ status: 400, html: expect.stringContaining("No published product has both") });
  });

  it("take a rate by hand, and say when the bank cannot be read", async () => {
    await site(editor!).post(`${pricing}/rates/read`);
    expect(await site(editor!).post(`${pricing}/rates`, { base: "usd", rate: "0.3", "rate-currency": "kwd", "rate-reason": "Bank" })).toMatchObject({ status: 303 });
    expect((await site(viewer!).get(pricing)).html).toMatch(/KWD[\s\S]*0\.375[\s\S]*Staff/);
    expect(await site(editor!).post(`${pricing}/rates`, { base: "usd", rate: "x", "rate-currency": "kwd", "rate-reason": "Bank" })).toMatchObject({ status: 400, html: expect.stringContaining("rate above zero") });
    now = new Date(now.getTime() + 10 * 86_400_000);
    expect((await site(viewer!).get(pricing)).html).toContain("Too old");
    services.fx.fetch = async () => new Response("", { status: 500 });
    expect(await site(editor!).post(`${pricing}/rates/read`)).toMatchObject({ status: 400, html: expect.stringContaining("could not be read") });
  });

  it("show low margins, now and for an earlier day, and let a publisher accept one", async () => {
    await site(editor!).post(`${pricing}/rates/read`);
    const draft = "0190a000-0000-7000-8000-000000000001";
    await database.db.run("insert into esim.price_drafts (id, name, created_by, created_at) values ($1, 'x', 'x', $2)", [draft, now]);
    await database.db.run("insert into esim.price_draft_items values ($1, $2, 'AUD', 1700)", [draft, productId]);
    const form = hidden((await site(publisher!).get(`${prices}/preview?draft=${draft}`)).html, `${prices}/publish`);
    expect(await site(publisher!).post(`${prices}/publish`, { ...form, start: "now", startsAt: "", reason: "x" })).toMatchObject({ status: 303 });
    later();
    expect((await site(viewer!).get(margins)).html).toMatch(/Too low \(0\)[\s\S]*All \(1\)/);
    await saveCosts(database.db, [{ productId, currency: "USD", amount: 12 }], { source: "SupplierApi", createdBy: null, at: now });
    later();
    const { html } = await site(publisher!).get(margins);
    expect(html).toMatch(/Too low \(1\)[\s\S]*AUD 17\.00[\s\S]*USD 12\.00[\s\S]*-12\.94%[\s\S]*15 Jan 2027[\s\S]*Accept/);
    expect((await site(publisher!).get(`${margins}?at=2027-01-16T05:30`)).html).toMatch(/Too low \(0\)/);
    expect((await site(viewer!).get(margins)).html).not.toContain("/accept");
    const shown = hidden(html, `${margins}/accept`);
    expect((await site(editor!).post(`${margins}/accept`, { ...shown, reason: "x" })).status).toBe(403);
    expect(await site(publisher!).post(`${margins}/accept`, { ...shown, left: "50", reason: "x" })).toMatchObject({ status: 400, html: expect.stringContaining("margin has changed") });
    expect(await site(publisher!).post(`${margins}/accept`, { ...shown, reason: "Launch" })).toMatchObject({ status: 303 });
    later();
    const accepted = (await site(publisher!).get(`${margins}?show=accepted`)).html;
    expect(accepted).toMatch(/Too low \(0\)[\s\S]*Accepted \(1\)[\s\S]*Stop accepting/);
    expect(await site(publisher!).post(`${margins}/withdraw`, { ...hidden(accepted, `${margins}/withdraw`), reason: "Over" })).toMatchObject({ status: 303 });
  });

  it("can only be changed by editors", async () => {
    for (const roles of [viewer!, publisher!]) {
      expect((await site(roles).get(pricing)).html).not.toContain("<form class=\"panel\"");
      for (const path of ["rules", "suggest", "rates", "rates/read"]) expect((await site(roles).post(`${pricing}/${path}`, {})).status, path).toBe(403);
    }
    for (const path of [pricing, margins]) expect((await site(["support-agent"]).get(path)).status).toBe(403);
  });
});
