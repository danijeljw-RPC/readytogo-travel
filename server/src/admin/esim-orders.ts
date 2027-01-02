import { Hono } from "hono";
import { html } from "hono/html";
import { areEventsMissing, type Attention, escalate, needsAttention, timeline, unknownOrders } from "../esim/attention.ts";
import { explainOrder } from "../esim/unknown-orders.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
import { time } from "../lib/dates.ts";
import { isUuid } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { cost, download, minor } from "./esim-layout.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { canPublishEsims, empty, type Notice, notice, noticeIn, page, table, words } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// Finds an order by its number, shows everything that happened to it, and lists those that need somebody. Who the customer is, what installs an eSIM and where a link went is never shown.

const area = "/staff/esims/orders";
const attentionArea = "/staff/esims/attention";
const messages: Record<string, string> = { reason_invalid: "Enter a reason of up to 500 characters.", order_not_found: "There is no such order.", already_explained: "That was explained already." };
const notices: Record<string, Notice> = { asked: ["Saved. It is among the problem cases."], explained: ["Saved."] };
const isReason = (reason: string): boolean => reason !== "" && reason.length <= 500;

const kinds: Record<Attention, [name: string, place: "delivery" | "payment" | "order"]> = {
  esim_not_delivered: ["Paid, not delivered", "delivery"], delivery_held: ["Delivery is held", "delivery"], payment_not_settled: ["Payment has no result", "payment"], payment_event_failed: ["Stripe's event could not be checked", "payment"],
  payment_does_not_fit: ["Payment does not fit the order", "payment"], payment_disputed: ["Payment is disputed", "payment"], refunded_at_stripe: ["Refunded in Stripe, for an unknown eSIM", "order"],
  refund_waiting: ["Refund is waiting", "delivery"], refund_failed: ["Refund failed", "delivery"], refund_not_at_stripe: ["Refund is missing at Stripe", "payment"], points_held_too_long: ["Points are still held", "order"],
  money_held_too_long: ["eSIM Go money is still held", "order"], stripe_fee_missing: ["Stripe fee is not known", "payment"], asked_for_help: ["Staff asked for help", "order"],
};

async function showAttention(c: Ctx, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db, now } = c.get("services");
  const shown = numberIn(c, "page") ?? 1;
  const [items, unknown, isSilent] = await Promise.all([needsAttention(db, now(), pageSize + 1, (shown - 1) * pageSize), unknownOrders(db, pageSize), areEventsMissing(db, now())]);
  const saved = noticeIn(c, notices);
  const link = ({ kind, orderId, reference, unitId }: (typeof items)[number]) => {
    const place = kinds[kind][1];
    return html`<a href="${place === "delivery" ? `/staff/esims/deliveries/${unitId}` : place === "payment" ? `/staff/esims/payments?order=${reference}` : `${area}/${orderId}`}">${kinds[kind][0]}</a>`;
  };
  return page(c, "eSIM orders that need attention", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>eSIM orders that need attention</h1><a class="button" href="${area}">Find an order</a></div>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${isSilent ? notice(["Stripe's events do not arrive. Check the webhook in Stripe's dashboard.", true]) : ""}
${items.length === 0 ? empty("Nothing needs attention.") : table(["Order", "eSIM", "What", "Since"], items.slice(0, pageSize).map((one) => [
    html`<a href="${area}/${one.orderId}">${one.reference}</a>`, one.number === null ? none : String(one.number), link(one), time(one.since)]))}
${pageLinks((number) => `${attentionArea}?page=${number}`, shown, items.length > pageSize)}
${unknown.length === 0 ? "" : html`<h2>eSIM Go orders without an order of ours</h2>
${table(["Reference", "SKU", "Cost", "Ordered", ""], unknown.map((one) => [html`<code>${one.reference}</code>`, one.sku ? html`<code>${one.sku}</code>` : none, cost(one.currency, one.cost), time(one.orderedAt),
    canPublishEsims(c) ? html`<form method="post" action="${attentionArea}/unknown/${one.id}"><label for="reason-${one.id}">What it was for</label><input id="reason-${one.id}" name="reason" maxlength="500" required><button type="submit">Save</button></form>` : ""]))}`}`, status);
}

async function explain(c: Ctx) {
  if (!canPublishEsims(c)) throw requestFailed(403);
  const { reason } = await readForm(c, ["reason"]);
  const id = c.req.param("id") ?? "";
  if (!/^\d{1,15}$/.test(id)) throw requestFailed(404);
  if (!isReason(reason)) return showAttention(c, "reason_invalid", 400);
  return await explainOrder(c.get("services"), Number(id), reason, signedIn(c).subject) ? c.redirect(`${attentionArea}?done=explained`, 303) : showAttention(c, "already_explained", 409);
}

interface Found { id: string; reference: string; status: string; currency: string; total: number; money: number; points: number; createdAt: Date }
const findOrder = (c: Ctx, by: "id" | "reference", value: string) => c.get("services").db.one<Found>(
  `select o.id, o.reference, o.status, q.currency, sum(u.money_minor + u.points_minor) as total, sum(u.money_minor) as money, sum(u.points) as points, o.created_at as "createdAt"
     from esim.orders o join esim.quotes q on q.id = o.quote_id join esim.order_units u on u.order_id = o.id where o.${by} = $1 group by o.id, q.currency`, [value]);

async function find(c: Ctx) {
  const reference = (c.req.query("order") ?? "").trim().toUpperCase().slice(0, 20);
  const order = reference ? await findOrder(c, "reference", reference) : undefined;
  if (order) return c.redirect(`${area}/${order.id}`, 303);
  return page(c, "eSIM orders", html`<p><a href="${attentionArea}">eSIM orders that need attention</a></p>
<h1>eSIM orders</h1>${reference ? notice([messages.order_not_found!, true]) : ""}
<form method="get" action="${area}"><label for="order">Order number</label><input id="order" name="order" maxlength="20" value="${reference}" autocomplete="off" required><button type="submit">Find</button></form>`, reference ? 404 : 200);
}

const orderIn = async (c: Ctx): Promise<Found> => {
  const id = c.req.param("id") ?? "";
  const order = isUuid(id) ? await findOrder(c, "id", id) : undefined;
  if (!order) throw requestFailed(404);
  return order;
};
async function show(c: Ctx, problem?: string) {
  const { db } = c.get("services");
  const order = await orderIn(c);
  const [entries, units] = [await timeline(db, order.id), await db.query<{ id: string; number: number; status: string | null }>(
    "select u.id, u.number, f.status from esim.order_units u left join esim.fulfilments f on f.id = u.id where u.order_id = $1 order by u.number", [order.id])];
  const saved = noticeIn(c, notices);
  return page(c, `eSIM order ${order.reference}`, html`<p><a href="${area}">eSIM orders</a></p>
<div class="title"><h1>${order.reference}</h1><div class="actions"><a class="button" href="/staff/esims/payments?order=${order.reference}">Payment</a><a class="button" href="${area}/${order.id}/download">Download CSV</a></div></div>
${problem ? notice([messages[problem]!, true]) : saved ? notice(saved) : ""}
${table(["Order", "Total", "Paid with money", "Points used", "Placed"], [[words(order.status), minor(order.currency, order.total), minor(order.currency, order.money), String(order.points), time(order.createdAt)]])}
${table(["eSIM", "Delivery"], units.map(({ id, number, status }) => [status ? html`<a href="/staff/esims/deliveries/${id}">${number}</a>` : String(number), status ? words(status) : none]))}
<h2>What happened</h2>
${table(["When", "eSIM", "What", "Details", "Who"], entries.map((one) => [time(one.at), one.number === null ? none : String(one.number), words(one.what), one.detail ? (/^[a-z_]+$/.test(one.detail) ? words(one.detail) : one.detail) : none, one.by ?? none]))}
<h2>Ask for help</h2><form method="post" action="${area}/${order.id}/help"><input type="hidden" name="form" value="${crypto.randomUUID()}">
<label for="reason">What is wrong</label><input id="reason" name="reason" maxlength="500" required><button type="submit">Send</button></form>`, problem ? 400 : 200);
}

async function ask(c: Ctx) {
  const { form, reason } = await readForm(c, ["form", "reason"]);
  const order = await orderIn(c);
  if (!isUuid(form)) throw requestFailed(400);
  if (!isReason(reason)) return show(c, "reason_invalid");
  const { subject } = signedIn(c);
  await escalate(c.get("services"), order.id, { id: requestIdFor(form, subject, { order: order.id, reason }), reason, by: subject });
  return c.redirect(`${area}/${order.id}?done=asked`, 303);
}

export const esimAttentionPages = new Hono<AppEnv>().get("/", (c) => showAttention(c)).post("/unknown/:id", explain);
export const esimOrderPages = new Hono<AppEnv>()
  .get("/", find)
  .get("/:id", (c) => show(c))
  .post("/:id/help", ask)
  .get("/:id/download", async (c) => {
    const order = await orderIn(c);
    console.info(JSON.stringify({ message: "staff member downloaded eSIM order", subject: signedIn(c).subject, orderId: order.id }));
    return download(order.reference, csv(["When (UTC)", "eSIM", "What", "Details", "Who"],
      (await timeline(c.get("services").db, order.id)).map((one) => [one.at.toISOString(), one.number ?? "", words(one.what), one.detail ?? "", one.by ?? ""])));
  });
