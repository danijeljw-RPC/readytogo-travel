import { SupplierError } from "../src/suppliers/http.ts";
import type { EsimGoClient, OrderLine, Organisation, PlanState, ProfileState, SupplierOrder, ValidatedOrder } from "../src/esim/esim-go.ts";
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
  /** Every order that was made, which is what we pay for. */
  made: SupplierOrder[] = [];
  now = () => new Date();
  /** What happens to the next orders, and then no more: it is refused, or it is made or not and the answer is lost, or it is slow to get its eSIM. */
  next: ("refused" | "unauthorised" | "lost_before" | "lost_after" | "slow")[] = [];
  /** Runs while an order is on its way. */
  during: () => Promise<void> = async () => {};
  isListDown = false;
  mostListed = 1000;
  isHidden = false;
  isOn = true;
  /** Plans that eSIM Go would not put on an eSIM, and what it says when it cannot tell. */
  incompatible = new Set<string>();
  isCompatibilityDown = false;
  /** How often the answer for a bundle fails, and why. */
  uncertain: Record<string, [times: number, kind: "Unavailable" | "NotFound"]> = {};
  checked: string[] = [];
  async isCompatible(iccid: string, sku: string) {
    this.checked.push(`${iccid} ${sku}`);
    if (this.isCompatibilityDown) throw new SupplierError("eSIM Go", "top-up check", "Unavailable", 503);
    const fails = this.uncertain[sku];
    if (fails && fails[0]-- > 0) throw new SupplierError("eSIM Go", "top-up check", fails[1], fails[1] === "NotFound" ? 404 : 429);
    return !this.incompatible.has(sku);
  }
  /** What was put on eSIMs later, by ICCID. */
  added: Record<string, PlanState[]> = {};
  /** A top-up is ordered, but does not show on its eSIM. */
  isTopUpHidden = false;
  add(sku: string, at = this.now(), onto?: string): SupplierOrder {
    const number = this.made.length + 1;
    if (onto) {
      const order = { reference: `go-${number}`, createdAt: at, currency: this.organisationNow.currency, total: this.prices[sku] ?? 0.001, lines: [{ sku, quantity: 1, esims: [{ iccid: onto, matchingId: null, smdpAddress: null }] }] };
      this.made.push(order);
      (this.added[onto] ??= []).push({ sku, assignment: `go-${number}-0`, assignedAt: at, state: "queued", initialBytes: null, remainingBytes: null, isUnlimited: null, startsAt: null, endsAt: null });
      return order;
    }
    const order = {
      reference: `go-${number}`, createdAt: at, currency: this.organisationNow.currency, total: this.prices[sku] ?? 0.001,
      lines: [{ sku, quantity: 1, esims: [{ iccid: `89000000000000${String(number).padStart(5, "0")}`, matchingId: `MATCH-${number}`, smdpAddress: "smdp.example.com" }] }],
    };
    this.made.push(order);
    return order;
  }
  async buy(sku: string, iccid?: string) {
    const what = this.next.shift();
    await this.during();
    if (what === "refused" || what === "unauthorised") throw new SupplierError("eSIM Go", "order", what === "refused" ? "Rejected" : "Unauthorised", what === "refused" ? 400 : 403);
    if (what === "lost_before") throw new SupplierError("eSIM Go", "order", "Unavailable", null);
    const order = this.add(sku, this.now(), iccid);
    if (what === "lost_after") throw new SupplierError("eSIM Go", "order", "Unavailable", 503);
    return what === "slow" ? { ...order, lines: order.lines.map((line) => ({ ...line, esims: [] })) } : order;
  }
  async order(reference: string) {
    const found = this.made.find((one) => one.reference === reference);
    if (!found) throw new SupplierError("eSIM Go", "order check", "NotFound", 404);
    return this.isHidden ? { ...found, lines: found.lines.map((line) => ({ ...line, esims: [] })) } : found;
  }
  async orders(from: Date, to: Date) {
    if (this.isListDown) throw new SupplierError("eSIM Go", "orders", "Unavailable", 500);
    const found = this.isHidden ? [] : this.made.filter(({ createdAt }) => createdAt! >= from && createdAt! <= to);
    return found.length >= this.mostListed ? "too_many" as const : found;
  }
  async installDetails(reference: string) { return this.isHidden ? [] : (await this.order(reference)).lines[0]!.esims; }
  /** How its eSIMs stand, by ICCID. */
  profiles: Record<string, ProfileState> = {};
  plans: Record<string, Partial<PlanState>> = {};
  /** ICCIDs that somebody asked about. */
  looked: string[] = [];
  isStateDown = false;
  async profile(iccid: string) {
    this.looked.push(iccid);
    if (this.isStateDown) throw new SupplierError("eSIM Go", "eSIM check", "Unavailable", 503);
    return this.profiles[iccid] ?? { status: "Released", firstInstalledAt: null };
  }
  async plansOn(iccid: string): Promise<PlanState[]> {
    const first = this.made.find(({ lines }) => lines[0]!.esims[0]?.iccid === iccid)!;
    return [
      { sku: first.lines[0]!.sku!, assignment: `a-${iccid}`, assignedAt: first.createdAt, state: "queued", initialBytes: null, remainingBytes: null, isUnlimited: null, startsAt: null, endsAt: null, ...this.plans[iccid] },
      ...(this.isTopUpHidden ? [] : this.added[iccid] ?? []),
    ];
  }
  async catalogue() { return []; }
  async bundle() { return {}; }
  get settings(): EsimSettings { return { account: { issuer: "eSIM Go", account: "main", environment: "Test" }, client: this, readEveryHours: 0, isBuyingOn: this.isOn }; }
}
/** As if staff had compared the supplier's prices and balance. Call it after clearShop. */
export async function trustSupplier(db: Db, at: Date, currency = "AUD") {
  const { id } = (await db.one<{ id: number }>("insert into esim.supplier_accounts (issuer, account, environment, created_at) values ('eSIM Go', 'main', 'Test', $1) returning id", [at]))!;
  await db.run("insert into esim.price_checks (account_id, sku, currency, expected, answered, organisation, organisation_currency, unit, created_by, created_at) values ($1, 'x', $2, 1, 1, 'RTGT', $3, 'Major', 'x', $4)", [id, currency, currency, at]);
  await db.run("insert into esim.balance_checks (account_id, currency, expected, answered, unit, created_by, created_at) values ($1, $2, 1, 1, 'Major', 'x', $3)", [id, currency, at]);
  return id;
}
