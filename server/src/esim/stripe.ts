import { callSupplier, type Fetcher } from "../suppliers/http.ts";
import { flag, type Json, number, text } from "../suppliers/json.ts";

// Our own Stripe account, which only eSIMs use. Hotels and flights are paid to the supplier's merchant and never come here.

export const STRIPE = "Stripe" as const;
/** The same release as the script on the payment page. */
const version = "2026-09-30.endive";
export const stripeScript = "https://js.stripe.com/endive/stripe.js";
const waitsMs = 15_000;

export interface Intent { id: string; status: string; isLive: boolean | null; currency: string | null; amount: number | null; received: number | null; paymentId: string | null; clientSecret: string | null }
export interface StripeClient {
  isLive: boolean;
  /** For the browser. It is no secret. */
  publishableKey: string;
  /** The same payment always gives the same intent, unless Stripe failed. */
  create(payment: { id: string; orderId: string; reference: string; currency: string; amount: number }): Promise<Intent>;
  read(id: string): Promise<Intent>;
  /** Refused once it is paid. */
  cancel(id: string): Promise<Intent>;
}

const readIntent = (body: Json): Intent => ({
  id: text(body, "id") ?? "", status: text(body, "status") ?? "", isLive: flag(body, "livemode"), currency: text(body, "currency")?.toUpperCase() ?? null, amount: number(body, "amount"),
  received: number(body, "amount_received"), paymentId: text(body, "metadata", "payment"), clientSecret: text(body, "client_secret"),
});

/** Null when a key is missing or does not belong to this mode. A live key never works where a test one is expected, or the other way round. */
export function createStripe(fetcher: Fetcher, { secretKey, publishableKey, mode }: { secretKey: string | undefined; publishableKey: string | undefined; mode: "test" | "live" }): StripeClient | null {
  if (!secretKey || !publishableKey) return null;
  if (!new RegExp(`^(sk|rk)_${mode}_\\w+$`).test(secretKey) || !new RegExp(`^pk_${mode}_\\w+$`).test(publishableKey)) {
    console.error(JSON.stringify({ message: "Stripe is off: its keys are not for this mode", mode }));
    return null;
  }
  const call = async (operation: string, method: "GET" | "POST", path: string, form: Record<string, string> = {}, key?: string) => readIntent(await callSupplier(fetcher, {
    provider: STRIPE, operation, method, url: `https://api.stripe.com/v1${path}`, timeoutMs: waitsMs,
    headers: { authorization: `Bearer ${secretKey}`, "stripe-version": version, ...(key ? { "idempotency-key": key } : {}) },
    ...(method === "POST" ? { body: new URLSearchParams(form) } : {}),
    explain: (status, body) => ({
      kind: status === 401 || status === 403 ? "Unauthorised" : status === 404 ? "NotFound" : status === 409 ? "Conflict" : status === 429 || status >= 500 ? "Unavailable" : "Rejected",
      code: text(body, "error", "code"), description: text(body, "error", "message"),
    }),
  }));
  return {
    isLive: mode === "live", publishableKey,
    // Which ways to pay are shown is set in Stripe's dashboard.
    create: ({ id, orderId, reference, currency, amount }) => call("payment", "POST", "/payment_intents", {
      amount: String(amount), currency: currency.toLowerCase(), "automatic_payment_methods[enabled]": "true", description: reference, "metadata[payment]": id, "metadata[order]": orderId,
    }, `esim-payment-${id}`),
    read: (id) => call("payment check", "GET", `/payment_intents/${encodeURIComponent(id)}`),
    cancel: (id) => call("payment end", "POST", `/payment_intents/${encodeURIComponent(id)}/cancel`, { cancellation_reason: "abandoned" }),
  };
}
