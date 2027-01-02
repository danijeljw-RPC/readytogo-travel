import type { Services } from "../lib/api.ts";
import { isDate, latestDay } from "../lib/dates.ts";
import { hasCents } from "../lib/money.ts";
import type { Environment } from "../search/capabilities.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

// What Nuitée really paid us or charged us. It sends no such thing to us, so staff copy it from its statements.

export const entryKinds = {
  Commission: "Commission", TicketingFee: "Ticketing fee", ServicingFee: "Fee for changing a booking", SearchFee: "Searches and other use", Dispute: "Chargeback", Voucher: "Coupons and points on our card",
  Exchange: "Exchange difference", Other: "Other", Checked: "Checked, nothing more expected",
} as const;
export type EntryKind = keyof typeof entryKinds;
export const isEntryKind = (value: string): value is EntryKind => Object.hasOwn(entryKinds, value);

export interface EntryInput {
  environment: Environment; kind: EntryKind; /** Nuitée's ID of the booking, or empty. */ booking: string; currency: string; /** Above zero came to us. Not used for a check. */ amount: number;
  bookedOn: string; statement: string; isContested: boolean; note: string;
}
const needsBooking: readonly EntryKind[] = ["Commission", "TicketingFee", "ServicingFee", "Checked"];

export const addEntry = ({ db, now }: Pick<Services, "db" | "now">, input: EntryInput, requestId: string, subject: string): Promise<string | null> => db.transaction(async (tx) => {
  const { environment, kind, booking, currency, bookedOn, statement, isContested } = input;
  const note = input.note.trim();
  const amount = kind === "Checked" ? 0 : input.amount;
  if (!/^[A-Z]{3}$/.test(currency)) return "currency_invalid";
  if (kind !== "Checked" && (!hasCents(amount) || amount === 0 || Math.abs(amount) > 9_999_999)) return "amount_invalid";
  if (!isDate(bookedOn) || bookedOn > latestDay(now())) return "day_invalid";
  if (!statement.trim() || statement.length > 200) return "statement_invalid";
  if (note.length > 500) return "note_invalid";
  if (isContested && (amount >= 0 || !note)) return "contested_invalid";
  if (kind === "Checked" && !note) return "note_missing";
  if (!booking && needsBooking.includes(kind)) return "booking_missing";
  const found = booking ? await tx.one<{ id: string }>(
    "select component_booking_id as id from booking.supplier_amounts where booking_reference = $1 and environment = $2 and provider = $3 order by id desc limit 1", [booking, environment, LITEAPI]) : undefined;
  if (booking && !found) return "booking_unknown";
  await tx.run(
    `insert into booking.supplier_ledger (request_id, environment, provider, kind, component_booking_id, booking_reference, currency, amount, booked_on, statement, is_contested, note, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict (request_id) do nothing`,
    [requestId, environment, LITEAPI, kind, found?.id ?? null, booking || null, currency, amount, bookedOn, statement.trim(), isContested, note || null, subject, now()]);
  return null;
});
