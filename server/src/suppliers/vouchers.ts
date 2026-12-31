import type { Benefit } from "../coupons/discount.ts";
import { fromCents, toCents } from "../lib/money.ts";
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
  /** What staff see at Nuitée. Never customer data. */
  description?: string;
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

const daysFrom = (date: string, days: number): string =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

export const createVoucher = async (client: LiteApiClient, voucher: VoucherInput): Promise<number> => {
  const { benefit, budget } = voucher;
  if (benefit.kind === "percentage" && fromCents(toCents(benefit.value)) !== benefit.value) {
    throw new Error("A voucher percentage has at most two decimals.");
  }
  const reply = await client.postVouchers({
    voucher_code: voucher.code,
    discount_type: benefit.kind,
    discount_value: benefit.value,
    minimum_spend: voucher.minimumSpend,
    maximum_discount_amount: benefit.kind === "percentage" ? benefit.maximum : benefit.value,
    currency: voucher.currency,
    // Nuitée reads these as midnight UTC, late morning here, so a day is added at each end; we enforce the real dates.
    validity_start: daysFrom(voucher.startsOn, -1),
    validity_end: daysFrom(voucher.endsOn, 1),
    usages_limit: voucher.usageLimit,
    ...(budget === null ? {} : { budget }),
    status: "active",
    description: voucher.description ?? "RTGT coupon",
    terms_and_conditions: voucher.terms,
  }, "voucher creation");
  return idOf(at(reply, "voucher"), "voucher creation");
};

/** Null only once every page has been read: there is no proven filter by code. */
export const findVoucher = async (client: LiteApiClient, code: string): Promise<VoucherState | null> => {
  const wanted = code.toUpperCase();
  let unnamed = false;
  for (let page = 1; ; page++) {
    const reply = await client.getVouchers(page, "voucher lookup");
    const vouchers = at(reply, "vouchers");
    const totalPages = number(reply, "pagination", "totalPages");
    if (!Array.isArray(vouchers) || totalPages === null) throw unreadable("voucher lookup");
    const found = vouchers.find((voucher: Json) => text(voucher, "voucher_code")?.toUpperCase() === wanted);
    if (found !== undefined) {
      const status = text(found, "status");
      const remainingUses = number(found, "remaining_uses");
      const budgetUsed = number(found, "budget_used");
      if (status === null || remainingUses === null || budgetUsed === null) throw unreadable("voucher lookup");
      return { id: idOf(found, "voucher lookup"), status, remainingUses, budgetUsed };
    }
    // An entry without a code could be the one wanted.
    unnamed ||= vouchers.some((voucher: Json) => text(voucher, "voucher_code") === null);
    if (page >= totalPages) {
      if (unnamed) throw unreadable("voucher lookup");
      return null;
    }
  }
};

export const setVoucherStatus = async (client: LiteApiClient, id: number, status: "active" | "inactive"): Promise<void> => {
  await client.putVoucherStatus(id, { status }, "voucher status");
};
