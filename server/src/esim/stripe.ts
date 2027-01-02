import { callSupplier, type Fetcher, SupplierError } from "../suppliers/http.ts";
import { flag, items, type Json, number, text } from "../suppliers/json.ts";

// Our own Stripe account, which only eSIMs use. Hotels and flights are paid to the supplier's merchant and never come here.

export const STRIPE = "Stripe" as const;
/** The same release as the script on the payment page. */
const version = "2026-09-30.endive";
export const stripeScript = "https://js.stripe.com/endive/stripe.js";
const waitsMs = 15_000;
/** Of a hundred each, and far more than an order ever has. */
const mostPages = 50;

export interface Intent { id: string; status: string; isLive: boolean | null; currency: string | null; amount: number | null; received: number | null; paymentId: string | null; clientSecret: string | null;
  /** Of its last charge, when that was asked for. */
  charge: { refunded: number; isDisputed: boolean } | null;
}
/** Only what we use of it. The rest can hold who paid and how. */
export interface StripeEvent { id: string; type: string; isLive: boolean | null; account: string | null; paymentIntent: string | null }
/** One that we made has our ID in it. */
export interface StripeRefund { id: string; status: string; amount: number | null; currency: string | null; paymentIntent: string | null; refundId: string | null }
export interface StripeDispute { id: string; status: string; amount: number | null; currency: string | null }
export interface StripeClient {
  isLive: boolean;
  /** For the browser. It is no secret. */
  publishableKey: string;
  /** The same payment always gives the same intent, unless Stripe failed. */
  create(payment: { id: string; orderId: string; reference: string; currency: string; amount: number }): Promise<Intent>;
  read(id: string): Promise<Intent>;
  /** Refused once it is paid. */
  cancel(id: string): Promise<Intent>;
  /** The same refund is only made once, for at least a day. Later, look for it first. */
  refund(asked: { id: string; paymentIntent: string; amount: number }): Promise<StripeRefund>;
  readRefund(id: string): Promise<StripeRefund>;
  /** Every refund and dispute of a payment. */
  refundsOf(paymentIntent: string): Promise<StripeRefund[]>;
  disputesOf(paymentIntent: string): Promise<StripeDispute[]>;
  /** The newest first, a hundred at a time. */
  events(asked: { types: readonly string[]; since: Date; until: Date; after: string | undefined }): Promise<{ events: StripeEvent[]; hasMore: boolean }>;
}

const readIntent = (body: Json): Intent => ({
  id: text(body, "id") ?? "", status: text(body, "status") ?? "", isLive: flag(body, "livemode"), currency: text(body, "currency")?.toUpperCase() ?? null, amount: number(body, "amount"),
  received: number(body, "amount_received"), paymentId: text(body, "metadata", "payment"), clientSecret: text(body, "client_secret"),
  charge: number(body, "latest_charge", "amount_refunded") === null ? null : { refunded: number(body, "latest_charge", "amount_refunded")!, isDisputed: flag(body, "latest_charge", "disputed") === true },
});
const currencyOf = (body: Json): string | null => text(body, "currency")?.toUpperCase() ?? null;
const readRefund = (body: Json): StripeRefund => ({
  id: text(body, "id") ?? "", status: text(body, "status") ?? "", amount: number(body, "amount"), currency: currencyOf(body), paymentIntent: text(body, "payment_intent"), refundId: text(body, "metadata", "refund"),
});
/** An event is about a PaymentIntent itself, or about something that names one. */
export const readEvent = (body: Json): StripeEvent => ({
  id: text(body, "id") ?? "", type: text(body, "type") ?? "", isLive: flag(body, "livemode"), account: text(body, "account"),
  paymentIntent: text(body, "data", "object", "object") === "payment_intent" ? text(body, "data", "object", "id") : text(body, "data", "object", "payment_intent"),
});

/** Null when a key is missing or does not belong to this mode. A live key never works where a test one is expected, or the other way round. */
export function createStripe(fetcher: Fetcher, { secretKey, publishableKey, mode }: { secretKey: string | undefined; publishableKey: string | undefined; mode: "test" | "live" }): StripeClient | null {
  if (!secretKey || !publishableKey) return null;
  if (!new RegExp(`^(sk|rk)_${mode}_\\w+$`).test(secretKey) || !new RegExp(`^pk_${mode}_\\w+$`).test(publishableKey)) {
    console.error(JSON.stringify({ message: "Stripe is off: its keys are not for this mode", mode }));
    return null;
  }
  const call = (operation: string, method: "GET" | "POST", path: string, form: Record<string, string> = {}, key?: string) => callSupplier(fetcher, {
    provider: STRIPE, operation, method, url: `https://api.stripe.com/v1${path}`, timeoutMs: waitsMs,
    headers: { authorization: `Bearer ${secretKey}`, "stripe-version": version, ...(key ? { "idempotency-key": key } : {}) },
    ...(method === "POST" ? { body: new URLSearchParams(form) } : {}),
    explain: (status, body) => ({
      kind: status === 401 || status === 403 ? "Unauthorised" : status === 404 ? "NotFound" : status === 409 ? "Conflict" : status === 429 || status >= 500 ? "Unavailable" : "Rejected",
      code: text(body, "error", "code"), description: text(body, "error", "message"),
    }),
  });
  /** All of a payment's refunds or disputes. What is not in it does not exist, so a list that cannot be read to its end is no answer. */
  const listOf = async (name: "refunds" | "disputes", paymentIntent: string): Promise<Json[]> => {
    const all: Json[] = [];
    for (let after: string | null = null, page = 1; page <= mostPages; page++) {
      const body: Json = await call(name, "GET", `/${name}?${new URLSearchParams({ payment_intent: paymentIntent, limit: "100", ...(after ? { starting_after: after } : {}) })}`);
      const found = items(body, "data");
      all.push(...found);
      if (flag(body, "has_more") !== true) return all;
      after = text(found.at(-1), "id");
      if (!after) break;
    }
    throw new SupplierError(STRIPE, name, "Unavailable", null);
  };
  return {
    isLive: mode === "live", publishableKey,
    // Which ways to pay are shown is set in Stripe's dashboard.
    create: ({ id, orderId, reference, currency, amount }) => call("payment", "POST", "/payment_intents", {
      amount: String(amount), currency: currency.toLowerCase(), "automatic_payment_methods[enabled]": "true", description: reference, "metadata[payment]": id, "metadata[order]": orderId,
    }, `esim-payment-${id}`).then(readIntent),
    read: (id) => call("payment check", "GET", `/payment_intents/${encodeURIComponent(id)}?${new URLSearchParams({ "expand[]": "latest_charge" })}`).then(readIntent),
    cancel: (id) => call("payment end", "POST", `/payment_intents/${encodeURIComponent(id)}/cancel`, { cancellation_reason: "abandoned" }).then(readIntent),
    refund: ({ id, paymentIntent, amount }) => call("refund", "POST", "/refunds", { payment_intent: paymentIntent, amount: String(amount), "metadata[refund]": id }, `esim-refund-${id}`).then(readRefund),
    readRefund: (id) => call("refund check", "GET", `/refunds/${encodeURIComponent(id)}`).then(readRefund),
    refundsOf: async (id) => (await listOf("refunds", id)).map(readRefund),
    disputesOf: async (id) => (await listOf("disputes", id)).map((body) => ({ id: text(body, "id") ?? "", status: text(body, "status") ?? "", amount: number(body, "amount"), currency: currencyOf(body) })),
    events: async ({ types, since, until, after }) => {
      const asked = new URLSearchParams({ limit: "100", "created[gte]": String(Math.floor(since.getTime() / 1000)), "created[lte]": String(Math.ceil(until.getTime() / 1000)), ...(after ? { starting_after: after } : {}) });
      for (const type of types) asked.append("types[]", type);
      const body = await call("payment events", "GET", `/events?${asked}`);
      return { events: items(body, "data").map(readEvent), hasMore: flag(body, "has_more") === true };
    },
  };
}
