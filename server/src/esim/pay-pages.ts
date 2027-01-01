import { Hono } from "hono";
import { html } from "hono/html";
import { ownForm, page } from "../booking/pay-pages.ts";
import { type AppEnv, type Ctx, limited } from "../lib/api.ts";
import { Problem } from "../lib/problem.ts";
import { type Words, wordsFor, wordsIn } from "../lib/words.ts";
import { findOrders } from "./orders.ts";
import { type EsimPayment, findPaymentByToken, settlePayment } from "./payments.ts";
import { stripeScript } from "./stripe.ts";

// Where customers pay for eSIMs, in our own Stripe account. As on the other payment page, the unguessable link is all it takes to open it, so it never shows who ordered.

type Outcome = "paid" | "processing" | "ended" | "open";
const outcomeOf = ({ orderStatus, status, payUntil }: EsimPayment, now: Date): Outcome =>
  orderStatus === "Paid" ? "paid" : status === "Processing" ? "processing" : orderStatus !== "AwaitingPayment" || status === "Cancelled" || now >= payUntil ? "ended" : "open";

/** Names of Stripe's own translations. */
const stripeLocale = (locale: string) => (locale === "pt-BR" ? locale : locale.split("-")[0]!);
const backTo = (c: Ctx, { returnTo, orderId }: EsimPayment) => c.get("services").esimPayments.returnTargets[returnTo]?.replace("{orderId}", orderId);

const message = (c: Ctx, words: Words, title: string, body: string, status: 200 | 404 | 410 | 503 = 200, back?: string) => page(c, words, title, html`<main class="single"><section><h1>${title}</h1><p>${body}</p>
${back ? html`<a class="button" href="${back}">${words.t`Go back to your order`}</a>` : ""}</section></main>`, status, ownForm);
const unknownPayment = (c: Ctx) => {
  const words = wordsFor(c.req.raw.headers);
  const { t } = words;
  return message(c, words, t`We can't find this payment`, t`Check the link, or go back to the app and start again.`, 404);
};

/** What the page's script says when something changes. */
const spoken = ({ t }: Words) => JSON.stringify({
  retrying: t`We could not check your payment just now. Trying again in a moment.`, notLoaded: t`The payment form did not load. Check your connection or ad blocker, then reload this page.`,
});

async function show(c: Ctx) {
  const services = c.get("services");
  const found = await findPaymentByToken(services.db, c.req.param("token")!);
  if (!found) return unknownPayment(c);
  const words = wordsIn(found.locale);
  const { t } = words;
  // It may have been paid in another tab.
  const isOver = found.orderStatus !== "AwaitingPayment" || found.status === "Cancelled";
  const { payment, intent } = isOver ? { payment: found, intent: null } : await settlePayment(services, found);
  const { stripe } = services.esimPayments;
  const back = backTo(c, payment);
  // Without an answer nobody knows whether money was taken.
  if (!isOver && (!intent || !stripe)) return message(c, words, t`We could not check your payment just now`, t`Reload this page in a moment.`, 503, back);
  switch (outcomeOf(payment, services.now())) {
    case "paid": return message(c, words, t`Your order is paid`, t`There is nothing more to pay. You can close this page.`, 200, back);
    case "processing": return message(c, words, t`Your payment is being processed`, t`Your bank has not confirmed it yet. Please do not pay again.`, 200, back);
    case "ended": return message(c, words, t`This payment has expired`, t`Nothing was charged. Go back to the app to order again.`, 410, back);
    case "open":
  }
  const [order] = await findOrders(services.db, payment.customerId, payment.locale, { id: payment.orderId });
  const { currency, total, toPay, units, cruise } = order!;
  const amount = words.money(currency, toPay);
  const part = (label: string, value: string) => html`<div class="part"><span>${label}</span><bdi>${value}</bdi></div>`;
  const plans = [...Map.groupBy(units, ({ planId, amount: price }) => `${planId} ${price}`).values()];
  return page(c, words, t`Pay for your eSIMs`, html`<main data-mode="form" data-key="${stripe!.publishableKey}" data-secret="${intent!.clientSecret}" data-locale="${stripeLocale(words.locale)}" data-words="${spoken(words)}">
<section aria-labelledby="summary">
  <h1 id="summary">${t`Your eSIMs`}</h1>
  ${plans.map((same) => part(`${same.length === 1 ? "" : `${same.length} × `}${same[0]!.name}`, words.money(currency, same.reduce((sum, { money, pointsValue }) => sum + money + pointsValue, 0))))}
  ${cruise?.isInPortOnly ? html`<p>${t`In port only — no service at sea`}</p>` : ""}
  ${toPay === total ? "" : part(t`Points used`, `−${words.money(currency, total - toPay)}`)}
  ${part(t`Sold by`, "Ready To Go Travel")}
  <div class="total"><span>${t`Total to pay now`}</span><strong>${amount}</strong></div>
</section>
<section aria-labelledby="pay">
  <h2 id="pay">${t`Payment details`}</h2>
  ${c.req.query("unpaid") === undefined ? "" : html`<p class="error" role="alert">${t`That payment was not completed. Try again below.`}</p>`}
  <form id="payment-form"><div id="payment-element"></div>
  <p id="message" class="error" role="alert" hidden></p>
  <button class="button" id="submit" type="submit" disabled>${t`Pay ${amount}`}</button></form>
  ${back ? html`<a class="button quiet" href="${back}">${t`Go back to your order`}</a>` : ""}
</section>
</main>
<script src="${stripeScript}"></script>`, 200, ownForm);
}

async function returning(c: Ctx) {
  const payment = await findPaymentByToken(c.get("services").db, c.req.param("token")!);
  if (!payment) return unknownPayment(c);
  const words = wordsIn(payment.locale);
  const title = words.t`Checking your payment`;
  return page(c, words, title, html`<main class="single" data-mode="return" data-words="${spoken(words)}">
<section><h1>${title}</h1>
  <div class="progress" role="progressbar" aria-label="${title}"></div>
  <p id="message" role="status" hidden></p>
</section>
</main>`, 200, ownForm);
}

/** Looks at Stripe and says where to go next. It takes the payment into account and delivers nothing. */
async function complete(c: Ctx) {
  const services = c.get("services");
  const token = c.req.param("token")!;
  const found = await findPaymentByToken(services.db, token);
  if (!found) throw new Problem(404, "payment_not_found", "Payment not found");
  const isOver = found.orderStatus !== "AwaitingPayment" || found.status === "Cancelled";
  const { payment, intent } = isOver ? { payment: found, intent: null } : await settlePayment(services, found);
  if (!isOver && !intent) throw new Problem(503, "payment_unavailable", "Service Unavailable");
  const status = outcomeOf(payment, services.now());
  const page = `/pay/esims/${token}`;
  return c.json({ status, location: status === "open" ? `${page}?unpaid=1` : status === "ended" ? page : backTo(c, payment) ?? page });
}

export const esimPayPages = new Hono<AppEnv>()
  .use(limited("PUBLIC_API"))
  .use(async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "no-store");
  })
  .get("/:token", show)
  .get("/:token/return", returning)
  .post("/:token/complete", complete);
