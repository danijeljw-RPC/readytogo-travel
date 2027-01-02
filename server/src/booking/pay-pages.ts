import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, limited } from "../lib/api.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { Problem } from "../lib/problem.ts";
import { localDetail, type Words, wordsFor, wordsIn } from "../lib/words.ts";
import { describe, extraLines } from "../search/facts.ts";
import type { FlightSegment } from "../search/flights.ts";
import { findOffer, isOnSale } from "../search/offers.ts";
import { sellingNow } from "../search/selling.ts";
import { type Checkout, currentRevision, isDropped, lastPayment, priceOf } from "./checkout.ts";
import { isPaidLate } from "./flight-services.ts";
import { abandonLater, completeLater, findLaterExtras, type LaterExtras, laterDetails } from "./later-extras.ts";
import { paymentFormEnvironment } from "./payment.ts";
import { findPrebookByToken, type Prebook, readDetails } from "./prebooks.ts";
import { abandonPayment, completePayment } from "./service.ts";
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
    case "Expired": return isDropped(checkout) ? "unpaid" : "support";
    case "Failed": return "failed";
    case "Cancelled": return "cancelled";
    default: return "support";
  }
};

const outcomeIn = ({ t }: Words, outcome: Exclude<Outcome, "unpaid">, isCollected: boolean): [title: string, body: string] => {
  switch (outcome) {
    case "confirmed": return [t`Your trip is booked`, t`There is nothing more to pay. You can close this page.`];
    case "pending": return [t`Your booking is being confirmed`, t`This can take a few minutes. There is nothing more to pay.`];
    case "failed": return [isCollected ? t`This payment was not completed` : t`Your booking was not made`, t`You have not been booked. Search again to get a new price.`];
    case "cancelled": return [t`This booking is cancelled`, t`There is nothing more to pay.`];
    case "support": return [t`We are checking your booking`, t`It needs a closer look before we can confirm it. Please do not pay again.`];
  }
};

/** What the page's script says when something changes. */
const spoken = ({ t }: Words, total = "") => JSON.stringify({
  retrying: t`We could not check your booking just now. Your payment is safe. Trying again in a moment.`,
  confirming: t`Confirming your booking`,
  pay: t`Pay ${total}`,
  notLoaded: t`The payment form did not load. Check your connection or ad blocker, then reload this page.`,
});

const policyWith = (scripts: string, connects: string, frames = "") => [
  "default-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", `img-src 'self' data: https://*.stripe.com${frames}`,
  // The payment form styles itself inline; scripts are limited to ours, the form and its processor.
  "font-src 'self'", "style-src 'self' 'unsafe-inline'",
  `script-src 'self'${scripts} https://js.stripe.com https://*.js.stripe.com`,
  `connect-src 'self'${connects} https://api.stripe.com`,
  `frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com${frames}`,
].join("; ");
const supplierForm = { script: "pay.js", policy: policyWith(" https://payment-wrapper.liteapi.travel", " https://payment-wrapper.liteapi.travel") };
/** Our own form, without the supplier's. Link is one of Stripe's ways to pay. */
export const ownForm = { script: "esim-pay.js", policy: policyWith("", " https://*.link.com", " https://*.link.com") };

const brand = html`<img src="/pay/assets/brand-mark.svg" alt="">Ready To Go Travel`;

export const page = (c: Ctx, words: Words, title: string, main: Html, status: 200 | 404 | 410 | 503 = 200, { script, policy } = supplierForm) => {
  const home = c.get("services").payments.homeUrl;
  return c.html(html`<!DOCTYPE html>
<html lang="${words.locale}" dir="${words.direction}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Ready To Go Travel</title>
<link rel="icon" href="/pay/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/pay/assets/tokens.css">
<link rel="stylesheet" href="/pay/assets/pay.css">
</head>
<body>
<header>${home ? html`<a href="${home}">${brand}</a>` : html`<span>${brand}</span>`}</header>
${main}
<script src="/pay/assets/${script}"></script>
</body>
</html>`, status, {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex",
  "permissions-policy": 'payment=(self "https://js.stripe.com"), camera=(), microphone=(), geolocation=()',
  "content-security-policy": policy,
  });
};

const message = (c: Ctx, words: Words, title: string, body: string, status: 200 | 404 | 410 = 200) =>
  page(c, words, title, html`<main class="single"><section><h1>${title}</h1><p>${body}</p></section></main>`, status);
const unknownPayment = (c: Ctx) => {
  const words = wordsFor(c.req.raw.headers);
  const { t } = words;
  return message(c, words, t`We can't find this payment`, t`Check the link, or go back to the app and start again.`, 404);
};

const minutesBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 60_000);

/** Each way by itself: how long it takes, then every flight and the wait between them. */
function flightWays(words: Words, ways: readonly (readonly FlightSegment[])[]) {
  const { t, date } = words;
  const lasting = (minutes: number) => t`${Math.trunc(minutes / 60)}h ${minutes % 60}m`;
  return ways.map((way, index) => {
    let day = way[0]!.departure.slice(0, 10);
    // Says the day again only when it has changed since the line above.
    const stop = (moment: string, code: string, name: string | null | undefined) => {
      const isNewDay = moment.slice(0, 10) !== day;
      day = moment.slice(0, 10);
      return html`<p class="stop"><time datetime="${moment}">${moment.slice(11, 16)}</time><span>${name ? html`<bdi>${name} (${code})</bdi>` : code}${
        isNewDay ? html`<small>${date(moment)}</small>` : ""}</span></p>`;
    };
    const [first, last] = [way[0]!, way.at(-1)!];
    return html`<div class="way">
    <h2>${ways.length !== 2 ? t`Flight` : index === 0 ? t`Outbound flight` : t`Return flight`}</h2>
    <p>${date(first.departure)}<br>${t`Total travel time ${lasting(minutesBetween(first.departure, last.arrival))}`}</p>
    <ol>${way.map((segment, position) => html`${position === 0 ? ""
      : html`<li class="layover">${t`${lasting(minutesBetween(way[position - 1]!.arrival, segment.departure))} layover`}</li>`}
    <li>${stop(segment.departure, segment.origin, segment.originName)}
      <p class="hop"><bdi>${segment.marketingCarrier}${segment.flightNumber}</bdi> · ${lasting(minutesBetween(segment.departure, segment.arrival))}</p>
      ${stop(segment.arrival, segment.destination, segment.destinationName)}</li>`)}</ol>
  </div>`;
  });
}

/** Seats and bags that are bought after ticketing. The flight itself is booked, whatever happens here. */
const laterOutcome = ({ status }: LaterExtras): Outcome => ({ Preparing: "pending", AwaitingPayment: "unpaid", Confirming: "pending", Sold: "confirmed", Failed: "failed", Clearing: "cancelled", Cancelled: "cancelled" } as const)[status];
const laterMessage = ({ t }: Words, status: LaterExtras["status"]): [title: string, body: string] => {
  switch (status) {
    case "Sold": return [t`Your extras are added`, t`There is nothing more to pay. You can close this page.`];
    case "Failed": return [t`The airline could not add your extras`, t`You were not charged for them.`];
    case "Clearing":
    case "Cancelled": return [t`Your seats or bags have changed`, t`Go back to your booking and choose again.`];
    default: return [t`Your extras are being confirmed`, t`This can take a few minutes. There is nothing more to pay.`];
  }
};
async function showLater(c: Ctx, sale: LaterExtras) {
  const { db, now, payments, suppliers } = c.get("services");
  const words = wordsIn((await loadCheckout(db, sale.checkoutId))!.customerLocale);
  const { t } = words;
  const details = laterDetails(payments.dataKeys, sale);
  if (sale.status !== "AwaitingPayment") return message(c, words, ...laterMessage(words, sale.status));
  if (!details || sale.expiresAt <= now()) return message(c, words, t`This payment has expired`, t`Go back to your booking and choose again.`, 410);
  const part = (label: string, amount: string) => html`<div class="part"><span>${label}</span><bdi>${amount}</bdi></div>`;
  const total = words.money(sale.currency, sale.amount);
  return page(c, words, t`Pay for your extras`, html`<main data-mode="form" data-form-environment="${paymentFormEnvironment(suppliers)}" data-secret="${details.paymentSecret}" data-amount="${sale.amount}" data-currency="${sale.currency}" data-words="${spoken(words, total)}">
<section aria-labelledby="summary">
  <h1 id="summary">${t`Your extras`}</h1>
  <dl>${extraLines(words, sale.services).map(({ label, values }) => html`<div><dt>${label}</dt>${values.map((value) => html`<dd><bdi>${value}</bdi></dd>`)}</div>`)}</dl>
  ${sale.fee === 0 ? "" : html`${part(t`Price`, words.money(sale.currency, fromCents(toCents(sale.amount) - toCents(sale.fee))))}${part(t`Fee`, words.money(sale.currency, sale.fee))}`}
  <div class="total"><span>${t`Total to pay now`}</span><strong>${total}</strong></div>
</section>
<section aria-labelledby="pay">
  <h2 id="pay">${t`Payment details`}</h2>
  ${c.req.query("unpaid") === undefined ? "" : html`<p class="error" role="alert">${t`That payment was not completed. Try again below.`}</p>`}
  <div id="payment-form"></div>
  <p id="message" class="error" role="alert" hidden></p>
  <button class="button quiet" id="cancel" type="button">${t`Cancel and go back`}</button>
</section>
</main>
<script src="https://payment-wrapper.liteapi.travel/dist/liteAPIPayment.js?v=a1"></script>`);
}
async function endLater(c: Ctx, sale: LaterExtras, end: typeof completeLater) {
  const services = c.get("services");
  const token = c.req.param("token")!;
  const after = await end(services, sale);
  const isUnpaid = after.status === "AwaitingPayment";
  return c.json({ status: laterOutcome(after), location: isUnpaid ? `/pay/${token}?unpaid=1` : returnAddress(services.payments.returnTargets, sale, token, laterOutcome(after)) });
}

async function show(c: Ctx) {
  const { db, now, payments, suppliers } = c.get("services");
  const prebook = await findPrebookByToken(db, c.req.param("token")!);
  const later = prebook ? undefined : await findLaterExtras(db, c.req.param("token")!);
  if (later) return showLater(c, later);
  if (!prebook) return unknownPayment(c);
  const checkout = await loadCheckout(db, prebook.checkoutId);
  const words = checkout ? wordsIn(checkout.customerLocale) : wordsFor(c.req.raw.headers);
  const { t } = words;
  const outcome = outcomeOf(checkout);
  if (prebook.paidLateAt) return message(c, words, ...outcomeIn(words, "support", true));
  if (prebook.replacedAt || prebook.askedServices) {
    return message(c, words, t`Your seats or bags have changed`, t`Go back to your trip to see the new total and pay.`, 410);
  }
  const isCurrent = checkout && lastPayment(checkout)?.providerPaymentReference === prebook.paymentReference;
  if (isCurrent && outcome !== "unpaid") return message(c, words, ...outcomeIn(words, outcome, lastPayment(checkout)!.isCollected));

  const details = readDetails(payments.dataKeys, prebook);
  const offer = await findOffer(db, prebook.offerId);
  // Staff may have stopped selling it since. Whoever has paid already still gets the booking.
  if (!isCurrent || isDropped(checkout) || !details || prebook.expiresAt <= now() || (offer && !isOnSale(await sellingNow(db, suppliers), offer))) {
    return message(c, words, t`This payment has expired`,
      t`The price was only held for a short time. If you have already paid, your booking will still be confirmed. Otherwise, search again to get a new price.`,
      410);
  }
  const chosen = describe(words, offer?.facts?.product === "Flight" ? { ...offer.facts, services: prebook.services } : offer?.facts);
  const total = words.money(prebook.currency, prebook.amount);
  const secret = details.paymentSecret;
  const revision = currentRevision(checkout);
  const part = (label: string, amount: string) => html`<div class="part"><span>${label}</span><bdi>${amount}</bdi></div>`;
  const parts = revision.discount === 0 ? "" : html`${part(t`Price`, words.money(prebook.currency, priceOf(revision)))}
  ${part(revision.points === null ? t`Discount` : t`Points used`, `−${words.money(prebook.currency, revision.discount)}`)}
  `;
  const summary = html`<section aria-labelledby="summary">
  <h1 id="summary">${prebook.product === "Hotel" ? t`Your stay` : prebook.product === "Experience" ? t`Your activity` : t`Your flight`}</h1>
  ${chosen.lines.length === 0 ? html`<p class="detail">${offer ? localDetail(words, offer.productDetail) : t`Your selected trip`}</p>` : html`<p class="chosen">${offer?.facts?.product === "Flight" ? offer.facts.carrier : chosen.title}</p>
  ${offer?.facts?.product === "Flight" ? flightWays(words, offer.facts.ways) : ""}
  <dl>${chosen.lines.filter(({ kind }) => kind !== "notes" && (offer?.facts?.product !== "Flight" || kind !== "time")).map(({ label, values }) => html`<div><dt>${label}</dt>${values.map((value) => html`<dd><bdi>${value}</bdi></dd>`)}</div>`)}</dl>
  ${chosen.lines.filter(({ kind }) => kind === "notes").map(({ label, values }) => html`<details><summary>${label}</summary>${values.map((value) => html`<p><bdi>${value}</bdi></p>`)}</details>`)}`}
  ${parts}<div class="total"><span>${secret === null ? t`Total` : t`Total to pay now`}</span><strong>${total}</strong></div>
</section>`;
  const unpaid = c.req.query("unpaid") === undefined ? ""
    : html`<p class="error" role="alert">${t`That payment was not completed, so you have not been booked. Try again below.`}</p>`;
  const goBack = html`<button class="button quiet" id="cancel" type="button">${t`Cancel and go back`}</button>`;
  if (secret === null) {
    return page(c, words, t`Confirm your booking`, html`<main data-mode="confirm" data-words="${spoken(words)}">
${summary}
<section aria-labelledby="pay">
  <h2 id="pay">${t`Confirm your booking`}</h2>
  ${unpaid}
  <button class="button" id="confirm" type="button">${t`Confirm and book`}</button>
  <p id="message" role="status" hidden></p>
  ${goBack}
</section>
</main>`);
  }
  return page(c, words, t`Pay for your trip`, html`<main data-mode="form" data-form-environment="${paymentFormEnvironment(suppliers)}" data-secret="${secret}" data-amount="${prebook.amount}" data-currency="${prebook.currency}" data-words="${spoken(words, total)}">
${summary}
<section aria-labelledby="pay">
  <h2 id="pay">${t`Payment details`}</h2>
  ${unpaid}
  <div id="payment-form"></div>
  <p id="message" class="error" role="alert" hidden></p>
  ${goBack}
</section>
</main>
<script src="https://payment-wrapper.liteapi.travel/dist/liteAPIPayment.js?v=a1"></script>`);
}

async function confirming(c: Ctx) {
  const { db } = c.get("services");
  const prebook = await findPrebookByToken(db, c.req.param("token")!);
  const later = prebook ? undefined : await findLaterExtras(db, c.req.param("token")!);
  const checkoutId = (prebook ?? later)?.checkoutId;
  if (!checkoutId) return unknownPayment(c);
  const checkout = await loadCheckout(db, checkoutId);
  const words = checkout ? wordsIn(checkout.customerLocale) : wordsFor(c.req.raw.headers);
  const { t } = words;
  const title = later ? t`Confirming your extras` : t`Confirming your booking`;
  return page(c, words, title, html`<main class="single" data-mode="return" data-words="${spoken(words)}">
<section>
  ${prebook?.product === "Experience" ? "" : html`<img class="scene" src="/pay/assets/${prebook?.product === "Hotel" ? "hotel" : "flight"}.svg" alt="">`}
  <h1>${title}</h1>
  <p>${t`Keep this page open. This usually takes less than a minute.`}</p>
  <div class="progress" role="progressbar" aria-label="${title}"></div>
  <p id="message" role="status" hidden></p>
</section>
</main>`);
}

/** What a window with an open payment form asks now and then, so that nobody pays for seats or bags that were changed in another one. */
async function standing(c: Ctx) {
  const { db } = c.get("services");
  const prebook = await findPrebookByToken(db, c.req.param("token")!);
  const later = prebook ? undefined : await findLaterExtras(db, c.req.param("token")!);
  if (later) return c.json({ isCurrent: later.status === "AwaitingPayment" });
  return c.json({ isCurrent: prebook !== undefined && !prebook.replacedAt && !prebook.askedServices });
}

/** How it ended for a payment that is not the current one any more. Null when it still is. */
async function replacedOutcome(c: Ctx, token: string): Promise<Outcome | null> {
  const prebook = await findPrebookByToken(c.get("services").db, token);
  return prebook?.replacedAt ? await isPaidLate(c.get("services"), prebook) ? "support" : "unpaid" : null;
}

async function complete(c: Ctx) {
  const services = c.get("services");
  const token = c.req.param("token")!;
  const prebook = await findPrebookByToken(services.db, token);
  const later = prebook ? undefined : await findLaterExtras(services.db, token);
  if (later) return endLater(c, later, completeLater);
  if (!prebook) throw new Problem(404, "payment_not_found", "Payment not found");
  const checkout = await completePayment(
    services, prebook.checkoutId, prebook.paymentReference, c.req.query("confirmed") === "true" ? token : "hosted-page");
  const status = (checkout ? null : await replacedOutcome(c, token)) ?? outcomeOf(checkout);
  return c.json({ status, location: returnAddress(services.payments.returnTargets, prebook, token, status) });
}

/** Gives up on paying and goes back to the trip. A payment that did go through is booked as usual. */
async function cancel(c: Ctx) {
  const services = c.get("services");
  const token = c.req.param("token")!;
  const prebook = await findPrebookByToken(services.db, token);
  const later = prebook ? undefined : await findLaterExtras(services.db, token);
  if (later) return endLater(c, later, abandonLater);
  if (!prebook) throw new Problem(404, "payment_not_found", "Payment not found");
  const checkout = await abandonPayment(services, prebook.checkoutId, prebook.paymentReference);
  const status = (checkout ? null : await replacedOutcome(c, token)) ?? outcomeOf(checkout);
  const target = services.payments.cancelTargets?.[prebook.returnTo];
  return c.json({
    status, location: status !== "unpaid" ? returnAddress(services.payments.returnTargets, prebook, token, status)
      : target ? target.replace("{tripId}", (checkout ?? await loadCheckout(services.db, prebook.checkoutId))!.tripId) : `/pay/${token}`,
  });
}

function returnAddress(targets: Record<string, string>, prebook: Pick<Prebook, "returnTo" | "checkoutId">, token: string, status: Outcome): string {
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
  .get("/:token/standing", standing)
  .post("/:token/complete", complete)
  .post("/:token/cancel", cancel);
