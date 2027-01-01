import { z } from "zod";
import type { Db } from "../lib/db.ts";
import { fingerprint, once } from "../lib/idempotency.ts";
import type { DataKeys } from "../lib/api.ts";
import { seal, unseal } from "../lib/protect.ts";
import { addOnsOf, type HotelAddOn } from "../search/facts.ts";
import { hotelDetails } from "../search/hotel-library.ts";
import { findOffer, type IssuedOffer } from "../search/offers.ts";
import { type Installation, installationFor } from "../esim/claims.ts";
import { SupplierError } from "../suppliers/http.ts";
import { text } from "../suppliers/json.ts";
import { type Checkout, type Component, currentRevision, isOpenToChange, repriceCheckout, withAddOns } from "./checkout.ts";
import type { CheckoutResult } from "./contracts.ts";
import { type AddOnCode, type AddOnKind, type BookedAddOn, type EsimPackage, rideValues } from "./liteapi-addons.ts";
import { type BookingServices, holdAsOffered, soldWithStay } from "./payment.ts";
import { completed, type Reply, released, resultOf, type Stored, waitingValue } from "./replies.ts";
import { StaleCheckout } from "./stale.ts";
import { loadCheckout, saveCheckout } from "./store.ts";
import { type AddOnShop, logSupplierFailure, supplierCheckout } from "./suppliers.ts";

// An eSIM and a voucher for rides, which Nuitée sells with a stay and delivers with its booking. They are its own, and nothing else is ever sold in their place.
// They are part of the one payment that the customer makes, so they are chosen before it opens.

export const addOnsBody = z.strictObject({
  revisionNumber: z.int(), esimPackageId: z.int().nullable(), rideValue: z.number().nullable(),
});
export type AddOnChoice = Omit<z.infer<typeof addOnsBody>, "revisionNumber">;

const dayMs = 24 * 60 * 60_000;
const shifted = (date: string, days: number): string => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);

interface Shelf { esims: EsimPackage[]; country: string | null; startsOn: string; endsOn: string; rides: readonly number[] }
/** What can be had for this stay. An eSIM can be activated from the day before it to the day after, and never in the past. */
async function shelfFor(services: BookingServices, offer: IssuedOffer, stay: { checkIn: string; checkOut: string }, shop: AddOnShop): Promise<Shelf> {
  const { db, suppliers, now } = services;
  const sold = await soldWithStay(services, offer);
  const [today, before] = [now().toISOString().slice(0, 10), shifted(stay.checkIn, -1)];
  const shelf: Shelf = { esims: [], country: null, startsOn: before < today ? today : before, endsOn: shifted(stay.checkOut, 1), rides: sold.has("ride") ? rideValues : [] };
  if (!sold.has("esim") || !offer.hotelId || !suppliers.liteApi) return shelf;
  const hotel = await hotelDetails({ db, client: suppliers.liteApi, environment: suppliers.environment, now: now(), onFailure: logSupplierFailure }, offer.hotelId, "en");
  const country = /^[A-Z]{2}$/.exec(text(hotel, "country")?.toUpperCase() ?? "")?.[0] ?? null;
  return country ? { ...shelf, country, esims: await shop.packages(country) } : shelf;
}

const stayIn = (checkout: Checkout) => {
  const component = currentRevision(checkout).components.find(({ facts }) => facts?.product === "Hotel");
  return component?.facts?.product === "Hotel" ? { component, facts: component.facts } : null;
};

/** What the customer can add to the stay before they pay, and what they chose. */
export async function offeredAddOns(services: BookingServices, checkout: Checkout) {
  const revision = currentRevision(checkout);
  const stay = stayIn(checkout);
  const addOns = addOnsOf(stay?.facts);
  const chosen = { esimPackageId: addOns.find(({ kind }) => kind === "esim")?.esim?.packageId ?? null, rideValue: addOns.find(({ kind }) => kind === "ride")?.value ?? null };
  const closed = { revisionNumber: revision.number, currency: "USD", country: null as string | null, activateFrom: null as string | null, activateUntil: null as string | null, esims: [] as EsimPackage[], rides: [] as readonly number[], chosen };
  const offer = stay && isOpenToChange(checkout) && revision.discount === 0 ? await findOffer(services.db, stay.component.offerId) : undefined;
  const shop = offer && supplierCheckout(services.suppliers, offer.provider).addOns;
  if (!stay || !offer || !shop) return closed;
  const { esims, country, startsOn, endsOn, rides } = await shelfFor(services, offer, stay.facts, shop);
  return { ...closed, rides, ...(esims.length > 0 ? { country, esims, activateFrom: startsOn, activateUntil: endsOn } : {}) };
}

type Resolve = (services: BookingServices, offerId: string) => Promise<{ ok: true; offer: Parameters<typeof withAddOns>[0] } | { ok: false; status: number; code: string }>;

/**
 * Replaces everything that is sold with a stay. Nothing chosen takes all of it off. The revision is the one that the customer was looking at, so that two
 * windows cannot overwrite each other. The supplier says what it costs in the currency of the booking, and the customer accepts that total.
 */
export async function changeAddOns(services: BookingServices, checkout: Checkout, revisionNumber: number, choice: AddOnChoice, key: string, resolve: Resolve): Promise<CheckoutResult> {
  const { db, now, suppliers } = services;
  return resultOf(await once<Stored>(db, {
    customerId: checkout.customerId, operation: `hotel-add-ons:${checkout.id.replaceAll("-", "")}`, key, now,
    fingerprint: fingerprint({ revisionNumber, ...choice }), pending: { status: 202, value: waitingValue(checkout) }, leaseMs: 0,
  }, async (): Promise<Reply> => {
    const revision = currentRevision(checkout);
    if (revision.number !== revisionNumber) return released(409, checkout, "checkout_revision_changed");
    const stay = stayIn(checkout);
    const isNone = choice.esimPackageId === null && choice.rideValue === null;
    if (!stay || !isOpenToChange(checkout)) return completed(409, checkout, "add_ons_not_possible");
    // The voucher of a coupon or of points was made for the price without these.
    if (!isNone && revision.discount !== 0) return completed(409, checkout, "add_ons_with_discount");
    if (isNone && addOnsOf(stay.facts).length === 0) return completed(200, checkout);
    const { offerId } = stay.component;
    const offer = await findOffer(db, offerId);
    if (!offer) return completed(409, checkout, "checkout_offer_unavailable");
    let addOns: readonly HotelAddOn[] = [];
    if (!isNone) {
      const shop = supplierCheckout(suppliers, offer.provider).addOns;
      if (!shop) return completed(409, checkout, "add_ons_not_possible");
      try {
        const shelf = await shelfFor(services, offer, stay.facts, shop);
        const one = shelf.esims.find(({ id }) => id === choice.esimPackageId);
        if ((choice.esimPackageId !== null && !one) || (choice.rideValue !== null && !shelf.rides.includes(choice.rideValue))) return released(409, checkout, "add_on_unavailable");
        const asked: HotelAddOn[] = [
          ...(one ? [{ kind: "esim" as const, value: one.price, currency: "USD" as const, amount: 0,
            esim: { packageId: one.id, name: one.name, dataMb: one.dataMb, validityDays: one.validityDays, country: shelf.country!, startsOn: shelf.startsOn, endsOn: shelf.endsOn } }] : []),
          ...(choice.rideValue === null ? [] : [{ kind: "ride" as const, value: choice.rideValue, currency: "USD" as const, amount: 0, esim: null }]),
        ];
        // The price of the stay may be another one by now. Then that is what the customer sees next.
        const held = await holdAsOffered(services, offer, () => shop.price(offer, asked, now()));
        if (held === "add_ons_refused") return released(409, checkout, "add_on_unavailable");
        addOns = held.hold.addOns!;
      } catch (error) {
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(error);
        return error.kind === "NotFound" || error.kind === "Conflict" ? released(409, checkout, "checkout_offer_unavailable") : released(502, checkout, "supplier_unavailable");
      }
    }
    const resolved = await resolve(services, offerId);
    if (!resolved.ok) return released(resolved.status === 503 ? 503 : 409, checkout, resolved.status === 503 ? resolved.code : "checkout_offer_unavailable");
    const code = repriceCheckout(checkout, [withAddOns(resolved.offer, addOns)], now());
    if (code) return completed(409, checkout, code);
    try {
      await saveCheckout(db, checkout);
      return completed(200, checkout);
    } catch (error) {
      if (!(error instanceof StaleCheckout)) throw error;
      return released(409, (await loadCheckout(db, checkout.id))!, "checkout_revision_changed");
    }
  }));
}

const purpose = "add-on-code";
const owner = (componentId: string, kind: AddOnKind) => `${componentId}:${kind}`;

/** Keeps what the customer needs to use them. What is the same already is left alone. */
export async function keepAddOnCodes(db: Db, now: Date, keys: DataKeys, component: Component, checkout: Checkout, booked: readonly BookedAddOn[]): Promise<void> {
  const facts = currentRevision(checkout).components.find(({ offerId }) => offerId === component.offerId)?.facts;
  if (facts?.product !== "Hotel") return;
  for (const { service, code, expiresOn } of booked) {
    const sold = addOnsOf(facts).find(({ kind }) => kind === service.category);
    if (!code || !sold) continue;
    const kept = await readCode(db, keys, component.id, code.kind);
    if (kept && codeKey(kept) === codeKey(code)) continue;
    // An eSIM runs for its days from when it is activated, which may be on the last one.
    const endsOn = expiresOn ?? shifted(sold.esim?.endsOn ?? facts.checkOut, sold.esim?.validityDays ?? 365);
    await db.run(
      `insert into booking.add_on_codes (component_booking_id, kind, protected_details, ends_on, created_at, changed_at) values ($1, $2, $3, $4, $5, $5)
       on conflict (component_booking_id, kind) do update set protected_details = excluded.protected_details, ends_on = excluded.ends_on, changed_at = excluded.changed_at`,
      [component.id, code.kind, seal(keys[0], purpose, owner(component.id, code.kind), code), endsOn, now]);
  }
}
const codeKey = (code: AddOnCode): string => (code.kind === "ride" ? code.url : [code.smdpAddress, code.matchingId, code.iccid].join(" "));
/** Null when there is none, or the key that it was sealed with is gone. The next check brings it again. */
async function readCode(db: Db, keys: DataKeys, componentId: string, kind: AddOnKind): Promise<AddOnCode | null> {
  const kept = await db.one<{ details: string }>("select protected_details as details from booking.add_on_codes where component_booking_id = $1 and kind = $2", [componentId, kind]);
  try {
    return kept ? unseal<AddOnCode>(keys, purpose, owner(componentId, kind), kept.details) : null;
  } catch {
    return null;
  }
}

/** What the buyer needs to use what they bought, which stays theirs when the stay is cancelled. What failed is owed back, so its code is not shown. */
export async function shownAddOns({ db, payments }: Pick<BookingServices, "db" | "payments">, checkout: Checkout, component: Component) {
  const shown: { kind: AddOnKind; name: string; status: string; installation: (Omit<Installation, "iccid"> & { iccid: string | null }) | null; url: string | null }[] = [];
  for (const { category, name, status } of checkout.extraSales.filter(({ componentBookingId }) => componentBookingId === component.id)) {
    if (category !== "esim" && category !== "ride") continue;
    const code = status === "Confirmed" ? await readCode(db, payments.dataKeys, component.id, category) : null;
    shown.push({
      kind: category, name, status, url: code?.kind === "ride" ? code.url : null,
      installation: code?.kind === "esim" ? { ...installationFor(code.smdpAddress, code.matchingId), iccid: code.iccid } : null,
    });
  }
  return { addOns: shown.sort((a, b) => a.kind.localeCompare(b.kind)) };
}
