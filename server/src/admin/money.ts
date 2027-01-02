import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
import { formatDate, time } from "../lib/dates.ts";
import { formatMoney } from "../lib/money.ts";
import { requestFailed } from "../lib/problem.ts";
import { addEntry, entryKinds, isEntryKind } from "../margin/ledger.ts";
import { currentMargins, isMarginKind, type MarginKind, marginKinds, mostPercent, pastMargins, setMargin } from "../margin/margins.ts";
import { type BookingMoney, bookingsIn, entriesIn, moneyMonths, openBookings, openStates, reportedIn, type State, states } from "../margin/report.ts";
import { type UsageKind, usageMonths } from "../margin/usage.ts";
import type { Environment } from "../search/capabilities.ts";
import { environments } from "../search/selling.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { cost, download, percent } from "./esim-layout.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { code, empty, facts, type Html, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none, numberIn, pageLinks, pageSize } from "./rewards.ts";

// What Nuitée owes, pays and charges us, and the margin that we ask it to add. Customers never see any of it.

const area = "/staff/money";
const environmentNames: Record<Environment, string> = { Sandbox: "Test", Production: "Live" };
const messages: Record<string, string> = {
  percentage_invalid: `Enter percentages from 0 to ${mostPercent}, with at most two decimals.`, margin_out_of_range: "The margin has to be within the approved range.", margin_changed: "Somebody else changed it. Check it, then try again.",
  evidence_invalid: "Enter who agreed to it and where that is written, of up to 500 characters.", reason_invalid: "Enter a reason of up to 500 characters.",
  currency_invalid: "Enter the three letters of the currency, such as EUR.", amount_invalid: "Enter an amount with at most two decimals. Start what was taken from us with a minus.", day_invalid: "Enter the day on the statement. It cannot be in the future.",
  statement_invalid: "Enter the number or name of the statement, of up to 200 characters.", note_invalid: "Enter a note of up to 500 characters.", note_missing: "Enter a note that says what was checked.",
  contested_invalid: "Only a charge can be contested, with a note that says why.", booking_missing: "Enter Nuitée's ID of the booking.", booking_unknown: "We have no booking with this ID.",
};
const notices: Record<string, Notice> = { saved: ["Saved."] };
const messageFor = (problem: string) => notice([messages[problem] ?? words(problem), true]);
const statusOf = (problem: string | undefined) => (problem === "margin_changed" ? 409 : problem ? 400 : 200);
const tones: Partial<Record<State, string>> = { Settled: "good", Checked: "good", Due: "wait", ...Object.fromEntries(openStates.map((state) => [state, "bad"])) };
const statePill = (state: State) => html`<span class="pill ${tones[state] ?? "plain"}">${states[state]}</span>`;

const monthNames = new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", month: "long", year: "numeric" });
const monthName = (month: string): string => monthNames.format(new Date(`${month}-01`));
const monthIn = (c: Ctx): string => {
  const month = c.req.param("month") ?? "";
  if (!/^2\d{3}-(0[1-9]|1[0-2])$/.test(month)) throw requestFailed(404);
  return month;
};
/** Without a choice, what we are connected to. */
const environmentIn = (c: Ctx): Environment => environments.find((one) => environmentNames[one].toLowerCase() === c.req.query("on")) ?? c.get("services").suppliers.environment;
const query = (c: Ctx) => `on=${environmentNames[environmentIn(c)].toLowerCase()}`;
const views = (c: Ctx, path: string) => html`<nav class="views" aria-label="Bookings">${environments.toReversed().map((one) =>
  html`<a href="${area}${path}?on=${environmentNames[one].toLowerCase()}"${one === environmentIn(c) ? html` aria-current="page"` : ""}>${environmentNames[one]}</a>`)}</nav>`;
const save = (c: Ctx, name: string, text: string) => {
  console.info(JSON.stringify({ message: "staff member downloaded supplier money", subject: signedIn(c).subject, file: name }));
  return download(environmentIn(c) === "Sandbox" ? `${name}-test` : name, text);
};
const commissionOf = ({ currency, commission, isWorkedOut }: BookingMoney) => (commission === null ? none : isWorkedOut ? html`${cost(currency, commission)} (worked out)` : cost(currency, commission));
const bookingTable = (c: Ctx, rows: readonly BookingMoney[]) => table(["Booked", "Nuitée booking ID", "Trip ends", "Price", "Commission", "Paid", "Refunded", ""], rows.map((one) => [
  formatDate(one.bookedOn), html`<a href="${area}/entries/new?booking=${encodeURIComponent(one.reference)}&${query(c)}">${code(one.reference)}</a>`, one.endsOn ? formatDate(one.endsOn) : none, cost(one.currency, one.total), commissionOf(one),
  one.settled === 0 ? none : cost(one.currency, one.settled), one.refunded ? cost(one.currency, one.refunded) : none, statePill(one.state)]));

/** How many searches for each booking Nuitée's public price list has as the most that is free, read on 2 January 2027. Our contract may say something else. */
const freeSearches: Partial<Record<UsageKind, number>> = { HotelSearch: 5000, FlightSearch: 1500 };
const usageNames: Record<UsageKind, string> = { HotelSearch: "Hotel searches", FlightSearch: "Flight searches", PlaceSearch: "Searches for a place", ExperienceSearch: "Searches for tours and activities" };

async function showMonths(c: Ctx) {
  const { db, now } = c.get("services");
  const environment = environmentIn(c);
  const shown = numberIn(c, "page") ?? 1;
  const [months, used, open] = await Promise.all([moneyMonths(db, environment, now(), (shown - 1) * pageSize, pageSize + 1), usageMonths(db, environment, LITEAPI, 18), openBookings(db, environment, now(), 0, 1)]);
  const saved = noticeIn(c, notices);
  return page(c, "Commission", html`<div class="title"><h1>Commission</h1>${months.length === 0 ? "" : html`<a class="button" href="${area}/download?${query(c)}">Download CSV</a>`}</div>
${saved ? notice(saved) : ""}
${views(c, "")}
<nav class="actions" aria-label="More"><a href="${area}/open?${query(c)}">To check${open.length > 0 ? " (open)" : ""}</a><a href="${area}/entries/new?${query(c)}">Add a payment or charge</a><a href="${area}/margins">Margin</a></nav>
${months.length === 0 ? empty("Nothing was booked yet.") : table(["Month (Sydney)", "Bookings", "Sold", "Commission", "Not stated", "Coupons and points", "Paid to us", "Charged to us", "Contested", "Left"], months.slice(0, pageSize).map((one) => [
    html`<a href="${area}/${one.month}?${query(c)}">${monthName(one.month)}</a>`, String(one.bookings), cost(one.currency, one.sold), cost(one.currency, one.commission), one.unknown === 0 ? none : String(one.unknown), cost(one.currency, one.vouchers),
    cost(one.currency, one.paid), cost(one.currency, one.charged), cost(one.currency, one.contested), cost(one.currency, one.net)]))}
${pageLinks((number) => `${area}?${query(c)}&page=${number}`, shown, months.length > pageSize)}
${used.length === 0 ? "" : html`<h2>Searches</h2>${table(["Month (UTC)", "", "Searches", "Refused as too many", "Bookings", "For each booking", ""], used.map(({ month, kind, count, refused, bookings }) => {
    const most = freeSearches[kind];
    const ratio = Math.round(count / Math.max(bookings, 1));
    return [monthName(month), usageNames[kind], String(count), String(refused), most ? String(bookings) : none, most ? String(ratio) : none, !most ? "" : ratio > most ? html`<span class="pill bad">Over ${most}</span>` : ratio > most * 0.8 ? html`<span class="pill wait">Near ${most}</span>` : ""];
  }))}`}`);
}

async function showMonth(c: Ctx) {
  const { db, now } = c.get("services");
  const [month, environment] = [monthIn(c), environmentIn(c)];
  const [shown, shownEntries] = [numberIn(c, "page") ?? 1, numberIn(c, "entries") ?? 1];
  const address = (bookingPage: number, entryPage: number) => `${area}/${month}?${query(c)}&page=${bookingPage}&entries=${entryPage}`;
  const [bookings, entries, reported, sums] = await Promise.all([bookingsIn(db, environment, now(), month, (shown - 1) * pageSize, pageSize + 1), entriesIn(db, environment, month, (shownEntries - 1) * pageSize, pageSize + 1), reportedIn(db, environment, month), moneyMonths(db, environment, now())]);
  const ours = sums.filter((one) => one.month === month);
  return page(c, `Commission, ${monthName(month)}`, html`<p><a href="${area}?${query(c)}">Commission</a></p>
<div class="title"><h1>${monthName(month)}</h1>${bookings.length + entries.length === 0 ? "" : html`<a class="button" href="${area}/${month}/download?${query(c)}">Download CSV</a>`}</div>
${views(c, `/${month}`)}
<section class="panel">${facts([...ours.map(({ currency, commission }): [string, Html | string] => [`Commission in ${currency}`, cost(currency, commission)]), ["Nuitée's own report, in our account's currency", reported ? `${formatMoney(reported.amount)} (${reported.days} days)` : none]])}</section>
<h2>Bookings</h2>
${bookings.length === 0 ? empty("Nothing was booked in this month.") : bookingTable(c, bookings.slice(0, pageSize))}
${pageLinks((number) => address(number, shownEntries), shown, bookings.length > pageSize)}
<h2>Payments and charges</h2>
${entries.length === 0 ? empty("None were added for this month.") : table(["Date", "", "Nuitée booking ID", "Amount", "Statement", "Note", "Who"], entries.slice(0, pageSize).map((one) => [
    formatDate(one.bookedOn), one.isContested ? html`${entryKinds[one.kind]} <span class="pill wait">Contested</span>` : entryKinds[one.kind], one.reference === null ? none : code(one.reference), one.kind === "Checked" ? none : cost(one.currency, one.amount),
    one.statement, one.note ?? none, `${one.createdBy}, ${time(one.createdAt)}`]))}
${pageLinks((number) => address(shown, number), shownEntries, entries.length > pageSize)}`);
}

async function showOpen(c: Ctx) {
  const { db, now } = c.get("services");
  const shown = numberIn(c, "page") ?? 1;
  const open = await openBookings(db, environmentIn(c), now(), (shown - 1) * pageSize, pageSize + 1);
  return page(c, "Commission to check", html`<p><a href="${area}?${query(c)}">Commission</a></p>
<h1>To check</h1>
${views(c, "/open")}
${open.length === 0 ? empty("Nothing to check.") : bookingTable(c, open.slice(0, pageSize))}
${pageLinks((number) => `${area}/open?${query(c)}&page=${number}`, shown, open.length > pageSize)}`);
}

const entryFields = ["form", "kind", "booking", "currency", "amount", "bookedOn", "statement", "isContested", "note"] as const;
type EntryForm = Partial<Record<(typeof entryFields)[number], string>>;
async function showEntry(c: Ctx, problem?: string, typed: EntryForm = {}) {
  const input = (name: keyof EntryForm, label: string, attributes: Html | string = "") => html`<label for="${name}">${label}</label><input id="${name}" name="${name}" value="${typed[name] ?? ""}" autocomplete="off" ${attributes}>`;
  return page(c, "Payment or charge", html`<p><a href="${area}?${query(c)}">Commission</a></p>
<h1>Payment or charge, ${environmentNames[environmentIn(c)].toLowerCase()}</h1>
${problem ? messageFor(problem) : ""}
<form class="panel" method="post" action="${area}/entries/new?${query(c)}"><input type="hidden" name="form" value="${typed.form ?? crypto.randomUUID()}">
<label for="kind">What</label><select id="kind" name="kind" required>${Object.entries(entryKinds).map(([value, name]) => html`<option value="${value}"${typed.kind === value ? html` selected` : ""}>${name}</option>`)}</select>
${input("booking", "Nuitée booking ID", html`maxlength="255" spellcheck="false"`)}
${input("currency", "Currency", html`maxlength="3" required`)}
${input("amount", "Amount, with a minus for a charge", html`maxlength="12" inputmode="text"`)}
${input("bookedOn", "Date on the statement", html`type="date" required`)}
${input("statement", "Statement", html`maxlength="200" required`)}
<label class="choice"><input type="checkbox" name="isContested" value="yes"${typed.isContested === "yes" ? html` checked` : ""}> We contest this charge</label>
${input("note", "Note (no personal details)", html`maxlength="500"`)}
<button class="primary" type="submit">Save</button></form>`, statusOf(problem));
}
async function saveEntry(c: Ctx) {
  const form = await readForm(c, entryFields);
  if (!isEntryKind(form.kind)) throw requestFailed(400);
  const { subject } = signedIn(c);
  const environment = environmentIn(c);
  const typed = form.amount.replace("−", "-");
  const input = {
    environment, kind: form.kind, booking: form.booking, currency: form.currency.toUpperCase(), amount: /^-?\d{1,7}(\.\d{1,2})?$/.test(typed) ? Number(typed) : Number.NaN, bookedOn: form.bookedOn, statement: form.statement,
    isContested: form.isContested === "yes", note: form.note,
  };
  const problem = await addEntry(c.get("services"), input, requestIdFor(form.form, subject, input), subject);
  if (problem) return showEntry(c, problem, form);
  console.info(JSON.stringify({ message: "supplier payment or charge added", subject, environment, kind: form.kind }));
  return c.redirect(`${area}?${query(c)}&done=saved`, 303);
}

const rangeText = (one: { lowest: number | null; highest: number | null }) => (one.lowest === null ? none : `${percent(one.lowest)} to ${percent(one.highest)}`);
async function showMargins(c: Ctx) {
  const { db } = c.get("services");
  const [current, past] = await Promise.all([currentMargins(db), pastMargins(db, 50)]);
  const saved = noticeIn(c, notices);
  return page(c, "Margin", html`<p><a href="${area}">Commission</a></p>
<h1>Margin</h1>
${saved ? notice(saved) : ""}
${environments.toReversed().map((environment) => html`<h2>${environmentNames[environment]}</h2>${table(["", "Margin", "Approved range", "Approved by", ""], (Object.keys(marginKinds) as MarginKind[]).map((kind) => {
    const one = current.find((margin) => margin.environment === environment && margin.kind === kind);
    return [marginKinds[kind], one?.percentage == null ? "As our account is set" : percent(one.percentage), one ? rangeText(one) : none, one?.evidence ?? none, html`<a href="${area}/margins/${environment.toLowerCase()}/${kind}">Change</a>`];
  }))}`)}
<h2>Changes</h2>
${past.length === 0 ? empty("Nothing was changed yet.") : table(["What", "Where", "Margin", "Range", "Reason", "When", "Who"], past.map((one) => [marginKinds[one.kind], environmentNames[one.environment], percent(one.percentage), rangeText(one), one.reason, time(one.createdAt), one.createdBy]))}`);
}

const marginTarget = (c: Ctx) => {
  const [environment, kind] = [environments.find((one) => one.toLowerCase() === c.req.param("environment")), c.req.param("kind") ?? ""];
  if (!environment || !isMarginKind(kind)) throw requestFailed(404);
  return { environment, kind };
};
const marginFields = ["form", "seen", "to", "lowest", "highest", "percentage", "evidence", "reason"] as const;
async function showMargin(c: Ctx, problem?: string, typed: Partial<Record<(typeof marginFields)[number], string>> = {}) {
  const { environment, kind } = marginTarget(c);
  const one = (await currentMargins(c.get("services").db)).find((margin) => margin.environment === environment && margin.kind === kind);
  const title = `${marginKinds[kind]}, ${environmentNames[environment].toLowerCase()}`;
  const seen = html`<input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="seen" value="${one?.id ?? 0}">`;
  const field = (name: "lowest" | "highest" | "percentage", label: string) => html`<label for="${name}">${label}</label><input id="${name}" name="${name}" value="${typed[name] ?? one?.[name] ?? ""}" inputmode="decimal" maxlength="5" autocomplete="off" required>`;
  const proof = (id: string) => html`<label for="evidence-${id}">Who agreed to it, and where that is written</label><input id="evidence-${id}" name="evidence" value="${typed.evidence ?? ""}" maxlength="500" autocomplete="off" required>
<label for="reason-${id}">Reason</label><input id="reason-${id}" name="reason" value="${typed.reason ?? ""}" maxlength="500" autocomplete="off" required>`;
  return page(c, title, html`<p><a href="${area}/margins">Margin</a></p>
<h1>${title}</h1>
${problem ? messageFor(problem) : ""}
<form class="panel" method="post">${seen}<input type="hidden" name="to" value="set">
${field("lowest", "Lowest approved (%)")}${field("highest", "Highest approved (%)")}${field("percentage", "Margin (%)")}${proof("set")}
<button class="primary" type="submit">Save</button></form>
${one?.percentage == null ? "" : html`<details><summary>Leave it to our account</summary><form class="panel" method="post">${seen}<input type="hidden" name="to" value="account">${proof("account")}<button class="primary" type="submit">Save</button></form></details>`}`, statusOf(problem));
}
async function saveMargin(c: Ctx) {
  const { environment, kind } = marginTarget(c);
  const form = await readForm(c, marginFields);
  if (!["set", "account"].includes(form.to) || !/^\d{1,15}$/.test(form.seen)) throw requestFailed(400);
  const percentIn = (value: string) => (/^\d{1,2}([.,]\d{1,2})?$/.test(value) ? Number(value.replace(",", ".")) : Number.NaN);
  const range = form.to === "account" ? null : { lowest: percentIn(form.lowest), highest: percentIn(form.highest), percentage: percentIn(form.percentage) };
  const { subject } = signedIn(c);
  const problem = await setMargin(c.get("services"), { environment, kind, range, evidence: form.evidence, reason: form.reason, seen: Number(form.seen) }, requestIdFor(form.form, subject, [environment, kind, form]), subject);
  if (problem) return showMargin(c, problem, form);
  console.info(JSON.stringify({ message: "supplier margin changed", subject, environment, kind, percentage: range?.percentage ?? null }));
  return c.redirect(`${area}/margins?done=saved`, 303);
}

/** As a number, so that a spreadsheet can add up charges too. */
const fixed = (amount: number | null): string | number => (amount === null ? "" : Number(formatMoney(amount)));
const bookingHeadings = ["Entry", "Date (Sydney)", "Nuitée booking ID", "Trip ends", "Currency", "Price", "Base", "Taxes", "Fees", "Commission", "Worked out by us", "Ticketing fee", "Merchant fee", "Seat and bag fee", "Processing fee (currency not stated)", "Coupons and points", "Goodwill", "Cancellation fee", "Refunded", "Paid to us", "State", "Statement", "Note"];
export const moneyPages = new Hono<AppEnv>()
  .get("/", showMonths)
  .get("/download", async (c) => {
    const { db, now } = c.get("services");
    return save(c, "commission", csv(["Month (Sydney)", "Currency", "Bookings", "Sold", "Commission", "Not stated", "Coupons and points", "Paid to us", "Charged to us", "Contested", "Left"], (await moneyMonths(db, environmentIn(c), now())).map((one) => [
      one.month, one.currency, one.bookings, fixed(one.sold), fixed(one.commission), one.unknown, fixed(one.vouchers), fixed(one.paid), fixed(one.charged), fixed(one.contested), fixed(one.net)])));
  })
  .get("/open", showOpen)
  .get("/entries/new", (c: Context<AppEnv>) => showEntry(c, undefined, { booking: c.req.query("booking") ?? "" }))
  .post("/entries/new", (c: Context<AppEnv>) => saveEntry(c))
  .get("/margins", showMargins)
  .get("/margins/:environment/:kind", (c: Context<AppEnv>) => showMargin(c))
  .post("/margins/:environment/:kind", (c: Context<AppEnv>) => saveMargin(c))
  .get("/:month", showMonth)
  .get("/:month/download", async (c) => {
    const { db, now } = c.get("services");
    const month = monthIn(c);
    const [bookings, entries] = [await bookingsIn(db, environmentIn(c), now(), month), await entriesIn(db, environmentIn(c), month)];
    return save(c, `commission-${month}`, csv(bookingHeadings, [
      ...bookings.map((one) => [one.product, one.bookedOn, one.reference, one.endsOn ?? "", one.currency, fixed(one.total), fixed(one.base), fixed(one.taxes), fixed(one.fees), fixed(one.commission), one.isWorkedOut ? "Yes" : "", fixed(one.ticketingFee), fixed(one.merchantFee),
        fixed(one.ancillaryFee), fixed(one.processingFee), fixed(one.voucher), fixed(one.goodwill), fixed(one.cancellationFee), fixed(one.refunded), fixed(one.settled), states[one.state], "", ""]),
      ...entries.map((one) => [entryKinds[one.kind], one.bookedOn, one.reference ?? "", "", one.currency, ...Array<string>(13).fill(""), "", fixed(one.amount), one.isContested ? "Contested" : "", one.statement, one.note ?? ""]),
    ]));
  });
