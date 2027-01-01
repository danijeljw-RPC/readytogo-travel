import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { accountIdOf, publish, publishedAt, saveCosts, saveItems, versionsOf } from "../src/esim/catalogue.ts";
import type { Family, Item } from "../src/esim/items.ts";
import { previewPrices, type Proposal, publishPrices } from "../src/esim/prices.ts";
import { acceptMargin, countMargins, listRules, marginsAt, type RuleInput, ruleProblem, saveRule, suggestPrices, withdrawAcceptance } from "../src/esim/pricing.ts";
import { saveBankRates } from "../src/fx/rates.ts";
import type { Services } from "../src/lib/api.ts";
import { useDatabase } from "./harness.ts";

describe("eSIM prices and margins", () => {
  const database = useDatabase();
  const start = new Date("2027-01-15T18:00:00.000Z");
  let now: Date;
  let services: Pick<Services, "db" | "now">;
  let ids: Record<string, string>;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts, esim.coverages, esim.price_lists, esim.price_drafts, esim.pricing_rules, fx.rates cascade");
    now = start;
    services = { db: database.db, now: () => now };
    await rates({ USD: "1.25", AUD: "2", JPY: "160" });
    const account = await accountIdOf(database.db, { issuer: "eSIM Go", account: "main", environment: "Test" }, start);
    const item = (sku: string, family: Family | null): Item => ({
      sku, name: sku, description: null, groups: [], family, tier: null, profile: null, validityDays: null, activation: null, highSpeed: null, throttleKbps: null, hotspot: null, technologies: null, allowances: [], hasRoaming: false, translations: [],
      countries: [{ code: "AU", kind: "Base", name: "Australia", region: null, networks: null }],
    });
    const saved = await database.db.transaction((tx) => saveItems(tx, account, [item("a", "Fixed"), item("b", "Premium"), item("c", null)], { source: "SupplierApi", createdBy: null, at: start }));
    ids = Object.fromEntries([...saved].map(([sku, { productId }]) => [sku, productId]));
    await publish(database.db, [...saved.values()], { startsAt: start, reason: "x", createdBy: "x", at: start });
  });
  const later = (hours: number) => { now = new Date(now.getTime() + hours * 3_600_000); };
  const rates = (per: Record<string, string>) => saveBankRates(database.db, { asOf: now.toISOString().slice(0, 10), rates: Object.entries(per).map(([currency, perEur]) => ({ currency, perEur })) }, now);
  const pay = (sku: string, currency: string, amount: number) => saveCosts(database.db, [{ productId: ids[sku]!, currency, amount }], { source: "Staff", createdBy: "x", at: now });
  const plain: RuleInput = { currency: "AUD", family: null, markupPercent: 40, minimumMarginPercent: 0, minimumMinor: 1, roundTo: 1, roundEnding: 0, feePercent: 0, feeMinor: 0, rewardPercent: 0, isWithdrawn: false, reason: "Test" };
  const rule = async (change: Partial<RuleInput> = {}) => expect(await saveRule(services, "staff-1", { ...plain, ...change }, randomUUID())).toBeNull();
  const suggest = async (currency = "AUD", family: Family | null = null) => {
    const done = await suggestPrices(services, "staff-1", randomUUID(), currency, family);
    if (typeof done === "string") return done;
    return Object.fromEntries((await database.db.query<{ sku: string; amount: number }>("select p.sku, i.amount_minor as amount from esim.price_draft_items i join esim.products p on p.id = i.product_id where draft_id = $1 order by 1", [done.draftId])).map(({ sku, amount }) => [sku, amount]));
  };
  const sell = async (prices: [sku: string, currency: string, amount: number][]) => {
    const draftId = randomUUID();
    await database.db.run("insert into esim.price_drafts (id, name, created_by, created_at) values ($1, 'x', 'x', $2)", [draftId, now]);
    for (const [sku, ...price] of prices) await database.db.run("insert into esim.price_draft_items values ($1, $2, $3, $4)", [draftId, ids[sku], ...price]);
    const proposal: Proposal = { draftId, mode: "Merge", currencies: null, regions: null };
    const { key } = await previewPrices(services, proposal) as { key: string };
    expect(typeof await publishPrices(services, "x", proposal, { requestId: randomUUID(), key, startsAt: null, reason: "x", acceptsRemovals: true, acceptsBreaches: true })).toBe("object");
  };
  const margins = (at = now, group: "low" | "accepted" | "unknown" | "all" = "all") => marginsAt(database.db, at, null, group, 0, 99);

  it("tell markup from margin", async () => {
    await pay("a", "AUD", 10);
    await rule();
    expect(await suggest()).toEqual({ a: 1400 });
    await sell([["a", "AUD", 1400]]);
    later(1);
    expect(await margins()).toMatchObject([{ sku: "a", cost: 10, converted: 10, marginPercent: 28.57, leftPercent: 28.57, isLow: false, priceAud: 14 }]);
  });

  it("are suggested from the supplier's currency, in the decimals of ours", async () => {
    await pay("a", "USD", 10);
    await enterKwd();
    for (const currency of ["AUD", "JPY", "USD", "KWD"]) await rule({ currency });
    // 10 USD are 16 AUD, 1,280 JPY and 3 KWD.
    expect([await suggest("AUD"), await suggest("JPY"), await suggest("USD"), await suggest("KWD")]).toEqual([{ a: 2240 }, { a: 1792 }, { a: 1400 }, { a: 4200 }]);
  });
  const enterKwd = () => rates({ KWD: "0.375" });

  it.each([
    [{}, 10, 1400], [{ roundTo: 100, roundEnding: 99 }, 10, 1499], [{ roundTo: 100, roundEnding: 0 }, 10, 1400], [{ roundTo: 100, roundEnding: 99 }, 10.707142, 1499], [{ roundTo: 100, roundEnding: 99 }, 10.707143, 1599], [{ roundTo: 5 }, 10.01, 1405],
    [{ minimumMinor: 500 }, 1, 500], [{ minimumMinor: 500, roundTo: 100, roundEnding: 95 }, 1, 595], [{ markupPercent: 0 }, 0.000001, 1], [{ markupPercent: 0 }, 3, 300],
    // A third of the price has to be left: 10 / (1 - 0.3333), although the markup alone makes 14.
    [{ minimumMarginPercent: 33.33 }, 10, 1500], [{ minimumMarginPercent: 50, feePercent: 2, rewardPercent: 3, feeMinor: 30 }, 10, 2289], [{ minimumMarginPercent: 50 }, 10, 2000],
  ] as const)("are rounded up and never below what the rule asks: %j of %d", async (change, paid, expected) => {
    await pay("a", "AUD", paid);
    await rule(change);
    expect(await suggest()).toEqual({ a: expected });
    await sell([["a", "AUD", expected]]);
    later(1);
    // Selling at cost is never right, even when a rule allows it.
    expect((await margins())[0]!.isLow).toBe(paid === 3);
  });

  it("use the family's own rule first, and the general one once that is withdrawn", async () => {
    for (const sku of ["a", "b", "c"]) await pay(sku, "AUD", 10);
    await rule();
    await rule({ family: "Premium", markupPercent: 100 });
    expect(await suggest()).toEqual({ a: 1400, b: 2000, c: 1400 });
    expect(await suggest("AUD", "Premium")).toEqual({ b: 2000 });
    await rule({ family: "Premium", isWithdrawn: true });
    await rule({ markupPercent: 50 });
    expect(await suggest()).toEqual({ a: 1500, b: 1500, c: 1500 });
    expect(await listRules(database.db)).toMatchObject([{ family: null, markupPercent: 50 }]);
  });

  it("use the family that is published, until staff publish another", async () => {
    await pay("a", "AUD", 10);
    await rule({ markupPercent: 50, family: "Fixed" }); await rule({ markupPercent: 400, family: "Premium" });
    later(1);
    const [account] = await database.db.query<{ id: number }>("select id from esim.supplier_accounts");
    const published = (await versionsOf(database.db, [(await publishedAt(database.db, now)).find(({ productId }) => productId === ids.a)!.versionId])).values().next().value!;
    const { productId, versionId: _, number: __, createdAt: ___, ...item } = published;
    const saved = (await saveItems(database.db, account!.id, [{ ...item, family: "Premium" }], { source: "Upload", createdBy: "x", at: now })).get("a")!;
    const suggested = () => database.db.one<{ price: number }>("select esim.suggested_price(1000, r) as price from esim.rule_at($1, 'AUD', $2) r", [productId, now]);
    later(1);
    expect(await suggested()).toEqual({ price: 1500 });
    await publish(database.db, [{ productId, versionId: saved.versionId }], { startsAt: now, reason: "x", createdBy: "x", at: now });
    expect(await suggested()).toEqual({ price: 5000 });
  });

  it("leave out what has no cost or rule, and refuse rates that are too old", async () => {
    await pay("a", "USD", 10);
    await pay("b", "AED", 10);
    expect(await suggest()).toBe("nothing_to_suggest");
    await rule();
    await rule({ currency: "USD" });
    expect(await suggestPrices(services, "x", randomUUID(), "AUD", null)).toMatchObject({ prices: 1, leftOut: 2 });
    later(6 * 24);
    expect(await suggest()).toBe("rates_stale");
    expect(await suggest("USD")).toEqual({ a: 1400 });
    expect(await suggest("XXQ")).toBe("currency_invalid");
    const id = randomUUID();
    expect(await Promise.all([1, 2].map(() => suggestPrices(services, "x", id, "USD", null)))).toMatchObject([{ draftId: id }, { draftId: id }]);
  });

  it("show a low margin again after a new rate or cost, without changing any price", async () => {
    await pay("a", "USD", 10);
    await rule({ minimumMarginPercent: 20 });
    await sell([["a", "AUD", 2240], ["b", "AUD", 500], ["a", "JPY", 1792]]);
    later(1);
    const before = now;
    expect(await countMargins(database.db, now, null)).toEqual({ low: 0, accepted: 0, unknown: 1, all: 3, stale: 0 });
    later(24);
    await rates({ USD: "1.25", AUD: "2.4", JPY: "160" });
    // 10 USD are 19.20 AUD now.
    expect(await margins(now, "low")).toMatchObject([{ sku: "a", currency: "AUD", amountMinor: 2240, converted: 19.2, marginPercent: 14.29, minimumPercent: 20 }]);
    expect(await margins(before, "low")).toEqual([]);
    expect((await margins(before)).find(({ currency, sku }) => currency === "JPY" && sku === "a")).toMatchObject({ priceAud: 22.4 });
    later(1);
    await pay("a", "USD", 12);
    expect((await margins(now, "low")).map(({ currency, marginPercent }) => [currency, marginPercent])).toEqual([["AUD", -2.86]]);
    later(1);
    await pay("a", "USD", 15);
    expect((await margins(now, "low")).map(({ currency }) => currency)).toEqual(["AUD", "JPY"]);
    expect((await margins()).filter(({ sku }) => sku === "a").map(({ amountMinor }) => amountMinor).sort()).toEqual([1792, 2240]);
  });

  it("can be accepted with a reason, until they get worse or the price is another", async () => {
    await pay("a", "AUD", 10);
    await rule({ minimumMarginPercent: 50 });
    await sell([["a", "AUD", 1400]]);
    later(1);
    const accept = (leftPercent = 28.57, reason = "Launch offer") => acceptMargin(services, "staff-2", { productId: ids.a!, currency: "AUD", amountMinor: 1400, leftPercent, reason });
    expect([await accept(10), await accept(28.57, " ")]).toEqual(["margin_changed", "reason_invalid"]);
    expect(await accept()).toBeNull();
    later(1);
    expect(await countMargins(database.db, now, null)).toMatchObject({ low: 0, accepted: 1 });
    await pay("a", "AUD", 9);
    expect(await countMargins(database.db, now, null)).toMatchObject({ low: 0, accepted: 1 });
    later(1);
    await pay("a", "AUD", 10.5);
    expect(await countMargins(database.db, now, null)).toMatchObject({ low: 1, accepted: 0 });
    expect(await accept(25)).toBeNull();
    later(1);
    expect(await countMargins(database.db, now, null)).toMatchObject({ accepted: 1 });
    expect(await withdrawAcceptance(services, "staff-2", ids.a!, "AUD", "Offer is over")).toBeNull();
    expect(await withdrawAcceptance(services, "staff-2", ids.a!, "AUD", "Offer is over")).toBe("margin_changed");
    later(1);
    expect(await countMargins(database.db, now, null)).toMatchObject({ low: 1 });
    expect(await accept(25)).toBeNull();
    later(1);
    await sell([["a", "AUD", 1399]]);
    later(1);
    expect(await countMargins(database.db, now, null)).toMatchObject({ low: 1, accepted: 0 });
    expect(await database.db.query(`select reason, created_by as by from esim.margin_overrides order by id`)).toEqual(["Launch offer", "Launch offer", "Offer is over", "Launch offer"].map((reason) => ({ reason, by: "staff-2" })));
  });

  it("have to be accepted again when another price came in between", async () => {
    await pay("a", "AUD", 10);
    await rule({ minimumMarginPercent: 50 });
    await sell([["a", "AUD", 1400]]);
    later(1);
    expect(await acceptMargin(services, "staff-2", { productId: ids.a!, currency: "AUD", amountMinor: 1400, leftPercent: 28.57, reason: "Launch offer" })).toBeNull();
    later(1);
    // The same price in a new list is still the one that was accepted.
    await sell([["a", "AUD", 1400], ["b", "AUD", 5000]]);
    later(1);
    expect(await countMargins(database.db, now, null)).toMatchObject({ accepted: 1 });
    await sell([["a", "AUD", 1500]]);
    later(1);
    await sell([["a", "AUD", 1400]]);
    later(1);
    expect(await countMargins(database.db, now, null)).toMatchObject({ low: 1, accepted: 0 });
  });

  it("have to be looked at again before publishing when a rule changed what is left", async () => {
    await pay("a", "AUD", 10);
    await rule({ minimumMarginPercent: 50 });
    const draftId = randomUUID();
    await database.db.run("insert into esim.price_drafts (id, name, created_by, created_at) values ($1, 'x', 'x', $2)", [draftId, now]);
    await database.db.run("insert into esim.price_draft_items (draft_id, product_id, currency, amount_minor) values ($1, $2, 'AUD', 1400)", [draftId, ids.a]);
    const proposal: Proposal = { draftId, mode: "Replace", currencies: null, regions: null };
    const seen = await previewPrices(services, proposal);
    if (typeof seen === "string") throw new Error(seen);
    expect(seen.breaches).toBe(1);
    later(1);
    await rule({ minimumMarginPercent: 50, feePercent: 40 });
    later(1);
    expect(await publishPrices(services, "staff-2", proposal, { requestId: randomUUID(), key: seen.key, startsAt: null, reason: "x", acceptsRemovals: true, acceptsBreaches: true })).toBe("prices_changed");
  });

  it("refuse rules that make no sense", () => {
    const of = (change: Partial<RuleInput>) => ruleProblem({ ...plain, ...change });
    expect([of({}), of({ currency: "XXQ" }), of({ markupPercent: -1 }), of({ markupPercent: 1.005 }), of({ markupPercent: Number.NaN }), of({ minimumMarginPercent: 60, feePercent: 40 }), of({ rewardPercent: 51 }),
      of({ minimumMinor: 0 }), of({ feeMinor: 0.5 }), of({ roundTo: 10, roundEnding: 10 }), of({ roundTo: 0 }), of({ reason: "" })])
      .toEqual([null, "currency_invalid", "markup_invalid", "markup_invalid", "markup_invalid", "percent_impossible", "percent_invalid", "amount_invalid", "amount_invalid", "rounding_invalid", "rounding_invalid", "reason_invalid"]);
  });
});
