import { formatDateTime, localTime } from "../lib/dates.ts";
import { formatMoney } from "../lib/money.ts";

// Search and the final price check share this wording, so an unchanged offer keeps its hash.

const deadline = (moment: Date, timeZone: string | null): string => {
  const local = localTime(moment, timeZone);
  return local ? `${formatDateTime(local)} local time at the hotel` : `${formatDateTime(moment.toISOString())} UTC`;
};

export function hotelTerms(
  refundable: boolean, freeUntil: Date | null, timeZone: string | null, board: string, payAtProperty: number, currency: string,
): string {
  const cancellation = !refundable ? "Non-refundable."
    : freeUntil ? `Free cancellation until ${deadline(freeUntil, timeZone)}.`
    : "Refundable under the property's cancellation policy.";
  const atProperty = payAtProperty > 0 ? ` ${currency} ${formatMoney(payAtProperty)} is payable at the property.` : "";
  return `${board}. ${cancellation}${atProperty}`;
}

export function flightTerms(fareName: string, baggage: string, refundable: boolean | null, changeable: boolean | null): string {
  const refund = refundable === null ? "Refund rules set by the airline."
    : refundable ? "Refundable, fees may apply." : "Non-refundable.";
  const change = changeable === null ? "Change rules set by the airline."
    : changeable ? "Changes allowed, fees may apply." : "No changes.";
  return `${fareName} fare. ${baggage}. ${refund} ${change}`;
}
