import { Hono } from "hono";
import { html } from "hono/html";
import { eventsLastMs, readAgainSince } from "../esim/payment-events.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { digitsOf } from "../lib/currencies.ts";
import { isDate, time } from "../lib/dates.ts";
import { isUuid } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { checkPaymentAgain } from "../esim/payments.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { canPublishEsims, empty, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";

// What customers paid for eSIMs, as Stripe says. Money goes back from the page of each eSIM, and disputes are answered at Stripe.

const area = "/staff/esims/payments";
const shown = 50;
const messages: Record<string, string> = {
  reason_invalid: "Enter a reason of up to 500 characters.", date_invalid: "Enter a day in the last 29 days.", not_connected: "Stripe is not connected.", not_checked: "Stripe did not answer. Try again.",
  wrong_answer: "What Stripe holds does not fit the order.",
};
const notices: Record<string, Notice> = { checked: ["Checked with Stripe."], reading: ["The events are read again within a minute."] };

interface Row {
  id: string; reference: string; orderStatus: string; status: string; providerId: string | null; isLive: boolean; currency: string; amount: number; providerAmount: number; refunded: number; isDisputed: boolean;
  hasWrongAnswer: boolean; createdAt: Date; updatedAt: Date;
}
const statusPill = ({ status, refunded, providerAmount, isDisputed, hasWrongAnswer }: Row) => html`${pill(words(status), status === "Succeeded" ? "good" : "plain")}${
  refunded === 0 ? "" : html` ${pill(refunded === providerAmount ? "Refunded" : "Partly refunded", "bad")}`}${isDisputed ? html` ${pill("Disputed", "bad")}` : ""}${hasWrongAnswer ? html` ${pill("Does not fit", "bad")}` : ""}`;

async function showPayments(c: Ctx, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db, esimPayments: { stripe } } = c.get("services");
  const reference = (c.req.query("order") ?? "").trim().toUpperCase().slice(0, 20);
  const onlyAttention = c.req.query("show") === "attention";
  const rows = await db.query<Row>(
    `select p.id, o.reference, o.status as "orderStatus", p.status, p.provider_id as "providerId", p.is_live as "isLive", p.currency, p.amount_minor as amount, p.provider_amount as "providerAmount",
            p.provider_refunded as refunded, p.is_disputed as "isDisputed", p.has_wrong_answer as "hasWrongAnswer", p.created_at as "createdAt", p.updated_at as "updatedAt"
       from esim.payments p join esim.orders o on o.id = p.order_id
      where ($1 = '' or o.reference = $1) and (not $2 or p.provider_refunded > 0 or p.is_disputed or p.has_wrong_answer) order by p.created_at desc, p.id limit ${shown}`, [reference, onlyAttention]);
  const failed = await db.query<{ id: string; type: string; receivedAt: Date; reference: string | null }>(
    `select e.id, e.type, e.received_at as "receivedAt", o.reference from esim.payment_events e left join esim.payments p on p.provider_id = e.provider_id left join esim.orders o on o.id = p.order_id
      where e.status = 'Failed' order by e.received_at desc limit ${shown}`);
  const replays = await db.query<{ since: Date | null; reference: string | null; reason: string; by: string; createdAt: Date }>(
    `select r.events_since as since, o.reference, r.reason, r.created_by as by, r.created_at as "createdAt" from esim.payment_replays r left join esim.payments p on p.id = r.payment_id left join esim.orders o on o.id = p.order_id
      order by r.created_at desc limit 20`);
  const canCheck = canPublishEsims(c) && stripe !== null;
  const form = crypto.randomUUID();
  const saved = noticeIn(c, notices);
  return page(c, "eSIM payments", html`<p><a href="/staff/esims">eSIM imports</a></p>
<h1>eSIM payments</h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${stripe ? "" : notice([messages.not_connected!, true])}
<form method="get" action="${area}"><label for="order">Order number</label><input id="order" name="order" maxlength="20" value="${reference}" autocomplete="off">
<label for="show">Show</label><select id="show" name="show"><option value="all">All</option><option value="attention"${onlyAttention ? html` selected` : ""}>Refunded, disputed or not fitting</option></select><button type="submit">Find</button></form>
${rows.length === 0 ? empty("No payments.") : table(["Order", "Amount", "Payment", "Order is", "At Stripe", "Opened", ""], rows.map((row) => [
    html`<a href="/staff/esims/deliveries?order=${row.reference}">${row.reference}</a>`, html`<span class="nowrap">${row.currency} ${(row.amount / 10 ** digitsOf(row.currency)).toFixed(digitsOf(row.currency))}</span>`, statusPill(row), words(row.orderStatus), row.providerId ? html`<code>${row.providerId}</code>` : none, time(row.createdAt),
    canCheck && row.providerId ? html`<form method="post" action="${area}/${row.id}/check"><input type="hidden" name="form" value="${form}"><button type="submit">Check</button></form>` : ""]))}
${failed.length === 0 ? "" : html`<h2>Events that could not be checked</h2>${table(["Event", "Order", "Received"], failed.map((event) => [event.type, event.reference ?? none, time(event.receivedAt)]))}`}
${canCheck ? html`<h2>Read Stripe's events again</h2><form method="post" action="${area}/events"><input type="hidden" name="form" value="${form}">
<label for="since">Since</label><input id="since" name="since" type="date" required>
<label for="reason">Reason</label><input id="reason" name="reason" maxlength="500" required><button type="submit">Read again</button></form>` : ""}
${replays.length === 0 ? "" : table(["Looked at again", "Reason", "When", "Who"], replays.map((one) => [one.reference ?? `Events since ${one.since!.toISOString().slice(0, 10)}`, one.reason, time(one.createdAt), one.by]))}`, status);
}

const publishersOnly = (c: Ctx) => { if (!canPublishEsims(c)) throw requestFailed(403); };

async function check(c: Ctx) {
  const typed = await readForm(c, ["form"]);
  const id = c.req.param("id") ?? "";
  if (!isUuid(typed.form) || !isUuid(id)) throw requestFailed(400);
  const services = c.get("services");
  const { subject } = signedIn(c);
  const outcome = await checkPaymentAgain(services, id, { id: requestIdFor(typed.form, subject, { payment: id }), by: subject });
  if (!outcome) throw requestFailed(404);
  return outcome === "saved" ? c.redirect(`${area}?done=checked`, 303) : showPayments(c, outcome === "wrong_answer" ? outcome : "not_checked", 409);
}

async function readAgain(c: Ctx) {
  const typed = await readForm(c, ["form", "since", "reason"]);
  if (!isUuid(typed.form)) throw requestFailed(400);
  const { db, now, esimPayments: { stripe } } = c.get("services");
  const since = new Date(`${isDate(typed.since) ? typed.since : "1970-01-01"}T00:00:00Z`);
  const problem = !stripe ? "not_connected" : since > now() || since.getTime() < now().getTime() - eventsLastMs ? "date_invalid" : typed.reason === "" || typed.reason.length > 500 ? "reason_invalid" : null;
  if (problem) return showPayments(c, problem, 400);
  const { subject } = signedIn(c);
  const input = { since: typed.since, reason: typed.reason };
  await readAgainSince(db, stripe!.isLive, since, { id: requestIdFor(typed.form, subject, input), reason: typed.reason, by: subject }, now());
  return c.redirect(`${area}?done=reading`, 303);
}

export const esimPaymentPages = new Hono<AppEnv>()
  .get("/", (c) => showPayments(c))
  .post("/events", (c) => { publishersOnly(c); return readAgain(c); })
  .post("/:id/check", (c) => { publishersOnly(c); return check(c); });
