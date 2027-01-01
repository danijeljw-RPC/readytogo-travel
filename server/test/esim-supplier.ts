import type { EsimGoClient, OrderLine, Organisation, ValidatedOrder } from "../src/esim/esim-go.ts";
import type { EsimSettings } from "../src/esim/imports.ts";
import type { Db } from "../src/lib/db.ts";

/** Answers as eSIM Go does, without selling anything. Everything costs next to nothing until a test says otherwise. */
export class FakeEsimGo implements EsimGoClient {
  organisationNow: Organisation = { name: "RTGT", currency: "AUD", balance: 10_000, testCredit: 0 };
  prices: Record<string, number> = {};
  asked: OrderLine[][] = [];
  /** Changes the answer, or throws instead of it. */
  change: (answer: ValidatedOrder) => ValidatedOrder | Promise<ValidatedOrder> = (answer) => answer;
  async organisation() { return this.organisationNow; }
  async validate(lines: OrderLine[]) {
    this.asked.push(lines);
    const priced = lines.map(({ sku, quantity }) => ({ sku, quantity, price: this.prices[sku] ?? 0.001 }));
    return this.change({ isValid: true, currency: this.organisationNow.currency, total: Math.round(priced.reduce((sum, { quantity, price }) => sum + quantity * price, 0) * 100) / 100, lines: priced });
  }
  async catalogue() { return []; }
  async bundle() { return {}; }
  get settings(): EsimSettings { return { account: { issuer: "eSIM Go", account: "main", environment: "Test" }, client: this, readEveryHours: 0 }; }
}
/** As if staff had compared the supplier's prices and balance. Call it after clearShop. */
export async function trustSupplier(db: Db, at: Date, currency = "AUD") {
  const { id } = (await db.one<{ id: number }>("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ('eSIM Go', 'main', 'Test', $1) returning id", [at]))!;
  await db.run("insert into esim.price_checks (account_id, sku, currency, expected, answered, organisation, organisation_currency, unit, created_by, created_at) values ($1, 'x', $2, 1, 1, 'RTGT', $3, 'Major', 'x', $4)", [id, currency, currency, at]);
  await db.run("insert into esim.balance_checks (account_id, currency, expected, answered, unit, created_by, created_at) values ($1, $2, 1, 1, 'Major', 'x', $3)", [id, currency, at]);
  return id;
}
