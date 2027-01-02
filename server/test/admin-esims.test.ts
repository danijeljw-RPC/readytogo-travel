import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { publishedAt } from "../src/esim/catalogue.ts";
import { createEsimGoClient, perPage } from "../src/esim/esim-go.ts";
import { runImports } from "../src/esim/imports.ts";
import type { Services } from "../src/lib/api.ts";
import { testServices, useDatabase } from "./harness.ts";

for (const name of ["info", "warn", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {});

const origin = "https://admin.example.test";
const area = "/staff/esims";
const [viewer, editor, publisher] = [["esim-viewer"], ["esim-editor"], ["esim-publisher"]];
const bundle = (name: string, change: object = {}) =>
  ({ name, description: `Plan <${name}>`, countries: [{ name: "Australia", iso: "AU" }], duration: 7, price: 2.5, dataAmount: 1000, unlimited: false, ...change });

describe("the staff eSIM pages", () => {
  const database = useDatabase();
  let services: Services;
  let now: Date;
  let stock: ReturnType<typeof bundle>[];
  let status: number;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages cascade");
    now = new Date("2027-01-10T00:00:00.000Z");
    stock = [bundle("a"), bundle("b")];
    status = 200;
    const client = createEsimGoClient(async (url) => {
      const { pathname, searchParams } = new URL(url);
      const page = Number(searchParams.get("page"));
      const body = pathname.endsWith("/organisation") ? { name: "Example Travel", currency: "USD" }
        : pathname.endsWith("/catalogue") ? stock.slice((page - 1) * perPage, page * perPage) : stock.find(({ name }) => pathname.endsWith(`/${name}`));
      return new Response(JSON.stringify(body ?? {}), { status: status !== 200 ? status : body ? 200 : 404 });
    }, "test-key");
    services = { ...testServices(database.db), now: () => now, esims: { client, account: { issuer: "eSIM Go", account: "main", environment: "Test" }, readEveryHours: 0, isBuyingOn: false } };
  });
  const site = (roles: string[] | null) => {
    const app = createAdminApp({ ...services, authenticate: async () => roles && { subject: `staff-${roles[0]}`, email: "staff@example.com", roles, needsTwoStep: false } }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}, from = origin) => read(await app.request(origin + path, { method: "POST", body: new URLSearchParams(form), headers: { origin: from } })),
    };
  };
  const check = () => site(editor).post(`${area}/price-check`, { sku: "a", currency: "usd", expected: "2.50" });
  const run = () => runImports(services, async () => {});
  const start = async (form: Record<string, string> = {}) => { const { location } = await site(editor).post(`${area}/imports`, form); await run(); return location!; };
  const keyIn = (html: string) => /name="key" value="(\w+)"/.exec(html)?.[1];

  it("go from a rate that is known to products in the shop", async () => {
    expect((await site(editor).get(area)).html).toContain("Not checked");
    expect((await site(editor).get(area)).html).not.toContain("Read the catalogue");
    expect(await check()).toMatchObject({ status: 303, location: `${area}?done=checked` });
    expect((await site(editor).get(`${area}?done=checked`)).html).toMatch(/The prices match[\s\S]*Read the catalogue[\s\S]*Example Travel/);
    const path = await start();
    const page = await site(publisher).get(path);
    expect(page.html).toMatch(/Ready[\s\S]*New \(2\)[\s\S]*Plan &lt;a&gt;[\s\S]*USD 2\.50/);
    expect(await site(publisher).post(`${path}/approve`, { reason: "First stock", key: keyIn(page.html)! })).toMatchObject({ status: 303, location: `${path}?done=approved` });
    await run();
    expect(await publishedAt(database.db, now)).toHaveLength(2);
    expect((await site(viewer).get(path)).html).toMatch(/Published[\s\S]*staff-esim-publisher[\s\S]*First stock/);
    expect((await site(viewer).get(area)).html).toContain(path);
  });

  it("show each difference, and what the supplier no longer has", async () => {
    await check();
    const first = await start();
    await site(publisher).post(`${first}/approve`, { reason: "x", key: keyIn((await site(publisher).get(first)).html)! });
    await run();
    now = new Date(now.getTime() + 2 * 3_600_000);
    stock = [bundle("a", { duration: 30, price: 3 }), bundle("c", { countries: [] })];
    const path = await start();
    const { html } = await site(viewer).get(`${path}?show=changed`);
    expect(html).toMatch(/Changed \(1\)[\s\S]*New cost \(1\)[\s\S]*Held back \(1\)[\s\S]*Not at the supplier \(1\)[\s\S]*USD 2\.50[\s\S]*USD 3\.00/);
    const row = await site(viewer).get(/href="([^"]*\/rows\/\d+)"/.exec(html)![1]!);
    expect(row.html).toMatch(/Days<\/div><\/td><td data-label="Now"><div>7<\/div><\/td><td data-label="New"><div><strong>30<\/strong>/);
    expect((await site(viewer).get(`${path}?show=held`)).html).toContain("Country missing");
    expect((await site(viewer).get(`${path}?show=missing`)).html).toContain("<code>b</code>");
    expect((await site(viewer).get(`${path}?show=other`)).status).toBe(404);
  });

  it("let each role do its own part and nothing more", async () => {
    await check();
    const path = await start();
    const key = keyIn((await site(publisher).get(path)).html)!;
    for (const [roles, allowed] of [[viewer, []], [editor, ["check", "read", "discard"]], [publisher, ["approve"]], [["rewards-manager"], []]] as const) {
      const results = {
        check: await site([...roles]).post(`${area}/price-check`, {}), read: await site([...roles]).post(`${area}/imports`, { sku: "has space" }),
        approve: await site([...roles]).post(`${path}/approve`, { key }), discard: await site([...roles]).post(`${path}/discard`),
      };
      // Those who may are told what is wrong with the form.
      for (const [step, result] of Object.entries(results)) expect(result.status, `${roles[0]} ${step}`).toBe((allowed as readonly string[]).includes(step) ? 400 : 403);
      expect((await site([...roles]).get(path)).status).toBe(roles[0] === "rewards-manager" ? 403 : 200);
    }
    expect((await site(viewer).get(path)).html).not.toMatch(/<button[^>]*>(Publish|Discard)/);
    expect((await site(null).get(path)).status).toBe(303);
    expect((await site(editor).post(`${path}/discard`, { reason: "x" }, "https://other.example")).status).toBe(403);
  });

  it("say what went wrong", async () => {
    expect((await site(editor).post(`${area}/imports`)).html).toContain("Check the supplier&#39;s prices first.");
    for (const [form, text] of [[{ sku: "a b" }, "Enter the SKU"], [{ sku: "a", currency: "US" }, "Enter a currency"], [{ sku: "a", currency: "USD", expected: "-1" }, "Enter the price"]] as const) {
      expect(await site(editor).post(`${area}/price-check`, form)).toMatchObject({ status: 400, html: expect.stringContaining(text) });
    }
    expect((await site(editor).post(`${area}/price-check`, { sku: "zz", currency: "USD", expected: "1" })).html).toContain("no product with this SKU");
    expect(await site(editor).post(`${area}/price-check`, { sku: "a", currency: "USD", expected: "9" })).toMatchObject({ location: area });
    expect((await site(editor).get(area)).html).toContain("Do not match");
    status = 403;
    expect((await check()).html).toContain("refused the key");
    status = 200;
    await check();
    const path = await start();
    expect(await site(publisher).post(`${path}/approve`, { reason: "x", key: "old" })).toMatchObject({ status: 409, html: expect.stringContaining("The import has changed") });
    expect((await site(editor).post(`${area}/imports`)).html).toContain("less than an hour ago");
    expect((await site(viewer).get(`${area}/imports/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await site(viewer).get(`${path}/rows/99`)).status).toBe(404);
  });

  const send = async (roles: string[], form: Record<string, string | File>) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(form)) body.append(name, value);
    const app = createAdminApp({ ...services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const response = await app.request(`${origin}${area}/upload`, { method: "POST", body, headers: { origin } });
    return { status: response.status, location: response.headers.get("location"), html: await response.text() };
  };
  it("take files, show the lines that are wrong and give them back", async () => {
    services.esims.client = null;
    expect((await site(editor).get(area)).html).toContain("Upload a file");
    for (const kind of ["Items", "Costs", "Retail"]) expect((await site(editor).get(`${area}/templates/${kind}`)).html).toContain("sku,");
    const template = (await site(editor).get(`${area}/templates/Items`)).html;
    const sent = await send(editor, { file: new File([template], "products.csv"), kind: "Items", currency: "", families: "Fixed" });
    expect(sent.status).toBe(303);
    await run();
    expect((await site(publisher).get(sent.location!)).html).toMatch(/Products, products\.csv[\s\S]*Lines[\s\S]*Complete list of[\s\S]*Fixed[\s\S]*New \(1\)/);
    await site(publisher).post(`${sent.location}/approve`, { reason: "x", key: keyIn((await site(publisher).get(sent.location!)).html)! });
    await run();
    const prices = await send(editor, { file: new File(["sku,currency,amount\nexample_1GB_7D,JPY,480\nexample_1GB_7D,AUD,1.005\n=1+1,AUD,1\n"], "prices.CSV"), kind: "Retail" });
    await run();
    const { html } = await site(publisher).get(prices.location!);
    expect(html).toMatch(/Selling prices, prices\.CSV[\s\S]*Make a price draft[\s\S]*JPY 480</);
    expect((await site(viewer).get(`${prices.location}/problems`)).html).toBe("sheet,line,sku,problems\r\n,3,example_1GB_7D,Amount too precise\r\n,4,'=1+1,Sku unknown\r\n");
  });
  it("stop reading a file that is too big, also when the browser does not say how big it is", async () => {
    let sent = 0;
    const body = new ReadableStream({ pull: (controller) => { sent += 1; controller.enqueue(new Uint8Array(1_000_000)); if (sent === 200) controller.close(); } });
    const app = createAdminApp({ ...services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: editor, needsTwoStep: false }) }, {} as StaffSignIn);
    const post = (init: object) => app.request(`${origin}${area}/upload`, { method: "POST", headers: { origin, "content-type": "multipart/form-data; boundary=x" }, ...init });
    const answer = await post({ body, duplex: "half" });
    expect([answer.status, sent < 30]).toEqual([400, true]);
    expect(await answer.text()).toContain("too large");
    expect((await post({ body: "no form" })).status).toBe(400);
  });
  it("say why they do not take a file", async () => {
    const file = new File(["x"], "a.csv");
    for (const [form, text] of [[{ kind: "Costs" }, "Choose a file"], [{ file, kind: "Other" }, "Choose what the file holds"], [{ file: new File(["x"], "a.pdf"), kind: "Costs" }, "Choose a CSV"], [{ file: new File(["x"], "a.xlsx"), kind: "Items" }, "Enter the currency"],
      [{ file, kind: "Costs", currency: "USD" }, "An Excel file can only"], [{ file, kind: "Items", families: "Basic" }, "An Excel file can only"]] as const) {
      expect(await send(editor, form), text).toMatchObject({ status: 400, html: expect.stringContaining(text) });
    }
    for (const roles of [viewer, publisher]) {
      expect((await send(roles!, { file, kind: "Costs" })).status).toBe(403);
      expect((await site(roles!).get(`${area}/upload`)).status).toBe(403);
    }
    const unreadable = await send(editor, { file: new File(["a,b\n"], "a.csv"), kind: "Costs" });
    await run();
    expect((await site(viewer).get(unreadable.location!)).html).toContain("columns that the template does not have");
  });

  it("work without a key, for looking only", async () => {
    services.esims.client = null;
    const page = await site(editor).get(area);
    expect(page.html).toContain("eSIM Go is not connected.");
    expect(page.html).not.toContain("<button class=\"primary\"");
  });
});
