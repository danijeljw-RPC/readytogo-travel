import { randomUUID } from "node:crypto";
import { createEsimGoClient, perPage } from "../src/esim/esim-go.ts";
import type { EsimSettings } from "../src/esim/imports.ts";

// eSIM Go's side of each call, as its documentation for version 2.5 writes it, for tests that go through our own client. Every product, price and number in here is invented.

export interface Bundle { name: string; description: string; countries: { name: string; region: string; iso: string }[]; dataAmount: number; duration: number | null; price: number; profileName: string }
interface Ordered { item: string; iccid: string; matchingId: string; orderReference: string; createdDate: string; price: number }

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const refusal = (status: number, message: string) => answer({ message }, status);

export class EsimGoServer {
  readonly key = "test-key";
  stock: Bundle[] = [];
  balance = 1000;
  sold: Ordered[] = [];
  /** Bundles that can be priced, and are then refused when they are bought. */
  soldOut = new Set<string>();
  /** Every answer that it gave, by method and path. */
  answers: { call: string; body: unknown }[] = [];
  now = () => new Date();
  /** What customers did with their eSIMs, by ICCID. */
  installed = new Map<string, Date>();

  async fetch(url: string, init: RequestInit): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace("/v2.5", "");
    if ((init.headers as Record<string, string>)["X-API-Key"] !== this.key) return refusal(403, "access denied");
    const given = this.#answer(init.method ?? "GET", path, searchParams, typeof init.body === "string" ? JSON.parse(init.body) : null);
    this.answers.push({ call: `${init.method ?? "GET"} ${path}`, body: await given.clone().json() });
    return given;
  }
  #answer(method: string, path: string, asked: URLSearchParams, body: any): Response {
    const parts = path.split("/").slice(1).map(decodeURIComponent);
    if (path === "/organisation") return answer({ apiKey: "never shown", name: "Example Travel", currency: "USD", balance: this.balance, testCredit: 0, users: [{ emailAddress: "person@example.com" }] });
    if (path === "/catalogue") return answer(this.stock.slice((Number(asked.get("page")) - 1) * perPage, Number(asked.get("page")) * perPage).map((bundle) => this.#listed(bundle)));
    if (parts[0] === "catalogue") {
      const found = this.stock.find(({ name }) => name === parts[2]);
      return found ? answer({ ...this.#listed(found), countries: found.countries.map((country) => ({ country, networks: this.#networks })) }) : refusal(404, "bundle not found");
    }
    if (method === "POST" && path === "/orders") return this.#order(body);
    if (path === "/orders") return answer(this.sold.map((one) => this.#made(one)));
    if (parts[0] === "orders") { const found = this.sold.find((one) => one.orderReference === parts[1]); return found ? answer(this.#made(found)) : refusal(404, "order not found"); }
    if (path === "/esims/assignments") return answer(this.sold.filter((one) => one.orderReference === asked.get("reference")).map((one) => ({ ...this.#esim(one), profileStatus: "Released" })));
    const esim = this.sold.find(({ iccid }) => iccid === parts[1]);
    if (!esim) return refusal(404, "esim not found");
    const installed = this.installed.get(esim.iccid);
    if (parts[2] === "bundles") {
      const bytes = this.stock.find(({ name }) => name === esim.item)!.dataAmount * 1_000_000;
      return answer({ bundles: [{ name: esim.item, description: esim.item, assignments: [{
        id: "1", callTypeGroup: "data", initialQuantity: bytes, remainingQuantity: installed ? bytes / 2 : bytes, assignmentDateTime: esim.createdDate, assignmentReference: `${esim.orderReference}-0`,
        bundleState: installed ? "active" : "queued", unlimited: false, ...(installed ? { startTime: installed.toISOString(), endTime: new Date(installed.getTime() + 7 * 86_400_000).toISOString() } : {}),
      }] }] });
    }
    return answer({ iccid: esim.iccid, customerRef: "", matchingId: esim.matchingId, smdpAddress: "smdp.example.com", profileStatus: installed ? "Installed" : "Released", firstInstalledDateTime: installed?.getTime() ?? 0, pin: "0000", puk: "00000000" });
  }
  #networks = [{ name: "Example Mobile", brandName: "Example", mccMnc: ["999-01"], speeds: ["4G", "5G"] }];
  #listed = (bundle: Bundle) => ({
    ...bundle, groups: ["Standard Fixed"], speed: ["4G", "5G"], autostart: true, unlimited: false, roamingEnabled: [], billingType: "FixedCost", imageUrl: "", countryNetworks: bundle.countries.map((country) => ({ country, networks: this.#networks })),
    allowances: [{ type: "DATA", service: "STANDARD", description: "Data", amount: bundle.dataAmount, unit: "MB", unlimited: false }],
  });
  #esim = ({ iccid, matchingId }: Ordered) => ({ iccid, matchingId, smdpAddress: "smdp.example.com" });
  #made = (one: Ordered) => ({
    order: [{ type: "bundle", item: one.item, quantity: 1, subTotal: one.price, pricePerUnit: one.price, AllowReassign: false, iccids: [one.iccid], esims: [this.#esim(one)] }],
    total: one.price, currency: "USD", status: "completed", statusMessage: "Order completed: 1 eSIMs assigned", orderReference: one.orderReference, createdDate: one.createdDate, assigned: true,
  });
  #order({ type, order }: { type: string; order: { item: string; quantity: number; iccids?: string[] }[] }): Response {
    const lines = order.map((line) => ({ ...line, bundle: this.stock.find(({ name }) => name === line.item) }));
    if (lines.some(({ bundle }) => !bundle)) return refusal(400, "bundle not found");
    const total = Math.round(lines.reduce((sum, { quantity, bundle }) => sum + quantity * bundle!.price, 0) * 100) / 100;
    if (type === "validate") {
      return answer({ order: lines.map(({ item, quantity, bundle }) => ({ type: "bundle", item, quantity, subTotal: Math.round(quantity * bundle!.price * 100) / 100, pricePerUnit: bundle!.price })), total, valid: true, currency: "USD", createdDate: this.now().toISOString(), assigned: true });
    }
    const [line] = lines;
    if (lines.length !== 1 || line!.quantity !== 1 || line!.iccids) throw new Error("Only one new eSIM at a time is played here");
    if (this.soldOut.has(line!.item)) return refusal(400, "bundle is not available");
    const number = this.sold.length + 1;
    const made = { item: line!.item, iccid: `89990000000000${String(number).padStart(5, "0")}`, matchingId: `EXAMPLE-${number}`, orderReference: randomUUID(), createdDate: this.now().toISOString(), price: line!.bundle!.price };
    this.sold.push(made);
    this.balance -= made.price;
    return answer(this.#made(made));
  }
  get settings(): EsimSettings {
    return { account: { issuer: "eSIM Go", account: "main", environment: "Test" }, client: createEsimGoClient((url, init) => this.fetch(url, init), this.key), readEveryHours: 0, isBuyingOn: true };
  }
}
