import { randomBytes } from "node:crypto";
import type { Db } from "../lib/db.ts";
import { sha256Hex } from "../lib/ids.ts";
import { formatMoney } from "../lib/money.ts";
import type { OfferFacts, StayDetails } from "./facts.ts";
import { canBook, capabilityOf, type Environment } from "./capabilities.ts";
import type { Breakdown } from "./price.ts";
import { hasFeature, isBlocked, type Selling } from "./selling.ts";

/** The party the offer was priced for. Checkout must supply exactly these people. */
export interface OfferParty {
  adults: number;
  childAges: number[];
  infants: number;
  rooms: number;
}

/** The private supplier details behind one offer id. Customers only ever see the id. */
export interface IssuedOffer {
  offerId: string;
  provider: string;
  environment: Environment;
  pointOfSale: string;
  product: "Hotel" | "Flight" | "Experience";
  supplierOfferId: string;
  /** The supplier's search this came from, for a supplier that takes one order from each search. */
  supplierSearchId?: string | null;
  /** The supplier's name for the hotel. Missing for flights, and on offers saved before it was kept. */
  hotelId?: string | null;
  productDetail: string;
  /** Missing on offers saved before these were kept. */
  facts?: OfferFacts;
  total: number;
  currency: string;
  /** Of the total. Null when the supplier gave none, and missing on offers saved before it was kept. */
  breakdown?: Breakdown | null;
  terms: string;
  /** Not for the public. Missing on flights, and on offers saved before it was kept. */
  isPrivate?: boolean;
  carrierCode: string | null;
  party: OfferParty;
  /** Where the hotel is. Missing when unknown, and for flights. */
  timeZone?: string | null;
  /** Check-in, the last departure, or the day of an experience. */
  travelDate: string;
  issuedAt: string;
  expiresAt: string;
}

export const newOfferId = (): string => `off_${randomBytes(24).toString("hex")}`;
export const limitDetail = (value: string): string => (value.length <= 500 ? value : `${value.slice(0, 499)}…`);

export const offerTermsHash = (offer: IssuedOffer): string => sha256Hex(offer.terms).toUpperCase();
export const offerRevision = (offer: IssuedOffer): string =>
  sha256Hex(`${formatMoney(offer.total)}|${offer.currency}|${offer.terms}`).toUpperCase().slice(0, 32);

export const providerBinding = (offer: IssuedOffer): string => `${offer.provider}:${offer.offerId}`;
export function parseBinding(binding: string): { provider: string; offerId: string } | null {
  const separator = binding.indexOf(":");
  const [provider, offerId] = [binding.slice(0, separator), binding.slice(separator + 1)];
  return separator > 0 && offerId ? { provider, offerId } : null;
}

export async function saveOffers(db: Db, offers: readonly IssuedOffer[]): Promise<void> {
  if (offers.length === 0) return;
  await db.run(
    `insert into booking.supplier_offers (offer_id, payload, expires_at)
     select * from unnest($1::text[], $2::text[], $3::timestamptz[])`,
    [offers.map((offer) => offer.offerId), offers.map((offer) => JSON.stringify(offer)), offers.map((offer) => offer.expiresAt)],
  );
}

export async function findOffer(db: Db, offerId: string): Promise<IssuedOffer | null> {
  const row = await db.one<{ payload: string }>("select payload from booking.supplier_offers where offer_id = $1", [offerId]);
  return row ? (JSON.parse(row.payload) as IssuedOffer) : null;
}

export const replaceOffer = (db: Db, offer: IssuedOffer): Promise<number> =>
  db.run("update booking.supplier_offers set payload = $2, expires_at = greatest(expires_at, $3) where offer_id = $1", [offer.offerId, JSON.stringify(offer), offer.expiresAt]);
/** Gives the offer another breakdown of the same price. Nothing changes if another checkout has given it a new price meanwhile. */
export const replaceBreakdown = (db: Db, { offerId, total, currency }: IssuedOffer, breakdown: Breakdown | null): Promise<number> =>
  db.run(
    `update booking.supplier_offers set payload = jsonb_set(payload::jsonb, '{breakdown}', $4::text::jsonb)::text
      where offer_id = $1 and (payload::jsonb ->> 'total')::numeric = $2 and payload::jsonb ->> 'currency' = $3`, [offerId, total, currency, JSON.stringify(breakdown)]);

/** Gives a stay what the hotel says at the final price check. Nothing changes if another checkout has given the offer a new price meanwhile. */
export const replaceStay = (db: Db, { offerId, total, currency }: IssuedOffer, stay: StayDetails): Promise<number> =>
  db.run(
    `update booking.supplier_offers set payload = jsonb_set(payload::jsonb, '{facts,stay}', $4::text::jsonb)::text
      where offer_id = $1 and (payload::jsonb ->> 'total')::numeric = $2 and payload::jsonb ->> 'currency' = $3`, [offerId, total, currency, JSON.stringify(stay)]);
/** Says anew who may see the same price. Nothing changes if another checkout has given the offer a new price meanwhile. */
export const replacePrivacy = (db: Db, { offerId, total, currency }: IssuedOffer, isPrivate: boolean): Promise<number> =>
  db.run(
    `update booking.supplier_offers set payload = jsonb_set(payload::jsonb, '{isPrivate}', to_jsonb($4::boolean))::text
      where offer_id = $1 and (payload::jsonb ->> 'total')::numeric = $2 and payload::jsonb ->> 'currency' = $3`, [offerId, total, currency, isPrivate]);

/** Whether we would sell this offer now, however long it still stands. */
export const isOnSale = (selling: Selling, offer: IssuedOffer): boolean =>
  canBook(selling.capabilities, offer.provider, offer.environment, offer.pointOfSale, capabilityOf[offer.product], offer.carrierCode) && !isBlocked(selling, offer)
  && (!offer.isPrivate || hasFeature(selling, "PrivateRates", offer.provider, offer.pointOfSale));

export type OfferFailure = "checkout_offer_not_found" | "booking_capability_unavailable" | "checkout_offer_expired";

/**
 * Finds an offer that can still be bought. Its price is the last one the supplier confirmed; the
 * supplier is asked again just before payment.
 */
export async function resolveOffer(
  db: Db, selling: Selling, now: Date, offerId: string,
): Promise<{ ok: true; offer: IssuedOffer } | { ok: false; code: OfferFailure }> {
  const offer = await findOffer(db, offerId);
  if (!offer || offer.environment !== selling.environment) return { ok: false, code: "checkout_offer_not_found" };
  if (!isOnSale(selling, offer)) return { ok: false, code: "booking_capability_unavailable" };
  return new Date(offer.expiresAt) <= now ? { ok: false, code: "checkout_offer_expired" } : { ok: true, offer };
}
