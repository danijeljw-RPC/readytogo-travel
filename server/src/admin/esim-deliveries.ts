import { Hono } from "hono";
import { html } from "hono/html";
import { decide, type StaffAction } from "../esim/deliveries.ts";
import { findUnit, type Plan, previewRefund, recordCredit, recordRefund, refundByStaff, type Unit } from "../esim/refunds.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { digitsOf, isCurrency } from "../lib/currencies.ts";
import { time } from "../lib/dates.ts";
import { isUuid } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { amountOf, readForm, requestIdFor } from "./forms.ts";
import { canPublishEsims, empty, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";

// Which paid eSIMs have come from the supplier. What installs them is never shown here.

const area = "/staff/esims/deliveries";
const shown = 50;
const messages: Record<string, string> = {
  reason_invalid: "Enter a reason of up to 500 characters.", action_invalid: "Choose what to do.", reference_invalid: "Enter the supplier's order reference.", not_held: "This delivery has moved on.",
  may_be_ordered: "The supplier may have made this order. Find it there first.", not_unclear: "It is known whether the supplier made this order.", reference_used: "That order belongs to another eSIM.",
  reference_unknown: "The supplier has no order with that reference.", does_not_fit: "That order is not for one eSIM of this product.", not_connected: "eSIM Go is not connected.", supplier_failed: "eSIM Go did not answer. Try again.",
  not_ordered: "Nothing was ordered for this eSIM.", not_ended: "Decide about the delivery first.", amount_invalid: "Enter an amount that is not more than what is left.", payment_disputed: "The bank is deciding about this payment. Nothing can go back meanwhile.",
  refund_unknown: "Stripe has no such completed refund for this order.", refund_used: "This refund is already here.", not_answered: "Stripe did not answer. Try again.", credit_too_high: "Enter an amount and currency that fit what eSIM Go took.",
  currency_invalid: "Enter a currency code.", stripe_reference_invalid: "Enter Stripe's refund ID, which starts with re_.",
};
const notices: Record<string, Notice> = { saved: ["Saved."] };
const causes: Record<string, string> = { NotDelivered: "Not delivered", Staff: "Staff", AtStripe: "Sent in Stripe", Dispute: "Dispute lost" };

interface Row { id: string; reference: string; number: number; status: string; reason: string | null; sku: string; supplierReference: string | null; attemptStatus: string | null; iccidEnd: string | null; topUpOf: string | null; createdAt: Date; endedAt: Date | null; nextAt: Date | null }
const rowSql = `
  select f.id, o.reference, u.number, f.status, f.reason, p.sku, s.reference as "supplierReference", s.status as "attemptStatus", right(coalesce(d.iccid, e.iccid), 4) as "iccidEnd", a.top_up_of as "topUpOf", f.created_at as "createdAt", f.ended_at as "endedAt", f.next_attempt_at as "nextAt"
    from esim.fulfilments f join esim.orders o on o.id = f.order_id join esim.order_units u on u.id = f.id
    join esim.quote_units q on q.quote_id = o.quote_id and q.number = u.number join esim.products p on p.id = q.product_id
    left join esim.supplier_orders s on s.unit_id = f.id and s.status in ('Started', 'Unclear', 'Ordered') left join esim.delivered_esims d on d.unit_id = f.id
    join esim.quotes a on a.id = o.quote_id left join esim.delivered_esims e on e.unit_id = a.top_up_of`;
const state = ({ status, reason }: Row) => html`${pill(words(status), status === "Delivered" ? "good" : ["Held", "Failed"].includes(status) ? "bad" : "plain")}${reason ? html` ${words(reason)}` : ""}`;

async function list(c: Ctx) {
  const { db, esims } = c.get("services");
  const reference = (c.req.query("order") ?? "").trim().toUpperCase().slice(0, 20);
  const show = c.req.query("show") === "open" ? "open" : c.req.query("show") === "held" ? "held" : "all";
  const rows = await db.query<Row>(
    `${rowSql} where ($1 = '' or o.reference = $1) and ($2 = 'all' or ($2 = 'open' and f.ended_at is null) or ($2 = 'held' and f.status = 'Held')) order by f.created_at desc, o.id, u.number limit ${shown}`, [reference, show]);
  const option = (value: string, name: string) => html`<option value="${value}"${show === value ? html` selected` : ""}>${name}</option>`;
  return page(c, "eSIM deliveries", html`<p><a href="/staff/esims">eSIM imports</a></p>
<h1>eSIM deliveries</h1>
${!esims.client ? notice([messages.not_connected!, true]) : esims.isBuyingOn ? "" : notice(["Ordering from eSIM Go is switched off.", true])}
<form method="get" action="${area}"><label for="order">Order number</label><input id="order" name="order" maxlength="20" value="${reference}" autocomplete="off">
<label for="show">Show</label><select id="show" name="show">${option("all", "All")}${option("open", "Not delivered yet")}${option("held", "Waiting for staff")}</select><button type="submit">Find</button></form>
${rows.length === 0 ? empty("No deliveries.") : table(["Order", "eSIM", "SKU", "Delivery", "At eSIM Go", "Paid", "Delivered"], rows.map((row) => [
    html`<a href="${area}/${row.id}">${row.reference}</a>`, String(row.number), html`<code>${row.sku}</code>`, state(row), row.supplierReference ? html`<code>${row.supplierReference}</code>` : row.attemptStatus ? words(row.attemptStatus) : none,
    time(row.createdAt), row.status === "Delivered" ? time(row.endedAt!) : none]))}`);
}

const price = (currency: string, minor: number) => html`<span class="nowrap">${currency} ${(minor / 10 ** digitsOf(currency)).toFixed(digitsOf(currency))}</span>`;
const pointsOf = (points: number) => points.toLocaleString("en-AU");

/** What went back to the customer and to us, and the forms for more. */
async function moneyBack(c: Ctx, unit: Unit, canDecide: boolean) {
  const { db, esimPayments: { stripe } } = c.get("services");
  const refunds = await db.query<{ cause: string; status: string; money: number; points: number; providerId: string | null; failure: string | null; reason: string; by: string; createdAt: Date }>(
    `select cause, status, money_minor as money, points, provider_id as "providerId", failure, reason, created_by as by, created_at as "createdAt" from esim.refunds where unit_id = $1 order by created_at, id`, [unit.id]);
  const credits = await db.query<{ currency: string; amount: number; reference: string; reason: string; by: string; createdAt: Date }>(
    `select currency, amount, reference, reason, created_by as by, created_at as "createdAt" from esim.supplier_credits where unit_id = $1 order by created_at, id`, [unit.id]);
  const wasBought = await db.one("select 1 from esim.supplier_orders where unit_id = $1 and status = 'Ordered'", [unit.id]) !== undefined;
  const area = `/staff/esims/deliveries/${unit.id}`;
  const form = html`<input type="hidden" name="form" value="${crypto.randomUUID()}">`;
  const reason = (id: string) => html`<label for="${id}">Reason</label><input id="${id}" name="reason" maxlength="500" required>`;
  const left = unit.delivery === "Delivered" ? unit.money + unit.worth - unit.valueBack : unit.money - unit.moneyBack;
  return html`<h2>Money back</h2>
${table(["Paid", "Points used", "Gone back", "Points back"], [[price(unit.currency, unit.money), pointsOf(unit.points), price(unit.currency, unit.moneyBack), pointsOf(unit.delivery === "Failed" ? unit.points : unit.pointsBack)]])}
${refunds.length === 0 ? "" : table(["For", "Money", "Points", "Refund", "At Stripe", "Reason", "When", "Who"], refunds.map((one) => [causes[one.cause]!, price(unit.currency, one.money), pointsOf(one.points),
    html`${pill(words(one.status), one.status === "Succeeded" ? "good" : one.status === "Failed" ? "bad" : "plain")}${one.failure ? html` ${words(one.failure)}` : ""}`, one.providerId ? html`<code>${one.providerId}</code>` : none, one.reason, time(one.createdAt), one.by]))}
${canDecide && left > 0 && (unit.delivery === "Delivered" || unit.delivery === "Failed") ? html`<form method="post" action="${area}/refund">${form}
<label for="value">Part of the price to give back, in ${unit.currency}</label><input id="value" name="value" inputmode="decimal" autocomplete="off" required value="${(left / 10 ** digitsOf(unit.currency)).toFixed(digitsOf(unit.currency))}">${reason("refund-reason")}<button type="submit">Preview</button></form>` : ""}
${canDecide && stripe && unit.money > unit.moneyBack ? html`<h3>Refund that was sent in Stripe</h3><form method="post" action="${area}/recorded">${form}
<label for="stripe-id">Stripe's refund ID</label><input id="stripe-id" name="reference" maxlength="200" autocomplete="off" required>
<label for="money">Money for this eSIM, in ${unit.currency}</label><input id="money" name="value" inputmode="decimal" autocomplete="off" required>${reason("recorded-reason")}<button type="submit">Save</button></form>` : ""}
${wasBought ? html`<h2>Credit from eSIM Go</h2>${credits.length === 0 ? empty("None.") : table(["Amount", "Reference", "Reason", "When", "Who"], credits.map((one) => [
    html`<span class="nowrap">${one.currency} ${one.amount.toFixed(digitsOf(one.currency))}</span>`, one.reference, one.reason, time(one.createdAt), one.by]))}
${canDecide ? html`<form method="post" action="${area}/credit">${form}<label for="credit-currency">Currency</label><input id="credit-currency" name="currency" maxlength="3" autocomplete="off" required>
<label for="credit">Amount</label><input id="credit" name="value" inputmode="decimal" autocomplete="off" required>
<label for="credit-reference">eSIM Go's reference</label><input id="credit-reference" name="reference" maxlength="200" autocomplete="off" required>${reason("credit-reason")}<button type="submit">Save</button></form>` : ""}` : ""}`;
}

/** In the smallest unit. Not a number when it has more decimals than the currency. */
const minorOf = (typed: string, currency: string): number => {
  const digits = digitsOf(currency);
  const [whole = "", decimals = ""] = typed.split(".");
  return /^\d{1,12}(\.\d{1,3})?$/.test(typed) && decimals.length <= digits ? Number(whole + decimals.padEnd(digits, "0")) : Number.NaN;
};
const isReason = (reason: string): boolean => reason !== "" && reason.length <= 500;
async function readMoney(c: Ctx, id: string) {
  if (!canPublishEsims(c)) throw requestFailed(403);
  const typed = await readForm(c, ["form", "value", "currency", "reference", "reason", "confirmed"]);
  if (!isUuid(typed.form) || !isUuid(id)) throw requestFailed(400);
  const unit = await findUnit(c.get("services").db, id);
  if (!unit) throw requestFailed(404);
  const { subject } = signedIn(c);
  const { form, confirmed, ...input } = typed;
  return { typed, unit, confirmed: confirmed === "yes", value: minorOf(typed.value, unit.currency), asked: { id: requestIdFor(form, subject, { id, path: c.req.path, ...input }), reason: typed.reason, by: subject } };
}
/** Goes on when nothing was wrong. */
const finish = (c: Ctx, id: string, problem: string | null) => (problem ? show(c, id, problem, 409) : c.redirect(`${area}/${id}?done=saved`, 303));

async function refund(c: Ctx, id: string) {
  const { typed, unit, value, confirmed, asked } = await readMoney(c, id);
  const services = c.get("services");
  const problem = !isReason(typed.reason) ? "reason_invalid" : Number.isNaN(value) || value === 0 ? "amount_invalid" : null;
  if (problem) return show(c, id, problem, 400);
  if (confirmed) return finish(c, id, await refundByStaff(services, id, value, asked));
  const plan: Plan | string = await previewRefund(services.db, id, value);
  if (typeof plan === "string") return show(c, id, plan, 409);
  return page(c, "Give money back", html`<p><a href="${area}/${id}">eSIM delivery</a></p><h1>Give money back</h1>
${table(["Money", "Points", "Reason"], [[price(unit.currency, plan.money), pointsOf(plan.points), typed.reason]])}
<form method="post" action="${area}/${id}/refund">${(["form", "value", "reason"] as const).map((name) => html`<input type="hidden" name="${name}" value="${typed[name]}">`)}<input type="hidden" name="confirmed" value="yes"><button type="submit">Give back</button></form>`);
}
async function recorded(c: Ctx, id: string) {
  const { typed, value, asked } = await readMoney(c, id);
  const problem = !/^re_\w{1,190}$/.test(typed.reference) ? "stripe_reference_invalid" : Number.isNaN(value) || value === 0 ? "amount_invalid" : !isReason(typed.reason) ? "reason_invalid" : null;
  return problem ? show(c, id, problem, 400) : finish(c, id, await recordRefund(c.get("services"), id, typed.reference, value, asked));
}
async function credit(c: Ctx, id: string) {
  const { typed, asked } = await readMoney(c, id);
  const currency = typed.currency.toUpperCase();
  const amount = amountOf(typed.value);
  const problem = !isCurrency(currency) ? "currency_invalid" : Number.isNaN(amount) || amount === 0 ? "amount_invalid" : typed.reference === "" || typed.reference.length > 200 ? "reference_invalid" : !isReason(typed.reason) ? "reason_invalid" : null;
  return problem ? show(c, id, problem, 400) : finish(c, id, await recordCredit(c.get("services"), id, { currency, amount, reference: typed.reference }, asked));
}

async function show(c: Ctx, id: string, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db } = c.get("services");
  const row = isUuid(id) ? await db.one<Row>(`${rowSql} where f.id = $1`, [id]) : undefined;
  if (!row) throw requestFailed(404);
  const attempts = await db.query<{ status: string; reference: string | null; currency: string | null; cost: number | null; failure: string | null; startedAt: Date }>(
    `select status, reference, currency, cost, failure, started_at as "startedAt" from esim.supplier_orders where unit_id = $1 order by id`, [id]);
  const actions = await db.query<{ action: string; reference: string | null; reason: string; by: string; createdAt: Date }>(
    `select action, reference, reason, created_by as by, created_at as "createdAt" from esim.fulfilment_actions where unit_id = $1 order by created_at, id`, [id]);
  const events = await db.query<{ type: string; actor: string; createdAt: Date }>(`select type, actor, created_at as "createdAt" from esim.unit_events where unit_id = $1 order by created_at desc, id desc limit ${shown}`, [id]);
  const isUnclear = row.attemptStatus === "Started" || row.attemptStatus === "Unclear";
  const choices: [string, string][] = row.status === "Held"
    ? [...(isUnclear ? [["Link", "It was ordered"], ["NotOrdered", "It was never ordered, order it again"]] as [string, string][] : [["Retry", "Go on"]] as [string, string][]), ...(isUnclear ? [] : [row.attemptStatus ? ["Withdraw", "Do not deliver it, although it was bought"] : ["GiveUp", "Do not deliver it"]] as [string, string][])]
    : ["Pending", "Retrying"].includes(row.status) && !row.attemptStatus ? [["GiveUp", "Do not deliver it"]] : [];
  const saved = noticeIn(c, notices);
  return page(c, `eSIM ${row.number} of ${row.reference}`, html`<p><a href="${area}">eSIM deliveries</a></p>
<h1>eSIM ${row.number} of <a href="/staff/esims/orders?order=${row.reference}">${row.reference}</a></h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${table(["Delivery", "SKU", "ICCID ends in", "Paid", "Next try"], [[state(row), html`<code>${row.sku}</code>`, row.iccidEnd ?? none, time(row.createdAt), row.nextAt ? time(row.nextAt) : none]])}
${row.topUpOf ? html`<p>Top-up for <a href="${area}/${row.topUpOf}">this eSIM</a>.</p>` : ""}
<h2>Orders at eSIM Go</h2>
${attempts.length === 0 ? empty("None.") : table(["Asked", "Order", "Reference", "Cost"], attempts.map((one) => [time(one.startedAt), html`${words(one.status)}${one.failure ? html` (${words(one.failure)})` : ""}`, one.reference ? html`<code>${one.reference}</code>` : none,
    one.cost === null ? none : html`<span class="nowrap">${one.currency} ${one.cost.toFixed(digitsOf(one.currency!))}</span>`]))}
${choices.length > 0 && canPublishEsims(c) ? html`<h2>Decide</h2><form method="post" action="${area}/${id}"><input type="hidden" name="form" value="${crypto.randomUUID()}">
<label for="action">What to do</label><select id="action" name="action" required><option value=""></option>${choices.map(([value, name]) => html`<option value="${value}">${name}</option>`)}</select>
${isUnclear ? html`<label for="reference">eSIM Go order reference</label><input id="reference" name="reference" maxlength="200" autocomplete="off">` : ""}
<label for="reason">Reason</label><input id="reason" name="reason" maxlength="500" required><button type="submit">Save</button></form>` : ""}
${await moneyBack(c, (await findUnit(db, id))!, canPublishEsims(c))}
${actions.length === 0 ? "" : html`<h2>Decisions</h2>${table(["Decision", "Reason", "When", "Who"], actions.map((one) => [html`${words(one.action)}${one.reference ? html` <code>${one.reference}</code>` : ""}`, one.reason, time(one.createdAt), one.by]))}`}
${events.length === 0 ? "" : html`<h2>Installation</h2>${table(["What", "By", "When"], events.map((one) => [words(one.type), words(one.actor), time(one.createdAt)]))}`}`, status);
}

async function save(c: Ctx, id: string) {
  if (!canPublishEsims(c)) throw requestFailed(403);
  const typed = await readForm(c, ["form", "action", "reference", "reason"]);
  if (!isUuid(typed.form) || !isUuid(id)) throw requestFailed(400);
  const { action, reference, reason } = typed;
  const asked: StaffAction | null = action === "Link" ? { action, reference } : action === "Retry" || action === "NotOrdered" || action === "GiveUp" || action === "Withdraw" ? { action } : null;
  const problem = !asked ? "action_invalid" : reason === "" || reason.length > 500 ? "reason_invalid" : asked.action === "Link" && !/^[\w.:-]{1,200}$/.test(reference) ? "reference_invalid" : null;
  if (problem) return show(c, id, problem, 400);
  const { subject } = signedIn(c);
  const outcome = await decide(c.get("services"), id, asked!, { id: requestIdFor(typed.form, subject, { id, action, reference, reason }), reason, by: subject });
  if (outcome === "unknown") throw requestFailed(404);
  return outcome ? show(c, id, outcome, 409) : c.redirect(`${area}/${id}?done=saved`, 303);
}

export const esimDeliveryPages = new Hono<AppEnv>()
  .get("/", list)
  .get("/:id", (c) => show(c, c.req.param("id")))
  .post("/:id/refund", (c) => refund(c, c.req.param("id")))
  .post("/:id/recorded", (c) => recorded(c, c.req.param("id")))
  .post("/:id/credit", (c) => credit(c, c.req.param("id")))
  .post("/:id", (c) => save(c, c.req.param("id")));
