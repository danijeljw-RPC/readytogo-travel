import type { DataKeys } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { sha256Hex } from "../lib/ids.ts";
import { seal, unseal } from "../lib/protect.ts";
import type { Product } from "./checkout.ts";
import type { KeptParty } from "./party.ts";

/** Links a checkout payment to what the supplier is holding for it. */
export interface Prebook {
  id: string;
  operationKey: string;
  paymentReference: string;
  checkoutId: string;
  offerId: string;
  /** Set for a supplier that takes one order from each search. */
  supplierSearchId: string | null;
  provider: string;
  product: Product;
  supplierPrebookId: string | null;
  supplierTransactionId: string | null;
  /** Encrypted. Holds only what the supplier still needs, and is erased once it is booked and confirmed, or a day after expiry. */
  protectedDetails: string | null;
  browserTokenHash: string;
  returnTo: string;
  /** What the customer pays: the supplier's price less any voucher. */
  amount: number;
  currency: string;
  status: "AwaitingPayment" | "Booked";
  bookingReference: string | null;
  createdAt: Date;
  /** When an order was first sent, or null once the supplier has certainly not made one. */
  orderedAt: Date | null;
  expiresAt: Date;
}
/** How long a customer has to pay once the price is held. */
export const paymentWindowMs = 30 * 60_000;
/** How long after that a payment may still come in before the checkout is given up. */
export const latePaymentMs = 15 * 60_000;
/** How long after its price was held a booking keeps its details, and may still be made. */
export const detailRetentionMs = 24 * 60 * 60_000;
export interface PrebookDetails { browserToken: string; paymentSecret: string | null; /** Null once it is sent. */ party: KeptParty | null }

const columns = {
  id: "id", operationKey: "operation_key", paymentReference: "payment_reference", checkoutId: "checkout_id", offerId: "offer_id",
  supplierSearchId: "supplier_search_id", provider: "provider", product: "product", supplierPrebookId: "supplier_prebook_id", supplierTransactionId: "supplier_transaction_id",
  protectedDetails: "protected_details", browserTokenHash: "browser_token_hash", returnTo: "return_to", amount: "amount",
  currency: "currency", status: "status", bookingReference: "booking_reference", createdAt: "created_at", orderedAt: "ordered_at", expiresAt: "expires_at",
} satisfies Record<keyof Prebook, string>;
const names = Object.keys(columns) as (keyof Prebook)[];
const selected = names.map((name) => `${columns[name]} as "${name}"`).join(", ");

const find = (column: string) => (db: Db, value: string) =>
  db.one<Prebook>(`select ${selected} from booking.supplier_prebooks where ${column} = $1`, [value]);
const findPrebook = find("id");
export const findPrebookByOperation = find("operation_key");
export const findPrebookByPayment = find("payment_reference");
export const findPrebookByBooking = find("booking_reference");
const findByTokenHash = find("browser_token_hash");
export const hashToken = (token: string): string => sha256Hex(token).toUpperCase();
export const findPrebookByToken = (db: Db, token: string) => findByTokenHash(db, hashToken(token));

/** Returns false when the same operation already has a prebook. */
export const addPrebook = async (db: Db, prebook: Prebook): Promise<boolean> => await db.run(
  `insert into booking.supplier_prebooks (${names.map((name) => columns[name]).join(", ")})
   values (${names.map((_, index) => `$${index + 1}`).join(", ")}) on conflict (operation_key) do nothing`,
  names.map((name) => prebook[name])) > 0;

/** Whether an order has already been sent for an offer from this supplier search. */
export const isSearchUsed = async (db: Db, provider: string, supplierSearchId: string): Promise<boolean> => await db.one(
  "select 1 as used from booking.supplier_prebooks where provider = $1 and supplier_search_id = $2 and ordered_at is not null",
  [provider, supplierSearchId]) !== undefined;
/** Call before sending an order, and send it only when it is "Claimed". "SearchUsed" means an order for another offer from the same search went first. */
export async function claimOrder(db: Db, prebook: Prebook, now: Date): Promise<"Claimed" | "AlreadySent" | "SearchUsed"> {
  try {
    const claimed = await db.run("update booking.supplier_prebooks set ordered_at = $2 where id = $1 and ordered_at is null", [prebook.id, now]);
    return claimed ? "Claimed" : "AlreadySent";
  } catch (error) {
    if ((error as { constraint?: string }).constraint === "supplier_prebooks_one_order_per_search_idx") return "SearchUsed";
    throw error;
  }
}

/** The supplier has certainly not made the order, so its search may be used again. The details stay while they are needed to ask about the payment. */
export const releaseOrder = (db: Db, paymentReference: string, isPaymentKnown: boolean) => db.run(
  `update booking.supplier_prebooks set ordered_at = case when booking_reference is null then null else ordered_at end,
          protected_details = case when $2 then null else protected_details end
    where payment_reference = $1`, [paymentReference, isPaymentKnown]);

/** The supplier has said that the payment was not completed, so it has made nothing. The customer may still pay and be booked. */
export const forgetOrder = (db: Db, id: string) => db.run("update booking.supplier_prebooks set ordered_at = null where id = $1", [id]);

/** The supplier has it. Until it is confirmed, what asks about the payment is kept, without the travellers. */
export async function markBooked(db: Db, keys: DataKeys, id: string, bookingReference: string, isConfirmed: boolean): Promise<void> {
  const prebook = isConfirmed ? undefined : await findPrebook(db, id);
  const details = prebook && readDetails(keys, prebook);
  await db.run("update booking.supplier_prebooks set status = 'Booked', booking_reference = $2, protected_details = $3 where id = $1",
    [id, bookingReference, details ? protect(keys[0], prebook.paymentReference, { ...details, party: null }) : null]);
}
/** Nobody has to ask about the payment any more. */
export const forgetDetails = (db: Db, paymentReference: string) => db.run(
  "update booking.supplier_prebooks set protected_details = null where payment_reference = $1 and protected_details is not null", [paymentReference]);

const purpose = "prebook-details";

/** Encrypts the details for one payment. */
export const protect = (secret: string, paymentReference: string, details: PrebookDetails): string => seal(secret, purpose, paymentReference, details);

/** Opens the details, also for a payment that began before the key was changed. */
export const readDetails = (keys: DataKeys, { protectedDetails, paymentReference }: Prebook): PrebookDetails | null =>
  protectedDetails ? unseal<PrebookDetails>(keys, purpose, paymentReference, protectedDetails) : null;
