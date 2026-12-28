import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, limited } from "../lib/api.ts";
import { Problem } from "../lib/problem.ts";
import { findOffer } from "../search/offers.ts";
import { type Checkout, lastPayment } from "./checkout.ts";
import { paymentFormEnvironment } from "./payment.ts";
import { findPrebookByToken, type Prebook, readDetails } from "./prebooks.ts";
import { completePayment } from "./service.ts";
import { loadCheckout } from "./store.ts";

// The hosted payment page from ADR-0012. The unguessable link is the customer's only credential,
// so these pages never show names, contact details or booking references.

type Html = ReturnType<typeof html>;
type Outcome = "confirmed" | "pending" | "unpaid" | "failed" | "cancelled" | "support";

const outcomeOf = (checkout: Checkout | null | undefined): Outcome => {
  switch (checkout?.status) {
    case "Completed": return "confirmed";
    case "BookingPending": return "pending";
    case "PaymentPending": return lastPayment(checkout)?.status === "ActionRequired" ? "unpaid" : "pending";
    case "Failed": return "failed";
    case "Cancelled": return "cancelled";
    default: return "support";
  }
};

const outcomes: Record<Exclude<Outcome, "unpaid">, [title: string, body: string]> = {
  confirmed: ["Your trip is booked", "There is nothing more to pay. You can close this page."],
  pending: ["Your booking is being confirmed", "This can take a few minutes. There is nothing more to pay."],
  failed: ["This payment was not completed", "You have not been booked. Search again to get a new price."],
  cancelled: ["This booking is cancelled", "There is nothing more to pay."],
  support: ["We are checking your booking", "It needs a closer look before we can confirm it. Please do not pay again."],
};

const contentSecurityPolicy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "img-src 'self' data: https://*.stripe.com",
  // The payment form styles itself inline; scripts are limited to ours, the form and its processor.
  "font-src 'self'", "style-src 'self' 'unsafe-inline'",
  "script-src 'self' https://payment-wrapper.liteapi.travel https://js.stripe.com https://*.js.stripe.com",
  "connect-src 'self' https://payment-wrapper.liteapi.travel https://api.stripe.com",
  "frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com",
].join("; ");

const page = (c: Ctx, title: string, main: Html, status: 200 | 404 | 410 = 200) => c.html(html`<!DOCTYPE html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Ready To Go Travel</title>
<link rel="icon" href="/pay/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/pay/assets/tokens.css">
<link rel="stylesheet" href="/pay/assets/pay.css">
</head>
<body>
<header><img src="/pay/assets/brand-mark.svg" alt="">Ready To Go Travel</header>
${main}
<script src="/pay/assets/pay.js"></script>
</body>
</html>`, status, {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex",
  "permissions-policy": 'payment=(self "https://js.stripe.com"), camera=(), microphone=(), geolocation=()',
  "content-security-policy": contentSecurityPolicy,
});

const message = (c: Ctx, title: string, body: string, status: 200 | 404 | 410 = 200) =>
  page(c, title, html`<main class="single"><section><h1>${title}</h1><p>${body}</p></section></main>`, status);
const unknownPayment = (c: Ctx) =>
  message(c, "We can't find this payment", "Check the link, or go back to the app and start again.", 404);

const amounts = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function show(c: Ctx) {
  const { db, now, payments, suppliers } = c.get("services");
  const prebook = await findPrebookByToken(db, c.req.param("token")!);
  if (!prebook) return unknownPayment(c);
  const checkout = await loadCheckout(db, prebook.checkoutId);
  const outcome = outcomeOf(checkout);
  const isCurrent = checkout && lastPayment(checkout)?.providerPaymentReference === prebook.paymentReference;
  if (isCurrent && outcome !== "unpaid") return message(c, ...outcomes[outcome]);

  const details = readDetails(payments.detailsKey, prebook);
  if (!isCurrent || !details || prebook.expiresAt <= now()) {
    return message(c, "This payment has expired",
      "The price was only held for a short time. If you have already paid, your booking will still be confirmed. Otherwise, search again to get a new price.",
      410);
  }
  const offer = await findOffer(db, prebook.offerId);
  const total = `${prebook.currency} ${amounts.format(prebook.amount)}`;
  const secret = details.paymentSecret;
  const summary = html`<section aria-labelledby="summary">
  <h1 id="summary">${prebook.product === "Hotel" ? "Your stay" : "Your flight"}</h1>
  <p class="detail">${offer?.productDetail ?? "Your selected trip"}</p>
  <div class="total"><span>${secret === null ? "Total" : "Total to pay now"}</span><strong>${total}</strong></div>
</section>`;
  const unpaid = c.req.query("unpaid") === undefined ? ""
    : html`<p class="error" role="alert">That payment was not completed, so you have not been booked. Try again below.</p>`;
  if (secret === null) {
    return page(c, "Confirm your booking", html`<main data-mode="confirm">
${summary}
<section aria-labelledby="pay">
  <h2 id="pay">Confirm your booking</h2>
  ${unpaid}
  <button class="button" id="confirm" type="button">Confirm and book</button>
  <p id="message" role="status" hidden></p>
</section>
</main>`);
  }
  return page(c, "Pay for your trip", html`<main data-mode="form" data-form-environment="${paymentFormEnvironment(suppliers)}" data-secret="${secret}" data-amount="${prebook.amount}" data-currency="${prebook.currency}" data-total="${total}">
${summary}
<section aria-labelledby="pay">
  <h2 id="pay">Payment details</h2>
  ${unpaid}
  <div id="payment-form"></div>
  <p id="message" class="error" role="alert" hidden></p>
</section>
</main>
<script src="https://payment-wrapper.liteapi.travel/dist/liteAPIPayment.js?v=a1"></script>`);
}

async function confirming(c: Ctx) {
  const prebook = await findPrebookByToken(c.get("services").db, c.req.param("token")!);
  if (!prebook) return unknownPayment(c);
  return page(c, "Confirming your booking", html`<main class="single" data-mode="return">
<section>
  <img class="scene" src="/pay/assets/${prebook.product === "Hotel" ? "hotel" : "flight"}.svg" alt="">
  <h1>Confirming your booking</h1>
  <p>Keep this page open. This usually takes less than a minute.</p>
  <div class="progress" role="progressbar" aria-label="Confirming your booking"></div>
  <p id="message" role="status" hidden></p>
</section>
</main>`);
}

async function complete(c: Ctx) {
  const services = c.get("services");
  const token = c.req.param("token")!;
  const prebook = await findPrebookByToken(services.db, token);
  if (!prebook) throw new Problem(404, "payment_not_found", "Payment not found");
  const checkout = await completePayment(
    services, prebook.checkoutId, prebook.paymentReference, c.req.query("confirmed") === "true" ? token : "hosted-page");
  const status = outcomeOf(checkout);
  return c.json({ status, location: returnAddress(services.payments.returnTargets, prebook, token, status) });
}

function returnAddress(targets: Record<string, string>, prebook: Prebook, token: string, status: Outcome): string {
  if (status === "unpaid") return `/pay/${token}?unpaid=1`;
  const target = targets[prebook.returnTo] ?? targets["default"];
  if (!target) return `/pay/${token}`;
  const withQuery = (address: string, query: string) => `${address}${address.includes("?") ? "&" : "?"}${query}`;
  return withQuery(target.includes("{checkoutId}")
    ? target.replace("{checkoutId}", prebook.checkoutId) : withQuery(target, `checkoutId=${prebook.checkoutId}`), `status=${status}`);
}

export const payPages = new Hono<AppEnv>()
  .use(limited("PUBLIC_API"))
  .use(async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "no-store");
  })
  .get("/:token", show)
  .get("/:token/return", confirming)
  .post("/:token/complete", complete);
