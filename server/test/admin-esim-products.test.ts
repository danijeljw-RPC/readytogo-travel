import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { publishedAt, versionsOf } from "../src/esim/catalogue.ts";
import { editDraft } from "../src/esim/drafts.ts";
import { createEsimGoClient, perPage } from "../src/esim/esim-go.ts";
import { runImports } from "../src/esim/imports.ts";
import { offersAt } from "../src/esim/shop.ts";
import type { Services } from "../src/lib/api.ts";
import { MemoryFiles } from "./files.ts";
import { testServices, useDatabase } from "./harness.ts";

for (const name of ["info", "warn", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {});
const origin = "https://admin.example.test";
const [imports, products, prices] = ["/staff/esims", "/staff/esims/products", "/staff/esims/prices"];
const [viewer, editor, publisher] = [["esim-viewer"], ["esim-editor"], ["esim-publisher"]];
const bundle = (name: string, iso: string, region: string, price: number, change: object = {}) =>
  ({ name, description: `Plan ${name}`, countries: [{ name: iso, iso, region }], duration: 7, price, dataAmount: 1000, unlimited: false, ...change });

describe("the staff's eSIM shop", () => {
  const database = useDatabase();
  let services: Services;
  let now: Date;
  let stock: ReturnType<typeof bundle>[];
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists, esim.price_drafts, esim.pricing_rules, esim.sales_stops, fx.rates cascade");
    now = new Date("2027-01-15T18:00:00.000Z");
    stock = [bundle("au_1", "AU", "Oceania", 2), bundle("fr_1", "FR", "Europe", 3), bundle("jp_1", "JP", "Asia", 4, { countryNetworks: [{ country: { iso: "JP", name: "JP" }, networks: [{ name: "N", mccMnc: ["440-10"], speeds: ["4G"] }] }] })];
    const client = createEsimGoClient(async (url) => {
      const { pathname, searchParams } = new URL(url);
      const number = Number(searchParams.get("page"));
      const body = pathname.endsWith("/organisation") ? { name: "Example Travel", currency: "USD" } : pathname.endsWith("/catalogue") ? stock.slice((number - 1) * perPage, number * perPage) : stock.find(({ name }) => pathname.endsWith(`/${name}`));
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
    }, "test-key");
    const bank = "<Cube time='2027-01-15'><Cube currency='USD' rate='1.25'/><Cube currency='AUD' rate='2'/><Cube currency='JPY' rate='160'/></Cube>";
    services = { ...testServices(database.db), now: () => now, files: new MemoryFiles(), fx: { fetch: async () => new Response(bank) }, esims: { client, account: { issuer: "eSIM Go", account: "main", environment: "Test" }, readEveryHours: 0, isBuyingOn: false } };
  });
  const site = (roles: string[]) => {
    const app = createAdminApp({ ...services, authenticate: async () => ({ subject: `staff-${roles[0]}`, email: "staff@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}) => read(await app.request(origin + path, { method: "POST", body: new URLSearchParams(form), headers: { origin } })),
    };
  };
  const later = () => { now = new Date(now.getTime() + 7_200_000); };
  const edit = (draft: string, form: Record<string, string>) => site(editor!).post(draft, { form: crypto.randomUUID(), ...form });
  const hidden = (html: string, action: string) => Object.fromEntries([...html.slice(html.indexOf(`action="${action}"`)).split("</form>")[0]!.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name!, value!]));
  const pull = async () => {
    const { location } = await site(editor!).post(`${imports}/imports`);
    await runImports(services, async () => {});
    const { html } = await site(publisher!).get(location!);
    await site(publisher!).post(`${location}/approve`, { ...hidden(html, `${location}/approve`), reason: "Stock" });
    await runImports(services, async () => {});
    later();
  };
  const open = async () => {
    await site(editor!).post(`${imports}/price-check`, { sku: "au_1", currency: "usd", expected: "2.00" });
    await pull();
    await site(editor!).post("/staff/esims/pricing/rates/read");
    for (const currency of ["AUD", "JPY"]) await site(editor!).post("/staff/esims/pricing/rules", { currency, markup: "50", reason: "x", family: "", form: crypto.randomUUID() });
  };
  const suggest = async (currency: string) => (await site(editor!).post("/staff/esims/pricing/suggest", { "suggest-currency": currency, family: "", form: crypto.randomUUID() })).location!;
  const publish = async (path: string, change: Record<string, string> = {}) => {
    const { html } = await site(publisher!).get(path);
    const done = await site(publisher!).post(`${prices}/publish`, { ...hidden(html, `${prices}/publish`), start: "now", startsAt: "", reason: "x", ...change });
    if (done.status === 303) later();
    return done;
  };
  const priceOf = async (sku: string) => Object.fromEntries((await database.db.query<{ currency: string; amount: number }>("select i.currency, i.amount_minor as amount from esim.prices_at($1) i join esim.products p on p.id = i.product_id where p.sku = $2 order by 1", [now, sku])).map(({ currency, amount }) => [currency, amount]));
  const idOf = async (sku: string) => (await database.db.one<{ id: string }>("select id from esim.products where sku = $1", [sku]))!.id;

  it("go from the supplier to a change of AUD alone and back, while JPY and an older order stay as they were", async () => {
    await open();
    await publish(await suggest("AUD"));
    await publish(await suggest("JPY"));
    // 2 USD are 3.20 AUD and 256 JPY, and half as much again.
    expect(await priceOf("au_1")).toEqual({ AUD: 480, JPY: 384 });
    const productId = await idOf("au_1");
    const [order] = await offersAt(database.db, now, "AUD", [productId]);
    const list = /href="([^"]*lists\/\d+)"/.exec((await site(editor!).get(prices)).html)![1]!;
    const copied = await site(editor!).post(`${prices}/drafts`, { ...hidden((await site(editor!).get(list)).html, `${prices}/drafts`), currency: "aud" });
    const draft = copied.location!;
    expect((await site(editor!).get(draft)).html).toMatch(/Copy of List \d+, AUD[\s\S]*au_1[\s\S]*AUD 4\.80/);
    expect(await edit(draft, { currency: "aud", sku: "au_1", price: "4.95" })).toMatchObject({ status: 303, location: `${draft}?currency=AUD&changed=1` });
    expect((await site(editor!).get(draft)).html).toMatch(/Last changes[\s\S]*AUD 4\.80[\s\S]*AUD 4\.95[\s\S]*staff-esim-editor/);
    expect((await site(viewer!).get(`${products}/${productId}`)).html).toMatch(/AUD[\s\S]*USD 2\.00[\s\S]*AUD 4\.80[\s\S]*Copy of List[\s\S]*AUD 4\.95/);
    const preview = /href="([^"]*preview\?draft=[^"]*)"/.exec((await site(editor!).get(draft)).html)![1]!;
    expect((await publish(`${preview}&mode=Scope&currencies=AUD`)).status).toBe(303);
    expect([await priceOf("au_1"), await priceOf("fr_1")]).toEqual([{ AUD: 495, JPY: 384 }, { AUD: 720, JPY: 576 }]);
    expect(await edit(draft, { currency: "aud", sku: "au_1", price: "1.00" })).toMatchObject({ status: 400, html: expect.stringContaining("Copy it to change it") });
    // The supplier changes the product and its cost in the meantime.
    stock[0] = bundle("au_1", "AU", "Oceania", 2.1, { duration: 30 });
    await pull();
    expect(await priceOf("au_1")).toEqual({ AUD: 495, JPY: 384 });
    expect((await publish(`${prices}/preview?list=${order!.listId}`)).status).toBe(303);
    expect(await priceOf("au_1")).toEqual({ AUD: 480, JPY: 384 });
    expect((await versionsOf(database.db, [order!.versionId])).get(order!.versionId)).toMatchObject({ validityDays: 7 });
    expect(await database.db.one("select amount_minor as amount from esim.price_list_items where list_id = $1 and product_id = $2 and currency = 'AUD'", [order!.listId, productId])).toEqual({ amount: order!.amountMinor });
    expect((await site(viewer!).get(`${products}/${productId}`)).html).toMatch(/Earlier prices[\s\S]*AUD 4\.80[\s\S]*AUD 4\.95[\s\S]*Earlier costs[\s\S]*USD 2\.10[\s\S]*USD 2\.00[\s\S]*Publications/);
  });

  it("find products by what they are and what they lack", async () => {
    await open();
    await publish(await suggest("AUD"));
    const found = async (query: string) => [...(await site(viewer!).get(`${products}?${query}`)).html.matchAll(/<code>(\w+_1)<\/code>/g)].map(([, sku]) => sku);
    expect(await found("")).toEqual(["au_1", "fr_1", "jp_1"]);
    expect([await found("sku=FR"), await found("country=jp"), await found("region=Oceania"), await found("family=Fixed"), await found("gap=networks"), await found("gap=price"), await found("gap=price&currency=JPY"), await found("gap=publication"), await found("margin=30"), await found("margin=40"), await found("country=AU&gap=price"), await found("gap=nonsense&margin=x")])
      .toEqual([["fr_1"], ["jp_1"], ["au_1"], [], ["au_1", "fr_1"], [], ["au_1", "fr_1", "jp_1"], [], [], ["au_1", "fr_1", "jp_1"], [], ["au_1", "fr_1", "jp_1"]]);
    expect((await site(viewer!).get(`${products}?sku=au&currency=JPY`)).html).toMatch(/USD 2\.00[\s\S]*–[\s\S]*JPY 384/);
  });

  it("change many prices of a draft at once, and give them as a file that can be sent back", async () => {
    await open();
    const draft = (await suggest("AUD")).replace("preview?draft=", "drafts/");
    expect((await edit(draft, { currency: "AUD", percent: "-10" })).location).toContain("changed=3");
    const file = (await site(viewer!).get(`${draft}/prices.csv`)).html;
    expect(file).toBe("sku,currency,amount\r\nau_1,AUD,4.32\r\nfr_1,AUD,6.48\r\njp_1,AUD,8.64\r\n");
    expect((await edit(draft, { currency: "AUD", sku: "fr_1", remove: "yes" })).status).toBe(303);
    expect((await edit(draft, { currency: "JPY", sku: "fr_1", price: "500" })).status).toBe(303);
    expect((await site(viewer!).get(`${draft}/prices.csv`)).html).toBe("sku,currency,amount\r\nau_1,AUD,4.32\r\nfr_1,JPY,500\r\njp_1,AUD,8.64\r\n");
    for (const [form, text] of [[{ currency: "AUD" }, "either a price"], [{ currency: "AUD", price: "1", percent: "1", sku: "au_1" }, "either a price"], [{ currency: "AUD", price: "1" }, "Enter the SKU"], [{ currency: "JPY", price: "1.5", sku: "au_1" }, "decimals of its currency"],
      [{ currency: "AUD", percent: "-100" }, "decimals of its currency"], [{ currency: "XXQ", percent: "1" }, "currency code"], [{ currency: "AUD", sku: "zz", price: "1" }, "No price matches"], [{ currency: "AUD", family: "x", percent: "1" }, "Choose a family"]] as const) {
      expect(await edit(draft, form), JSON.stringify(form)).toMatchObject({ status: 400, html: expect.stringContaining(text) });
    }
    const body = new FormData();
    body.append("file", new File([file], "back.csv")); body.append("kind", "Retail");
    const sent = await createAdminApp({ ...services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: editor!, needsTwoStep: false }) }, {} as StaffSignIn).request(`${origin}${imports}/upload`, { method: "POST", body, headers: { origin } });
    await runImports(services, async () => {});
    expect((await site(viewer!).get(sent.headers.get("location")!)).html).toMatch(/New \(3\)[\s\S]*Held back \(0\)/);
  });

  it("change a draft once for each form, however often it is sent", async () => {
    await open();
    const draft = (await suggest("AUD")).replace("preview?draft=", "drafts/");
    const form = { ...hidden((await site(editor!).get(draft)).html, draft), currency: "AUD", percent: "10" };
    for (const { location } of await Promise.all([1, 2].map(() => site(editor!).post(draft, form)))) expect(location).toContain("changed=3");
    expect((await site(editor!).post(draft, form)).location).toContain("changed=3");
    expect((await site(viewer!).get(`${draft}/prices.csv`)).html).toContain("au_1,AUD,5.28");
    await site(editor!).post(draft, { ...form, ...hidden((await site(editor!).get(draft)).html, draft) });
    expect((await site(viewer!).get(`${draft}/prices.csv`)).html).toContain("au_1,AUD,5.81");
  });

  it("change the product of the account that the draft is for", async () => {
    await open();
    const draft = (await suggest("AUD")).replace("preview?draft=", "drafts/");
    await database.db.run("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ('eSIM Go', 'main', 'Production', $1)", [now]);
    await database.db.run("insert into esim.products (id, account_id, sku, created_at) select gen_random_uuid(), (select max(id) from esim.supplier_accounts), 'au_1', $1", [now]);
    const change = async (sku: string) => site(editor!).post(draft, { ...hidden((await site(editor!).get(draft)).html, draft), currency: "AUD", sku, price: "9" });
    expect((await change("au_1")).location).toContain("changed=1");
    expect((await site(viewer!).get(`${draft}/prices.csv`)).html.match(/au_1/g)).toHaveLength(1);
    await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) select $1, id, 'JPY', 1 from esim.products where sku = 'au_1' and account_id = (select max(id) from esim.supplier_accounts)", [draft.split("/").at(-1)]);
    expect(await change("au_1")).toMatchObject({ status: 400, html: expect.stringContaining("more than one supplier account") });
  });

  it("give no file that would come back as something else", async () => {
    await open();
    const draft = (await suggest("AUD")).replace("preview?draft=", "drafts/");
    const id = draft.split("/").at(-1);
    await database.db.run("insert into esim.products (id, account_id, sku, created_at) select gen_random_uuid(), (select min(id) from esim.supplier_accounts), 'many' || n, $1 from generate_series(1, 9999) n", [now]);
    const currencies = ["CAD", "CHF", "EUR", "GBP", "INR", "JPY", "MXN", "NZD", "SGD", "USD"];
    await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) select $1, p.id, c, 100 from esim.products p, unnest($2::varchar[]) c where p.sku like 'many%'", [id, currencies]);
    expect((await site(viewer!).get(`${draft}/prices.csv`)).html.split("\r\n")).toHaveLength(99_995);
    await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) select $1, id, 'SEK', 100 from esim.products where sku like 'many%' order by sku limit 20", [id]);
    expect(await site(viewer!).get(`${draft}/prices.csv`)).toMatchObject({ status: 400, html: expect.stringContaining("more prices than one file can hold") });
    expect((await site(viewer!).get(`${draft}?currency=AUD`)).html).toContain(`${draft}/prices.csv?currency=AUD"`);
    expect((await site(viewer!).get(`${draft}/prices.csv?currency=AUD`)).html.split("\r\n")).toHaveLength(5);
    expect((await site(viewer!).get(`${draft}/prices.csv?currency=XXQ`)).status).toBe(400);
    await database.db.run("delete from esim.price_draft_items where draft_id = $1 and currency <> 'AUD'", [id]);
    expect((await site(viewer!).get(`${draft}/prices.csv`)).status).toBe(200);
    services = { ...services, esims: { ...services.esims, account: { ...services.esims.account, environment: "Production" } } };
    expect(await site(viewer!).get(`${draft}/prices.csv`)).toMatchObject({ status: 400, html: expect.stringContaining("another supplier account") });
  });

  it("do not publish a draft that changed after it was compared", async () => {
    await open();
    const path = await suggest("AUD");
    const form = hidden((await site(publisher!).get(path)).html, `${prices}/publish`);
    await editDraft(services, "x", path.split("=")[1]!, crypto.randomUUID(), { currency: "AUD", family: null, sku: "au_1" }, { set: 1 });
    expect(await site(publisher!).post(`${prices}/publish`, { ...form, start: "now", startsAt: "", reason: "x" })).toMatchObject({ status: 409 });
    expect(await priceOf("au_1")).toEqual({});
  });

  it("stop one product or everything at once, and keep what was sold", async () => {
    await open();
    await publish(await suggest("AUD"));
    const ids = await Promise.all(["au_1", "fr_1"].map(idOf));
    const offered = async () => (await offersAt(database.db, now, "AUD", ids)).length;
    const [before] = await offersAt(database.db, now, "AUD", ids);
    const stop = async (path: string, value: string, roles = publisher!) => site(roles).post(`${path}/stop`, { stop: value, reason: "Wrong network" });
    expect(await offered()).toBe(2);
    expect((await stop(products, "yes", editor!)).status).toBe(403);
    expect(await site(publisher!).post(`${products}/stop`, { stop: "yes", reason: "" })).toMatchObject({ status: 400, html: expect.stringContaining("Enter a reason") });
    expect(await stop(`${products}/${ids[0]}`, "yes")).toMatchObject({ status: 303 });
    expect(await offered()).toBe(1);
    await stop(products, "yes");
    await stop(products, "yes");
    expect(await offered()).toBe(0);
    expect((await site(viewer!).get(products)).html).toMatch(/All eSIM sales are stopped[\s\S]*Stops[\s\S]*All sales[\s\S]*Wrong network \(staff-esim-publisher\)[\s\S]*au_1/);
    expect((await versionsOf(database.db, [before!.versionId])).size).toBe(1);
    expect(await publishedAt(database.db, now)).toHaveLength(3);
    await stop(products, "no");
    expect(await offered()).toBe(1);
    await stop(`${products}/${ids[0]}`, "no");
    expect(await offered()).toBe(2);
    expect(await database.db.one("select count(*) as count from esim.sales_stops")).toEqual({ count: 4 });
    for (const path of [`${products}/x`, `${products}/${crypto.randomUUID()}`, `${prices}/drafts/${crypto.randomUUID()}`]) expect((await site(viewer!).get(path)).status).toBe(404);
  });

  it("stop one product while everything is stopped, so that it stays stopped afterwards", async () => {
    await open();
    await publish(await suggest("AUD"));
    const ids = await Promise.all(["au_1", "fr_1"].map(idOf));
    await site(publisher!).post(`${products}/stop`, { stop: "yes", reason: "Outage" });
    const path = `${products}/${ids[0]}`;
    const form = async () => ({ ...hidden((await site(publisher!).get(path)).html, `${path}/stop`), reason: "Wrong network" });
    expect(await form()).toMatchObject({ stop: "yes" });
    expect((await site(publisher!).get(path)).html).toContain("Stopped");
    await site(publisher!).post(`${path}/stop`, await form());
    expect(await form()).toMatchObject({ stop: "no" });
    await site(publisher!).post(`${products}/stop`, { stop: "no", reason: "Over" });
    expect((await offersAt(database.db, now, "AUD", ids)).map(({ productId }) => productId)).toEqual([ids[1]]);
  });

  it("sell bundles that were made for us only after a publisher says so", async () => {
    stock.push(bundle("esim_9GB_9D_P1_ORG42_R2-A", "AU", "Oceania", 2));
    await open();
    expect((await publish(await suggest("AUD"))).status).toBe(303);
    const id = await idOf("esim_9GB_9D_P1_ORG42_R2-A");
    const offered = async () => (await offersAt(database.db, now, "AUD", [id, await idOf("au_1")])).map(({ productId }) => productId === id).sort();
    const change = (stop: string, roles = publisher!) => site(roles).post(`${products}/stop-custom`, { stop, reason: "Terms agreed" });
    expect(await offered()).toEqual([false]);
    expect((await site(publisher!).get(products)).html).toMatch(/Custom bundles are not on sale[\s\S]*Sell custom bundles/);
    expect((await site(editor!).get(products)).html).not.toContain("Sell custom bundles");
    expect((await change("no", editor!)).status).toBe(403);
    expect((await site(publisher!).post(`${products}/stop-custom`, { stop: "no", reason: "" })).status).toBe(400);
    expect([(await change("no")).status, (await change("no")).status]).toEqual([303, 303]);
    expect(await offered()).toEqual([false, true]);
    expect((await site(publisher!).get(products)).html).toMatch(/Stop selling custom bundles[\s\S]*Stops[\s\S]*Custom bundles[\s\S]*Went on[\s\S]*Terms agreed/);
    await site(publisher!).post(`${products}/stop`, { stop: "yes", reason: "x" });
    expect(await offered()).toEqual([]);
    await site(publisher!).post(`${products}/stop`, { stop: "no", reason: "x" });
    await change("yes");
    expect(await offered()).toEqual([false]);
    expect(await database.db.one("select count(*) as count from esim.sales_stops")).toEqual({ count: 4 });
  });

  it("withdraw a product and bring it back", async () => {
    await open();
    await publish(await suggest("AUD"));
    const path = `${products}/${await idOf("au_1")}`;
    const change = async (to: string, seen?: Record<string, string>) => site(publisher!).post(`${path}/${to}`, { ...(seen ?? hidden((await site(publisher!).get(path)).html, `${path}/${to}`)), reason: "Gone" });
    const seen = hidden((await site(publisher!).get(path)).html, `${path}/withdraw`);
    expect(await change("withdraw")).toMatchObject({ status: 303 });
    later();
    expect(await change("withdraw", seen)).toMatchObject({ status: 409 });
    expect(await offersAt(database.db, now, "AUD", [await idOf("au_1")])).toEqual([]);
    expect((await site(viewer!).get(path)).html).toMatch(/Not published[\s\S]*Withdrawn[\s\S]*Gone/);
    expect(await change("publish")).toMatchObject({ status: 303 });
    later();
    expect(await offersAt(database.db, now, "AUD", [await idOf("au_1")])).toHaveLength(1);
  });
});
