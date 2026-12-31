import type { Benefit } from "../coupons/discount.ts";
import { SupplierError } from "./http.ts";
import { at, type Json, number, text } from "./json.ts";
import { LITEAPI, type LiteApiClient } from "./liteapi.ts";

export interface VoucherInput {
  code: string;
  benefit: Benefit;
  currency: "AUD";
  minimumSpend: number;
  startsOn: string;
  endsOn: string;
  usageLimit: number;
  budget: number | null;
  terms: string;
}

export interface VoucherState {
  id: number;
  status: string;
  remainingUses: number;
  budgetUsed: number;
}

// The outcome is unknown, never "no voucher".
const unreadable = (operation: string): SupplierError =>
  new SupplierError(LITEAPI, operation, "Unavailable", 200, "incomplete_response");

const idOf = (voucher: Json, operation: string): number => {
  const id = number(voucher, "id");
  if (id === null) throw unreadable(operation);
  return id;
};

export const createVoucher = async (client: LiteApiClient, voucher: VoucherInput): Promise<number> => {
  const { benefit, budget } = voucher;
  const reply = await client.postVouchers({
    voucher_code: voucher.code,
    discount_type: benefit.kind,
    discount_value: benefit.value,
    minimum_spend: voucher.minimumSpend,
    maximum_discount_amount: benefit.kind === "percentage" ? benefit.maximum : benefit.value,
    currency: voucher.currency,
    validity_start: voucher.startsOn,
    validity_end: voucher.endsOn,
    usages_limit: voucher.usageLimit,
    ...(budget === null ? {} : { budget }),
    status: "active",
    // Never customer data.
    description: "RTGT coupon",
    terms_and_conditions: voucher.terms,
  }, "voucher creation");
  return idOf(at(reply, "voucher"), "voucher creation");
};

/** Null only once every page has been read: there is no proven filter by code. */
export const findVoucher = async (client: LiteApiClient, code: string): Promise<VoucherState | null> => {
  const wanted = code.toUpperCase();
  for (let page = 1; ; page++) {
    const reply = await client.getVouchers(page, "voucher lookup");
    const vouchers = at(reply, "vouchers");
    const totalPages = number(reply, "pagination", "totalPages");
    if (!Array.isArray(vouchers) || totalPages === null) throw unreadable("voucher lookup");
    const found = vouchers.find((voucher: Json) => text(voucher, "voucher_code")?.toUpperCase() === wanted);
    if (found !== undefined) {
      return {
        id: idOf(found, "voucher lookup"), status: text(found, "status") ?? "",
        remainingUses: number(found, "remaining_uses") ?? 0, budgetUsed: number(found, "budget_used") ?? 0,
      };
    }
    if (page >= totalPages) return null;
  }
};

export const setVoucherStatus = async (client: LiteApiClient, id: number, status: "active" | "inactive"): Promise<void> => {
  await client.putVoucherStatus(id, { status }, "voucher status");
};
