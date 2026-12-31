import { describe, expect, it } from "vitest";
import { type Benefit, discountOn } from "../src/coupons/discount.ts";
import { SupplierError } from "../src/suppliers/http.ts";
import { createLiteApiClient } from "../src/suppliers/liteapi.ts";
import { createVoucher, findVoucher, setVoucherStatus, type VoucherInput } from "../src/suppliers/vouchers.ts";
import { SupplierStub } from "./supplier-stub.ts";

const fixed: Benefit = { kind: "fixed_amount", value: 20 };
const percentage: Benefit = { kind: "percentage", value: 12.5, maximum: 50 };
const voucher: VoucherInput = {
  code: "RTGT-ABCDE23456", benefit: fixed, currency: "AUD", minimumSpend: 100, startsOn: "2027-01-01", endsOn: "2027-06-30",
  usageLimit: 2, budget: 40, terms: "One per stay.",
};
const body = {
  voucher_code: "RTGT-ABCDE23456", discount_type: "fixed_amount", discount_value: 20, minimum_spend: 100, maximum_discount_amount: 20,
  currency: "AUD", validity_start: "2026-12-31", validity_end: "2027-07-01", usages_limit: 2, budget: 40, status: "active",
  description: "RTGT coupon", terms_and_conditions: "One per stay.",
};

const setUp = () => {
  const stub = new SupplierStub();
  return { stub, client: createLiteApiClient(stub.fetch, "sand_test") };
};
const listed = (id: number, code: string) => ({ id, voucher_code: code, status: "active", remaining_uses: 1, budget_used: 12.5 });
const page = (number: number, totalPages: number, ...vouchers: unknown[]) =>
  ({ vouchers, pagination: { page: number, limit: 100, total: vouchers.length, totalPages } });
const incomplete = { kind: "Unavailable", status: 200, supplierCode: "incomplete_response" };

describe("coupon discount", () => {
  it.each([
    [740.15, fixed, 20],
    [740.15, { kind: "percentage", value: 10, maximum: 15 }, 15],
    // Exactly 74.015, so the half cent goes up.
    [740.15, { kind: "percentage", value: 10, maximum: 1000 }, 74.02],
    [0.05, { kind: "percentage", value: 10, maximum: 1 }, 0.01],
    [100.04, { kind: "percentage", value: 12.5, maximum: 1000 }, 12.51],
    // Nuitée keeps two decimals, so 12.3456 is 12.35 there.
    [1000, { kind: "percentage", value: 12.3456, maximum: 1000 }, 123.5],
    [5, { kind: "percentage", value: 0.7, maximum: 1000 }, 0.04],
  ] satisfies [number, Benefit, number][])("takes %s with %j off as %s", (price, benefit, discount) => {
    expect(discountOn(price, benefit)).toBe(discount);
  });
});

describe("Nuitée vouchers", () => {
  it.each([
    [fixed, body],
    [percentage, { ...body, discount_type: "percentage", discount_value: 12.5, maximum_discount_amount: 50 }],
  ])("creates a voucher for %j", async (benefit, expected) => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: listed(115904, voucher.code) });
    expect(await createVoucher(client, { ...voucher, benefit })).toBe(115904);
    const call = stub.last("POST /vouchers");
    expect(call.url).toBe("https://da.liteapi.travel/vouchers");
    expect(call.headers.get("x-api-key")).toBe("sand_test");
    expect(call.body).toStrictEqual(expected);
  });

  it("leaves out a budget that is not set", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: listed(1, voucher.code) });
    await createVoucher(client, { ...voucher, budget: null });
    expect(stub.last("POST /vouchers").body).not.toHaveProperty("budget");
  });

  it("will not send a percentage that Nuitée would round", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: listed(1, voucher.code) });
    const failure = await createVoucher(client, { ...voucher, benefit: { kind: "percentage", value: 12.345, maximum: 50 } })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SupplierError);
    expect(stub.calls).toHaveLength(0);
  });

  it("does not know the outcome when the reply has no id", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { voucher: { voucher_code: voucher.code } });
    await expect(createVoucher(client, voucher)).rejects.toMatchObject(incomplete);
  });

  it("reports a refusal as rejected", async () => {
    const { stub, client } = setUp();
    stub.reply("POST /vouchers", { message: "Voucher code already exists" }, 400);
    const failure = await createVoucher(client, voucher).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SupplierError);
    expect(failure).toMatchObject({ kind: "Rejected", status: 400, supplierDescription: "Voucher code already exists" });
  });

  it("pages until it finds the code, whatever its letter case", async () => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers?page=1&limit=100", page(1, 3, listed(1, "OTHER")));
    stub.reply("GET /vouchers?page=2&limit=100", page(2, 3, listed(2, "rtgt-abcde23456")));
    expect(await findVoucher(client, voucher.code)).toEqual({ id: 2, status: "active", remainingUses: 1, budgetUsed: 12.5 });
    expect(stub.calls.map((call) => call.url)).toEqual([
      "https://da.liteapi.travel/vouchers?page=1&limit=100", "https://da.liteapi.travel/vouchers?page=2&limit=100",
    ]);
  });

  it.each([0, 2])("finds nothing after %s pages", async (totalPages) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers", page(1, totalPages));
    expect(await findVoucher(client, voucher.code)).toBeNull();
    expect(stub.calls).toHaveLength(Math.max(1, totalPages));
  });

  // "Not there" lets a voucher be created again, so an unreadable list must not say it.
  it.each([
    {}, { vouchers: [] }, { pagination: { totalPages: 0 } }, page(1, 1, { voucher_code: voucher.code }),
  ])("does not call a voucher absent after the reply %j", async (reply) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers", reply);
    await expect(findVoucher(client, voucher.code)).rejects.toMatchObject(incomplete);
  });

  it.each([{ id: 3 }, { id: 3, voucher_code: "" }])("does not call a voucher absent when a page lists %j", async (entry) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers?page=1&limit=100", page(1, 2, entry));
    stub.reply("GET /vouchers?page=2&limit=100", page(2, 2, listed(4, "OTHER")));
    await expect(findVoucher(client, voucher.code)).rejects.toMatchObject(incomplete);
  });

  it.each(["status", "remaining_uses", "budget_used"])("does not guess a missing %s", async (field) => {
    const { stub, client } = setUp();
    stub.reply("GET /vouchers", page(1, 1, { ...listed(5, voucher.code), [field]: undefined }));
    await expect(findVoucher(client, voucher.code)).rejects.toMatchObject(incomplete);
  });

  it("sets a voucher's status", async () => {
    const { stub, client } = setUp();
    stub.reply("PUT /vouchers/115904/status", {});
    await setVoucherStatus(client, 115904, "inactive");
    const call = stub.last("PUT /vouchers/115904/status");
    expect(call.url).toBe("https://da.liteapi.travel/vouchers/115904/status");
    expect(call.body).toEqual({ status: "inactive" });
  });
});
