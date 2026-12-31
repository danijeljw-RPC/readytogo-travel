import { Hono } from "hono";
import { html } from "hono/html";
import {
  type Coupon, couponEvents, type CouponInput, type CouponResult, type CouponStatus, type CouponUse, couponUses, findCoupon, findCoupons, issueCoupon, problemWith,
  reconcileCoupon, setCouponStatus, today,
} from "../coupons/coupons.ts";
import type { Benefit } from "../coupons/discount.ts";
import { type AppEnv, type Ctx, pathId, signedIn } from "../lib/api.ts";
import { formatDate } from "../lib/dates.ts";
import { isUuid, sha256Hex, uuidv7 } from "../lib/ids.ts";
import { displayMoney, formatMoney, fromCents, toCents } from "../lib/money.ts";
import { requestFailed } from "../lib/problem.ts";
import { findTicket } from "../support/tickets.ts";
import { field } from "./account.ts";
import { canIssueCoupons, code, empty, facts, type Html, isAgent, type Notice, notice, page, pill, table, time, words } from "./layout.ts";

// Where staff issue coupons and look after them. The role is checked where these pages are mounted.

const area = "/staff/coupons";
const aud = (amount: number): string => displayMoney("AUD", amount);
const benefitText = (benefit: Benefit): string =>
  (benefit.kind === "fixed_amount" ? `${aud(benefit.value)} off` : `${benefit.value}% off, up to ${aud(benefit.maximum)}`);
const customerText = (customerId: string | null) => (customerId === null ? "Any customer" : code(customerId));

const tones: Record<Coupon["status"], string> = { Active: "good", Inactive: "plain", Creating: "wait", Unconfirmed: "bad", Refused: "bad" };
const statusPill = ({ status }: Coupon) => pill(status, tones[status]);

async function showCoupons(c: Ctx) {
  // The database takes any character except this one.
  const query = (c.req.query("query") ?? "").replaceAll("\0", "").trim().slice(0, 200);
  const coupons = await findCoupons(c.get("services").db, query);
  return page(c, "Coupons", html`<div class="title"><h1>Coupons</h1>${canIssueCoupons(c) ? html`<a class="button" href="${area}/new">New coupon</a>` : ""}</div>
<form class="lookup" method="get" action="${area}" role="search">
<label for="query">Coupon code or customer ID</label>
<div><input id="query" name="query" value="${query}" maxlength="200" autocomplete="off" spellcheck="false"><button class="primary" type="submit">Find</button></div>
</form>
${coupons.length === 0 ? empty(query ? "No coupon matches." : "No coupons yet.") : html`<h2>${query ? `${coupons.length} found` : "Most recent"}</h2>
${table(["Code", "Status", "Benefit", "Customer", "Uses left", "Ends"], coupons.map((coupon) => [
    html`<a class="nowrap" href="${area}/${coupon.id}">${coupon.code}</a>`, statusPill(coupon), benefitText(coupon.benefit), customerText(coupon.customerId),
    `${coupon.usesLeft} of ${coupon.usageLimit}`, html`<span class="nowrap">${formatDate(coupon.endsOn)}</span>`,
  ]))}`}`);
}

export const messages: Record<string, string> = {
  coupon_who_required: "Choose who can use the coupon.", coupon_customer_required: "Enter the customer ID.",
  coupon_customer_not_needed: "Remove the customer ID, or choose one customer.", coupon_customer_not_found: "No customer has this ID.",
  coupon_kind_required: "Choose a fixed amount or a percentage.", coupon_amount_not_needed: "Remove the fixed amount, or choose a fixed amount.",
  coupon_percentage_not_needed: "Remove the percentage and its maximum, or choose a percentage.",
  coupon_amount_too_high: "Enter at most AUD 100,000 for each amount.", coupon_usage_limit_too_high: "Enter at most 100,000 uses.",
  coupon_value_invalid: "Enter an amount above zero, such as 20.00.", coupon_percentage_invalid: "Enter a percentage above 0 and up to 100, such as 12.5.",
  coupon_maximum_invalid: "Enter the most a percentage may take off.", coupon_minimum_spend_invalid: "Enter the minimum spend, or 0.",
  coupon_dates_invalid: "Enter both dates.", coupon_end_before_start: "The end date is before the start date.", coupon_already_ended: "The end date has passed.",
  coupon_usage_limit_invalid: "Enter the number of uses, such as 1.", coupon_budget_invalid: "Enter a budget above zero, or leave it empty.",
  coupon_terms_required: "Enter the terms.", coupon_terms_too_long: "Shorten the terms to 500 characters.",
  coupon_reason_required: "Enter the reason.", coupon_reason_too_long: "Shorten the reason to 500 characters.",
  coupon_checkout_not_found: "No checkout has this ID.", coupon_checkout_not_the_customers: "The checkout belongs to another customer.", coupon_support_ticket_not_found: "No support ticket has this ID.",
  coupon_support_ticket_not_the_customers: "The support ticket belongs to another customer.",
  coupon_request_invalid: "Preview the coupon again.", coupon_supplier_unavailable: "The supplier is not connected.",
  coupon_supplier_failed: "The supplier did not confirm the change. Try again.", coupon_not_found: "No coupon has this ID.", coupons_off: "Coupons are switched off",
  coupon_in_progress: "This coupon is being changed. Try again in 5 minutes.",
  coupon_changed: "The status has changed. Check it, then try again.", coupon_status_conflict: "The status has changed. Check it, then try again.",
};
const messageFor = (problem: string): string => messages[problem] ?? words(problem);
const showOff = (c: Ctx) => page(c, "Coupons", html`<p><a href="${area}">Coupons</a></p>
<h1>${messages.coupons_off}</h1>`, 409);
/** For pages that only serve to issue. */
const whileOn = (show: (c: Ctx) => Promise<Response> | Response) => (c: Ctx) => (c.get("services").couponsEnabled ? show(c) : showOff(c));

const fieldNames = ["formId", "who", "customerId", "kind", "amount", "percentage", "maximum", "minimumSpend", "startsOn", "endsOn", "usageLimit", "budget", "terms", "reason",
  "checkoutId", "supportTicketId"] as const;
/** A coupon as typed, with the ID its form was given when it was first shown. */
type CouponForm = Record<(typeof fieldNames)[number], string>;

/** Browsers send each new line as two characters, which would count against the limits. */
const textField = async (c: Ctx, name: string): Promise<string> => (await field(c, name)).replaceAll("\0", "").replaceAll("\r\n", "\n").trim();
const readForm = async (c: Ctx): Promise<CouponForm> => {
  const form = {} as CouponForm;
  for (const name of fieldNames) form[name] = await textField(c, name);
  return form;
};

/** One request per form, person and values, so that confirming again never issues a second coupon. Numbers are compared as numbers, not as typed. */
const requestIdFor = (formId: string, subject: string, input: CouponInput): string => {
  // An unreadable number would otherwise turn into null, which is an absent budget.
  const hash = sha256Hex(JSON.stringify([formId.toLowerCase(), subject, input], (_, value: unknown) => (typeof value === "number" ? String(value) : value)));
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};
/** A form without its own ID could issue twice, and a new ID would hide that. */
const showUnusable = (c: Ctx) => page(c, "New coupon", html`<p><a href="${area}">Coupons</a></p>
<h1>New coupon</h1>
${notice(["This form cannot be used. Open a new one.", true])}
<a class="button" href="${area}/new">New coupon</a>`, 400);

const amountOf = (typed: string): number => (/^\d{1,13}(\.\d{1,2})?$/.test(typed) ? Number(typed) : Number.NaN);
/** Reads what was typed, or says what is missing. The coupon rules check the rest. */
function inputFrom(form: CouponForm): CouponInput | string {
  // Being for everyone is always a choice, never what an empty field comes to.
  if (form.who !== "customer" && form.who !== "anyone") return "coupon_who_required";
  if (form.who === "customer" && !form.customerId) return "coupon_customer_required";
  if (form.who === "anyone" && form.customerId) return "coupon_customer_not_needed";
  if (form.kind !== "fixed_amount" && form.kind !== "percentage") return "coupon_kind_required";
  if (form.kind === "fixed_amount" && (form.percentage || form.maximum)) return "coupon_percentage_not_needed";
  if (form.kind === "percentage" && form.amount) return "coupon_amount_not_needed";
  return {
    customerId: form.who === "anyone" ? null : form.customerId.toLowerCase(),
    benefit: form.kind === "fixed_amount" ? { kind: form.kind, value: amountOf(form.amount) }
      : { kind: form.kind, value: amountOf(form.percentage), maximum: amountOf(form.maximum) },
    minimumSpend: amountOf(form.minimumSpend), startsOn: form.startsOn, endsOn: form.endsOn,
    usageLimit: /^\d{1,10}$/.test(form.usageLimit) ? Number(form.usageLimit) : Number.NaN, budget: form.budget ? amountOf(form.budget) : null,
    reason: form.reason, terms: form.terms, checkoutId: form.checkoutId.toLowerCase() || null, supportTicketId: form.supportTicketId.toLowerCase() || null,
  };
}

/** The most a coupon can cost us. */
const greatestCost = ({ benefit, usageLimit, budget }: CouponInput): number => {
  const cents = usageLimit * toCents(benefit.kind === "fixed_amount" ? benefit.value : benefit.maximum);
  return fromCents(budget === null ? cents : Math.min(cents, toCents(budget)));
};

const emptyForm = (now: Date): CouponForm => ({
  formId: uuidv7(now),
  who: "customer", customerId: "", kind: "fixed_amount", amount: "", percentage: "", maximum: "", minimumSpend: "0.00", startsOn: today(now), endsOn: "",
  usageLimit: "1", budget: "", terms: "", reason: "", checkoutId: "", supportTicketId: "",
});

/** The same coupon again. Why it is given is new each time. */
const copyOf = (coupon: Coupon, day: string): Omit<CouponForm, "formId"> => {
  const { customerId, benefit, minimumSpend, startsOn, endsOn, usageLimit, budget, terms, checkoutId, supportTicketId } = coupon;
  const discount = benefit.kind === "fixed_amount" ? { amount: formatMoney(benefit.value), percentage: "", maximum: "" }
    : { amount: "", percentage: formatMoney(benefit.value), maximum: formatMoney(benefit.maximum) };
  return {
    who: customerId === null ? "anyone" : "customer", customerId: customerId ?? "", kind: benefit.kind, ...discount, minimumSpend: formatMoney(minimumSpend),
    startsOn: startsOn < day ? day : startsOn, endsOn, usageLimit: String(usageLimit), budget: budget === null ? "" : formatMoney(budget), terms, reason: "",
    checkoutId: checkoutId ?? "", supportTicketId: supportTicketId ?? "",
  };
};

/** A form filled in from a coupon, a booking or a support request. The address only names it; the customer is looked up. */
async function newCoupon(c: Ctx) {
  const { db, now } = c.get("services");
  const [copied, checkoutId, ticketId] = ["copy", "booking", "request"].map((name) => {
    const id = c.req.query(name);
    if (id !== undefined && !isUuid(id)) throw requestFailed(404);
    return id?.toLowerCase();
  });
  const form = emptyForm(now());
  if (copied) {
    const coupon = await findCoupon(db, copied);
    if (!coupon) throw requestFailed(404);
    return showForm(c, { ...form, ...copyOf(coupon, form.startsOn) });
  }
  if (checkoutId) {
    const checkout = await db.one<{ customerId: string }>(`select customer_id as "customerId" from booking.checkout_sessions where id = $1`, [checkoutId]);
    if (!checkout) throw requestFailed(404);
    return showForm(c, { ...form, checkoutId, customerId: checkout.customerId });
  }
  if (ticketId) {
    const ticket = await findTicket(db, ticketId);
    if (!ticket) throw requestFailed(404);
    const customer = ticket.customerSubject === null ? undefined
      : await db.one<{ id: string }>("select id from consumer.customers where subject = $1", [ticket.customerSubject]);
    // A guest has none. The form still asks for one customer, so it cannot be sent like this.
    return showForm(c, { ...form, supportTicketId: ticketId, customerId: customer?.id ?? "" }, "", 200, customer ? "" : "No customer account");
  }
  return showForm(c, form);
}

function showForm(c: Ctx, form: CouponForm, problem = "", status: 200 | 400 | 409 = 200, customerNote = "") {
  const input = (name: keyof CouponForm, label: string, attributes: Html | string) =>
    html`<div><label for="${name}">${label}</label><input id="${name}" name="${name}" ${attributes} value="${form[name]}" autocomplete="off"></div>`;
  const number = (name: keyof CouponForm, label: string, isRequired = false) =>
    input(name, label, isRequired ? html`inputmode="decimal" maxlength="16" required` : html`inputmode="decimal" maxlength="16"`);
  const id = (name: keyof CouponForm, label: string) => input(name, label, html`maxlength="36" spellcheck="false"`);
  const choice = (name: keyof CouponForm, value: string, label: string) =>
    html`<label class="choice"><input type="radio" name="${name}" value="${value}"${form[name] === value ? html` checked` : ""}>${label}</label>`;
  const text = (name: keyof CouponForm, label: string) =>
    html`<div class="wide"><label for="${name}">${label}</label><textarea id="${name}" name="${name}" rows="3" maxlength="500" required>${form[name]}</textarea></div>`;
  return page(c, "New coupon", html`<p><a href="${area}">Coupons</a></p>
<h1>New coupon</h1>
${problem ? notice([messageFor(problem), true]) : ""}
<form class="panel grid" method="post" action="${area}/preview">
<input type="hidden" name="formId" value="${form.formId}">
<fieldset class="wide"><legend>Who can use it</legend><div class="actions">${choice("who", "customer", "One customer")}${choice("who", "anyone", "Any customer")}</div></fieldset>
<div class="wide">${customerNote ? pill(customerNote, "wait") : ""}${id("customerId", "Customer ID")}</div>
<fieldset class="wide"><legend>Discount</legend><div class="actions">${choice("kind", "fixed_amount", "Fixed amount")}${choice("kind", "percentage", "Percentage")}</div></fieldset>
<div class="wide">${number("amount", "Fixed amount (AUD)")}</div>
${number("percentage", "Percentage (%)")}
${number("maximum", "Percentage maximum (AUD)")}
${number("minimumSpend", "Minimum spend (AUD)", true)}
${number("budget", "Budget (AUD, optional)")}
${input("startsOn", "Starts", html`type="date" required`)}
${input("endsOn", "Ends", html`type="date" required`)}
<div class="wide">${input("usageLimit", "Number of uses", html`inputmode="numeric" maxlength="10" required`)}</div>
${text("terms", "Terms")}
${text("reason", "Reason (no personal details)")}
${id("checkoutId", "Checkout ID (optional)")}
${id("supportTicketId", "Support ticket ID (optional)")}
<button class="primary" type="submit">Preview</button>
</form>`, status);
}

/** Text as it was typed, line by line. */
const lines = (text: string) => html`<span class="body">${text}</span>`;
const termsOf = (coupon: CouponInput): [string, Html | string][] => [
  ["Benefit", benefitText(coupon.benefit)], ["Minimum spend", coupon.minimumSpend === 0 ? "None" : aud(coupon.minimumSpend)],
  ["Starts", formatDate(coupon.startsOn)], ["Ends", formatDate(coupon.endsOn)],
];

async function previewCoupon(c: Ctx) {
  const { db, now } = c.get("services");
  const form = await readForm(c);
  if (!isUuid(form.formId)) return showUnusable(c);
  const input = inputFrom(form);
  const problem = typeof input === "string" ? input : await problemWith(db, now(), input);
  if (typeof input === "string" || problem) return showForm(c, form, problem!, 400);
  return page(c, "Check the coupon", html`<p><a href="${area}">Coupons</a></p>
<h1>Check the coupon</h1>
<section class="panel">
${facts([
    ["Customer", customerText(input.customerId)], ...termsOf(input), ["Number of uses", String(input.usageLimit)],
    ["Budget", input.budget === null ? "None" : aud(input.budget)], ["Greatest cost", aud(greatestCost(input))],
    ["Checkout ID", input.checkoutId ? code(input.checkoutId) : "None"], ["Support ticket ID", input.supportTicketId ? code(input.supportTicketId) : "None"],
    ["Terms", lines(input.terms)], ["Reason", lines(input.reason)],
  ])}
<form class="actions" method="post" action="${area}">
${Object.entries(form).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}
<button class="primary" type="submit">Issue coupon</button>
<button type="submit" formaction="${area}/new">Change</button>
</form>
</section>`);
}

async function issueFromForm(c: Ctx) {
  const form = await readForm(c);
  const { subject } = signedIn(c);
  if (!isUuid(form.formId)) return c.get("services").couponsEnabled ? showUnusable(c) : showOff(c);
  const input = inputFrom(form);
  const result = typeof input === "string" ? { ok: false as const, code: input }
    : await issueCoupon(c.get("services"), subject, input, requestIdFor(form.formId, subject, input));
  // Asked first, so that a coupon this form already issued is still shown while coupons are off.
  if (!result.ok && !c.get("services").couponsEnabled) return showOff(c);
  if (!result.ok) return showForm(c, form, result.code, result.code === "coupon_supplier_unavailable" ? 409 : 400);
  return c.redirect(`${area}/${result.coupon.id}?done=created`, 303);
}

/** What the status means straight after a change. The change itself may not have gone as asked. */
const outcomes: Record<CouponStatus, Notice> = {
  Active: ["The coupon is active."], Inactive: ["The coupon is inactive."], Creating: ["The coupon is still being created. Check it with the supplier before giving another.", true],
  Unconfirmed: ["The supplier has not confirmed the coupon. Check it with the supplier before giving another.", true], Refused: ["The supplier refused the coupon.", true],
};
const outcomeOf = (done: string | undefined, status: CouponStatus): Notice | null =>
  (done === "created" && status === "Active" ? ["The coupon is issued."] : done === "created" || done === "changed" ? outcomes[status] : null);

/** What the supplier's answers are recorded as. Any other reason was written by staff. */
export const supplierReasons: Record<string, string> = {
  voucher_created: "Created by the supplier", voucher_found: "Found at the supplier", voucher_refused: "Refused by the supplier",
  voucher_unconfirmed: "Not confirmed by the supplier",
};
const useTones: Record<CouponUse["status"], string> = { Used: "good", Reserved: "wait", Released: "plain" };

/** What can be done with a coupon as it stands. Nothing about its money or dates ever changes. */
function actionsFor(c: Ctx, { id, status }: Coupon, reason: string) {
  const change = (action: string, label: string) => html`<form class="panel" method="post" action="${area}/${id}/${action}">
<div><label for="reason">Reason (no personal details)</label><textarea id="reason" name="reason" rows="3" maxlength="500" required>${reason}</textarea></div>
<button type="submit">${label}</button>
</form>`;
  if (status === "Active") return change("deactivate", "Deactivate");
  if (!canIssueCoupons(c) || status === "Refused") return "";
  return status === "Inactive" ? change("reactivate", "Reactivate")
    : html`<form method="post" action="${area}/${id}/check"><button class="primary" type="submit">Check with supplier</button></form>`;
}

async function showCoupon(c: Ctx, shown?: Notice, status: 200 | 400 | 409 = 200, reason = "") {
  const { db } = c.get("services");
  const coupon = await findCoupon(db, pathId(c, "id"));
  if (!coupon) throw requestFailed(404);
  const [events, { total, taken, uses }] = await Promise.all([couponEvents(db, coupon.id), couponUses(db, coupon.id)]);
  const message = shown ?? outcomeOf(c.req.query("done"), coupon.status);
  // Only those who can open a page get a link to it.
  const linked = (path: string, id: string | null) => (id === null ? "None" : isAgent(c) ? html`<a href="${path}/${id}">${code(id)}</a>` : code(id));
  return page(c, "Coupon", html`<p><a href="${area}">Coupons</a></p>
<div class="title"><h1>${coupon.code}</h1>${statusPill(coupon)}</div>
${message ? notice(message) : ""}
<section class="panel">
${facts([
    ...termsOf(coupon), ["Uses", String(taken)], ["Uses left", `${coupon.usesLeft} of ${coupon.usageLimit}`], ["Budget", coupon.budget === null ? "None" : aud(coupon.budget)],
    ["Customer", customerText(coupon.customerId)], ["Checkout ID", linked("/staff/bookings", coupon.checkoutId)],
    ["Support ticket ID", linked("/staff/support", coupon.supportTicketId)],
    ["Created by", events.find(({ action }) => action === "Created")?.actor ?? coupon.createdBy], ["Created", time(coupon.createdAt)],
    ["Terms", lines(coupon.terms)], ["Reason", lines(coupon.reason)],
  ])}
${canIssueCoupons(c) ? html`<a class="button" href="${area}/new?copy=${coupon.id}">Copy</a>` : ""}
</section>
${actionsFor(c, coupon, reason)}
<h2>Uses</h2>
${total > uses.length ? html`<p class="meta">Newest ${uses.length} of ${total}</p>` : ""}
${uses.length === 0 ? html`<p>Not used yet.</p>` : table(["Checkout", "Discount", "Status", "Updated"], uses.map((use) => [
    linked("/staff/bookings", use.checkoutId), aud(use.discount), pill(use.status, useTones[use.status]), time(use.updatedAt),
  ]))}
<section class="thread"><h2>History</h2>
${events.map(({ action, actor, reason, createdAt }) => html`<article><p class="meta">${action}, ${actor}, ${time(createdAt)}</p><p class="body">${
    Object.hasOwn(supplierReasons, reason) ? supplierReasons[reason] : reason}</p></article>`)}
</section>`, status);
}

const changeCoupon = (change: (c: Ctx, id: string, reason: string) => Promise<CouponResult>) => async (c: Ctx) => {
  const id = pathId(c, "id");
  const reason = await textField(c, "reason");
  const result = await change(c, id, reason);
  if (result.ok) return c.redirect(`${area}/${id}?done=changed`, 303);
  if (result.code === "coupons_off") return showOff(c);
  return showCoupon(c, [messageFor(result.code), true], result.code.startsWith("coupon_reason_") ? 400 : 409, reason);
};
const setStatus = (status: "Active" | "Inactive") =>
  changeCoupon((c, id, reason) => setCouponStatus(c.get("services"), signedIn(c).subject, id, status, reason));

export const couponPages = new Hono<AppEnv>()
  .get("/", showCoupons)
  .get("/new", whileOn(newCoupon))
  .post("/new", whileOn(async (c) => {
    const form = await readForm(c);
    return isUuid(form.formId) ? showForm(c, form) : showUnusable(c);
  }))
  .post("/preview", whileOn(previewCoupon))
  .post("/", issueFromForm)
  .get("/:id", (c) => showCoupon(c))
  .post("/:id/check", changeCoupon((c, id) => reconcileCoupon(c.get("services"), signedIn(c).subject, id)))
  .post("/:id/deactivate", setStatus("Inactive"))
  .post("/:id/reactivate", setStatus("Active"));
