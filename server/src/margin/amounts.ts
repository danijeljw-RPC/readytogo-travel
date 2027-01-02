import type { Db } from "../lib/db.ts";
import { fromCents, toCents } from "../lib/money.ts";
import type { Environment } from "../search/capabilities.ts";
import { at, type Json, number, text } from "../suppliers/json.ts";

// What Nuitée says about the money of a booking. For staff only: what we earn never reaches a customer.

/** Null is what it does not say, which is not the same as nothing. */
export interface SupplierAmounts {
  currency: string; total: number;
  base: number | null; taxes: number | null; fees: number | null;
  commission: number | null; isWorkedOut: boolean;
  ticketingFee: number | null; merchantFee: number | null; ancillaryFee: number | null; processingFee: number | null;
  voucher: number | null; goodwill: number | null;
  refunded: number | null; refundType: string | null; cancellationFee: number | null;
}

const currencyOf = (value: string | null): string | null => /^[A-Z]{3}$/.exec(value ?? "")?.[0] ?? null;
const short = (value: string | null): string | null => value?.slice(0, 50) ?? null;

/** Nuitée splits the commission when a partner sells through others. Then ours is the client's part. */
export function readHotelAmounts(booking: Json): SupplierAmounts | null {
  const [currency, total] = [currencyOf(text(booking, "currency")), number(booking, "price") ?? number(booking, "sellingPrice")];
  if (!currency || total === null) return null;
  const goodwill = at(booking, "goodwillPayment");
  return {
    currency, total, base: null, taxes: null, fees: null, commission: number(booking, "clientCommission") ?? number(booking, "commission"), isWorkedOut: false,
    ticketingFee: null, merchantFee: null, ancillaryFee: null, processingFee: number(booking, "processingFee"),
    voucher: number(booking, "voucherTotalAmount"), goodwill: text(goodwill, "currency") === currency ? number(goodwill, "amount") : null,
    refunded: number(booking, "amountRefunded"), refundType: short(text(booking, "refundType")), cancellationFee: null,
  };
}

/** An experience says what the card was charged and what we earn of it. */
export function readExperienceAmounts(booking: Json): SupplierAmounts | null {
  const [currency, total, refund] = [currencyOf(text(booking, "currency")), number(booking, "price"), at(booking, "refund")];
  if (!currency || total === null) return null;
  const isSame = text(refund, "currency") === currency;
  return {
    currency, total, base: null, taxes: null, fees: null, commission: number(booking, "clientCommission") ?? number(booking, "commission"), isWorkedOut: false,
    ticketingFee: null, merchantFee: null, ancillaryFee: null, processingFee: null, voucher: number(booking, "voucherTotalAmount"), goodwill: null,
    refunded: isSame ? number(refund, "refundAmount") : null, refundType: short(text(refund, "refundType")), cancellationFee: isSame ? number(refund, "cancellationFee") : null,
  };
}

/**
 * Flights never state our commission. Base, taxes and fees are the airline's own amounts and only the total has our part, so the rest is ours. With seats or
 * bags in the price that no longer holds, as their own prices are not known, and nothing is worked out.
 */
export function readFlightAmounts(booking: Json): SupplierAmounts | null {
  const pricing = at(booking, "pricing");
  const [currency, total] = [currencyOf(text(pricing, "currency")), number(pricing, "totalAmount")];
  if (!currency || total === null) return null;
  const fare = at(booking, "journey", "pricing", "display") ?? at(booking, "journey", "price");
  const isSame = text(fare, "currency") === currency && number(fare, "total") !== null && toCents(number(fare, "total")!) === toCents(total);
  const [base, taxes, fees] = isSame ? [number(fare, "base"), number(fare, "taxes"), number(fare, "fees")] : [null, null, null];
  const rest = base === null || taxes === null || fees === null ? null : toCents(total) - toCents(base) - toCents(taxes) - toCents(fees);
  const ended = at(booking, "cancellation");
  const isEndedInSame = text(ended, "currency") === currency;
  return {
    currency, total, base, taxes, fees, commission: rest === null || rest < 0 ? null : fromCents(rest), isWorkedOut: rest !== null && rest >= 0,
    ticketingFee: number(pricing, "ticketingFee"), merchantFee: number(pricing, "merchantOfRecordFee"), ancillaryFee: number(pricing, "ancillaryFee"), processingFee: null,
    voucher: null, goodwill: null, refunded: isEndedInSame ? number(ended, "refund_amount") : null, refundType: short(text(ended, "refund_type")),
    cancellationFee: isEndedInSame ? number(ended, "cancellation_fee") : null,
  };
}

const stored = {
  currency: "currency", total: "total", base: "base", taxes: "taxes", fees: "fees", commission: "commission", isWorkedOut: "is_commission_worked_out", ticketingFee: "ticketing_fee", merchantFee: "merchant_fee",
  ancillaryFee: "ancillary_fee", processingFee: "processing_fee", voucher: "voucher", goodwill: "goodwill", refunded: "refunded", refundType: "refund_type", cancellationFee: "cancellation_fee",
} as const satisfies Record<keyof SupplierAmounts, string>;
const names = Object.keys(stored) as (keyof SupplierAmounts)[];
const isMoney = (name: string) => !["currency", "isWorkedOut", "refundType"].includes(name);
/** When a component `c` was ordered from its supplier. What the supplier says about its money may come much later. */
export const orderedAtSql = `coalesce((select min(p.ordered_at) from booking.supplier_prebooks p
  where p.booking_reference = c.provider_booking_reference and p.checkout_id = c.checkout_session_id), c.created_at)`;

export const amountColumns = names.map((name) => `${stored[name]}${isMoney(name) ? "::float8" : ""} as "${name}"`).join(", ");

export interface Booked { componentId: string; environment: Environment; provider: string; reference: string; /** The day of check-out or of the last landing. */ endsOn: string | null }
/** Adds a line when the supplier says something else than last time. */
export async function keepAmounts(db: Db, now: Date, { componentId, environment, provider, reference, endsOn }: Booked, amounts: SupplierAmounts): Promise<void> {
  const last = await db.one<SupplierAmounts & { reference: string; endsOn: string | null }>(
    `select booking_reference as reference, ends_on::text as "endsOn", ${amountColumns} from booking.supplier_amounts where component_booking_id = $1 order by id desc limit 1`, [componentId]);
  if (last?.reference === reference && last.endsOn === endsOn && names.every((name) => last[name] === amounts[name])) return;
  await db.run(
    `insert into booking.supplier_amounts (component_booking_id, environment, provider, booking_reference, ends_on, observed_at, ${names.map((name) => stored[name]).join(", ")}) values ($1, $2, $3, $4, $5, $6, ${names.map((_, index) => `$${index + 7}`).join(", ")})`,
    [componentId, environment, provider, reference, endsOn, now, ...names.map((name) => amounts[name])]);
}
