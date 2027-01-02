import { randomBytes } from "node:crypto";
import type { Services } from "../lib/api.ts";
import { uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { mayUseVouchers } from "../search/launch.ts";
import { addOnsKey, type HotelAddOn } from "../search/facts.ts";
import { findOffer, type IssuedOffer, limitDetail, parseBinding, replaceBreakdown, replaceOffer, replacePrivacy, replaceStay } from "../search/offers.ts";
import type { Breakdown } from "../search/price.ts";
import { type Feature, hasFeature, sellingNow } from "../search/selling.ts";
import { callSupplier, SupplierError } from "../suppliers/http.ts";
import type { Suppliers } from "../suppliers/index.ts";
import { type Json, number, text } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import type { BookingReport, Payment, PaymentFate, PaymentReport, RevisionComponent } from "./checkout.ts";
import { type Party, withoutDocuments } from "./party.ts";
import { addPrebook, findPrebookByOperation, findPrebookByPayment, hashToken, isSearchUsed, paymentWindowMs, type Prebook, protect, readDetails } from "./prebooks.ts";
import type { AddOnKind } from "./liteapi-addons.ts";
import { type Hold, logSupplierFailure, supplierCheckout } from "./suppliers.ts";

/** Whoever pays at the last moment still has to be booked before the supplier lets go. */
const bookingMarginMs = 60_000;

/** What booking code needs from outside. */
export type BookingServices = Pick<Services, "db" | "now" | "suppliers" | "payments" | "couponsEnabled" | "rewardsEnabled" | "pointsAtCheckoutEnabled">;

export interface PaymentSession {
  paymentReference: string;
  browserToken: string;
  browserTokenExpiresAt: string;
  paymentUrl: string;
}
/** The breakdown is that of this very hold, and never for the customer. Missing when the hold was made by an earlier attempt. */
export interface PreparedPayment { session: PaymentSession; breakdown?: Breakdown | null }

/** The payment page of what is held, or null once its details are gone. */
export const sessionOf = ({ dataKeys, baseUrl }: BookingServices["payments"], prebook: Prebook): PaymentSession | null => {
  const token = readDetails(dataKeys, prebook)?.browserToken;
  return token ? {
    paymentReference: prebook.paymentReference, browserToken: token, browserTokenExpiresAt: prebook.expiresAt.toISOString(),
    paymentUrl: new URL(`/pay/${token}`, baseUrl).href,
  } : null;
};

const addOnSwitches: Record<AddOnKind, Feature> = { esim: "HotelEsims", ride: "HotelRides" };
/** Which of them may be sold with a stay right now. */
export async function soldWithStay({ db, suppliers }: Pick<BookingServices, "db" | "suppliers">, { provider, pointOfSale }: Pick<IssuedOffer, "provider" | "pointOfSale">): Promise<Set<AddOnKind>> {
  const selling = await sellingNow(db, suppliers);
  return new Set((Object.keys(addOnSwitches) as AddOnKind[]).filter((kind) => hasFeature(selling, addOnSwitches[kind], provider, pointOfSale)));
}

/** Asks the supplier for its final price of an offer, and keeps what is new in it with the offer. It is changed when it is not what the customer saw. */
export async function holdAsOffered<Refused extends string>(
  { db, suppliers }: BookingServices, offer: IssuedOffer, ask: () => Promise<Hold | Refused>,
): Promise<{ hold: Hold; breakdown: Breakdown | null; isChanged: boolean } | Refused> {
  const hold = await ask().catch((error: unknown) => {
    if (error instanceof SupplierError) logSupplierFailure(error);
    throw error;
  });
  if (typeof hold === "string") return hold;
  // It may have been for everyone when the customer found it.
  const isPrivate = hold.isPrivate ?? offer.isPrivate ?? false;
  if (isPrivate && !hasFeature(await sellingNow(db, suppliers), "PrivateRates", offer.provider, offer.pointOfSale)) throw new SupplierError(offer.provider, "hotel prebook", "Conflict", null, "private_rate");
  const total = fromCents(toCents(hold.total));
  const isSamePrice = total === offer.total && hold.currency === offer.currency;
  const breakdown = hold.breakdown ?? (isSamePrice ? offer.breakdown ?? null : null);
  if (!isSamePrice || hold.terms !== offer.terms) {
    await replaceOffer(db, {
      ...offer, total, currency: hold.currency, breakdown, terms: hold.terms, ...(hold.isPrivate === undefined ? {} : { isPrivate }),
      productDetail: limitDetail(offer.productDetail.replace(offer.terms, () => hold.terms)),
      ...(offer.facts ? { facts: { ...offer.facts, terms: hold.terms, ...(offer.facts.product === "Hotel" && hold.stay ? { stay: hold.stay } : {}) } } : {}),
    });
    return { hold, breakdown, isChanged: true };
  }
  // So that its payment page closes too when private prices are switched off.
  if (isPrivate !== (offer.isPrivate ?? false)) await replacePrivacy(db, offer, isPrivate);
  // House rules come only now. The payment page shows them, and the booking keeps them.
  const stay = offer.facts?.product === "Hotel" ? hold.stay : undefined;
  if (stay && offer.facts?.product === "Hotel" && JSON.stringify(stay) !== JSON.stringify(offer.facts.stay)) await replaceStay(db, offer, stay);
  // The customer never saw it, so a new one is not another price to accept.
  if (JSON.stringify(breakdown) !== JSON.stringify(offer.breakdown ?? null)) await replaceBreakdown(db, offer, breakdown);
  return { hold, breakdown, isChanged: false };
}

/**
 * Holds the offer with its supplier and opens our payment page for it. Returns "offer_changed",
 * after saving the supplier's new price, when that is not what the customer accepted,
 * "search_used" when the supplier would refuse the order because another was made from the same search, and
 * "voucher_refused" when the voucher would not bring the charge down to exactly what the customer accepted, and "add_ons_refused" when
 * the supplier would not sell what was chosen with a stay. Add-ons that cost something else by now are returned with their new price.
 */
export async function preparePayment(
  services: BookingServices, checkoutId: string, component: RevisionComponent, party: Party, returnTo: string, operationKey: string,
  { voucherCode, total: accepted, addOns }: { voucherCode: string | null; total: number; addOns: readonly HotelAddOn[] },
): Promise<PreparedPayment | { addOns: HotelAddOn[] } | "offer_changed" | "search_used" | "voucher_refused" | "add_ons_refused"> {
  const { db, suppliers, payments } = services;
  const sessionFor = (prebook: Prebook) => sessionOf(payments, prebook);
  const existing = await findPrebookByOperation(db, operationKey);
  const waiting = existing && sessionFor(existing);
  if (waiting) return { session: waiting };

  const { provider, offerId } = parseBinding(component.providerBinding)!;
  const offer = await findOffer(db, offerId);
  if (!offer) throw new SupplierError(provider, "offer lookup", "NotFound", null);
  const supplierSearchId = offer.supplierSearchId ?? null;
  if (supplierSearchId && await isSearchUsed(db, provider, supplierSearchId)) return "search_used";
  if (voucherCode !== null && !(await mayUseVouchers(db, suppliers))) return "voucher_refused";
  const isSold = addOns.length === 0 || await soldWithStay(services, offer).then((sold) => addOns.every(({ kind }) => sold.has(kind)));
  if (!isSold) return "add_ons_refused";
  const held = await holdAsOffered(services, offer, () => supplierCheckout(suppliers, provider).hold(offer, party, voucherCode, services.now(), addOns));
  if (typeof held === "string") return held;
  const { hold, breakdown, isChanged } = held;
  // Dollars may be worth something else by now, or an eSIM may cost more.
  if (hold.addOns && (isChanged || addOnsKey(hold.addOns) !== addOnsKey(addOns))) return { addOns: hold.addOns };
  if (isChanged) return "offer_changed";
  if (toCents(hold.charged) !== toCents(accepted)) {
    console.error(JSON.stringify({ message: "supplier would charge another total", checkoutId, accepted, charged: hold.charged }));
    // Without a voucher, another checkout has just been given a new price for this offer.
    return voucherCode === null ? "offer_changed" : "voucher_refused";
  }
  const canCheck = hold.paymentSecret === null ? suppliers.environment !== "Production" : paymentIntentId(hold.paymentSecret) !== null;
  if (!canCheck) {
    // Without a payment we can check, booking would spend our money or take the customer's unsafely.
    throw new SupplierError(provider, "payment preparation", "Unavailable", null, "unsupported_payment_form");
  }

  const now = services.now();
  const expiresAt = new Date(Math.min(now.getTime() + paymentWindowMs, (hold.expiresAt?.getTime() ?? Infinity) - bookingMarginMs));
  if (expiresAt <= now) throw new SupplierError(provider, "payment preparation", "Unavailable", null, "hold_too_short");
  const browserToken = randomBytes(32).toString("hex");
  const paymentReference = `rtgtpay_${uuidv7(now).replaceAll("-", "")}`;
  const prebook: Prebook = {
    id: uuidv7(now), operationKey, paymentReference, checkoutId, offerId, supplierSearchId, provider, product: component.product,
    supplierPrebookId: hold.prebookId, supplierTransactionId: hold.transactionId,
    protectedDetails: protect(payments.dataKeys[0], paymentReference, { browserToken, paymentSecret: hold.paymentSecret, party: withoutDocuments(party) }),
    browserTokenHash: hashToken(browserToken), returnTo, amount: fromCents(toCents(hold.charged)), currency: hold.currency, status: "AwaitingPayment",
    bookingReference: null, createdAt: now, orderedAt: null, expiresAt,
    services: [], askedServices: null, askedAt: null, replacedAt: null, paidLateAt: null,
  };
  // If another request got there first, both customers' tabs must show its page.
  const isAdded = await addPrebook(db, prebook);
  const kept = isAdded ? prebook : await findPrebookByOperation(db, operationKey);
  const session = kept && sessionFor(kept);
  if (!session) throw new SupplierError(provider, "payment preparation", "Unavailable", null, "payment_details_erased");
  return isAdded ? { session, breakdown } : { session };
}

/**
 * Asks the supplier what happened to a payment. What the browser says is never trusted, except for
 * suppliers without a payment form, where sending back the page's own token confirms the booking.
 */
export async function checkPayment(services: BookingServices, paymentReference: string, completionReference: string | null): Promise<PaymentReport> {
  const prebook = await findPrebookByPayment(services.db, paymentReference);
  const details = prebook && readDetails(services.payments.dataKeys, prebook);
  if (!prebook || !details) return { status: "OutcomeUnknown", returnReference: null, errorCode: null };
  const status = details.paymentSecret !== null
    ? await verifyPayment(services.suppliers, details.paymentSecret, prebook.amount, prebook.currency)
    : completionReference === details.browserToken ? "Captured" : "ActionRequired";
  return status === "Failed"
    ? { status, returnReference: null, errorCode: "payment_cancelled" }
    : { status, returnReference: prebook.supplierTransactionId ?? paymentReference, errorCode: null };
}

/** Finds out what became of the payment of a booking that was not made. */
export async function fateOf(services: BookingServices, payment: Payment, { isPaymentCancelled }: Pick<BookingReport, "isPaymentCancelled"> = {}): Promise<PaymentFate> {
  if (!payment.isCollected) return "NotTaken";
  if (isPaymentCancelled && payment.status === "Authorised") return "NotTaken";
  const prebook = await findPrebookByPayment(services.db, payment.providerPaymentReference);
  // Without a payment form, the customer has already confirmed with this token.
  const token = prebook && readDetails(services.payments.dataKeys, prebook)?.browserToken;
  const status = await checkPayment(services, payment.providerPaymentReference, token ?? null).then((report) => report.status, (error: unknown) => {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return "OutcomeUnknown" as const;
  });
  if (status === "Failed" || status === "ActionRequired") return "NotTaken";
  // Money once taken stays taken until it is refunded.
  return status === "Captured" || payment.status === "Captured" ? "Taken" : "Unknown";
}

const zeroDecimalCurrencies = new Set(
  ["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const statuses: Record<string, PaymentReport["status"]> = {
  succeeded: "Captured", requires_capture: "Authorised", processing: "Processing", canceled: "Failed",
  requires_payment_method: "ActionRequired", requires_confirmation: "ActionRequired", requires_action: "ActionRequired",
};
export const paymentIntentId = (secret: string): string | null => /^(pi_[A-Za-z0-9_]+?)_secret_[A-Za-z0-9_]*$/.exec(secret)?.[1] ?? null;

/** What was taken may be less than what was authorised. Null when it is not stated. */
interface ReadPayment { status: PaymentReport["status"]; received: number | null }
/**
 * Reads the real state of a supplier-hosted payment before anything is booked, using the same
 * publishable key and secret as the payment form. The supplier's own check is not relied on: its
 * sandbox accepted a flight booking whose payment was never completed.
 */
export async function readPayment(suppliers: Suppliers, secret: string, amount: number, currency: string): Promise<ReadPayment> {
  const read = (method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown): Promise<Json> =>
    callSupplier(suppliers.fetcher, {
      provider: LITEAPI, operation: "payment check", method, url, headers, body, timeoutMs: 20_000,
      explain: () => ({ kind: "Unavailable", code: null, description: null }),
    });
  const id = paymentIntentId(secret);
  const config = await read("POST", "https://payment-wrapper.liteapi.travel/config", {}, { publicKey: paymentFormEnvironment(suppliers) });
  const publicKey = text(config, "publicKey");
  if (!id || text(config, "provider", "origin") !== "stripe" || !publicKey) {
    throw new SupplierError(LITEAPI, "payment check", "Unavailable", null, "unsupported_payment_form");
  }
  const intent = await read("GET", `https://api.stripe.com/v1/payment_intents/${id}?client_secret=${encodeURIComponent(secret)}`,
    { authorization: `Bearer ${publicKey}` });
  const status = statuses[text(intent, "status") ?? ""] ?? "OutcomeUnknown";
  const expected = zeroDecimalCurrencies.has(currency) ? amount : toCents(amount);
  const matches = text(intent, "currency")?.toUpperCase() === currency && number(intent, "amount") === expected;
  const received = number(intent, "amount_received");
  return {
    status: (status === "Captured" || status === "Authorised") && !matches ? "OutcomeUnknown" : status,
    received: received === null ? null : zeroDecimalCurrencies.has(currency) ? received : received / 100,
  };
}
export const verifyPayment = async (suppliers: Suppliers, secret: string, amount: number, currency: string): Promise<PaymentReport["status"]> =>
  (await readPayment(suppliers, secret, amount, currency)).status;

/** The supplier payment form's own name for where it takes payments. */
export const paymentFormEnvironment = (suppliers: Suppliers): "sandbox" | "live" =>
  suppliers.environment === "Production" ? "live" : "sandbox";
