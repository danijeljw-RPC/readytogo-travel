import { Hono } from "hono";
import { html } from "hono/html";
import {
  type BalanceCheck, checkBalance, type FundSettings, fundSettings, fundsNow, lastBalanceCheck, readBalance, replenishments, saveFundSettings, saveReplenishment, validations,
} from "../esim/funds.ts";
import { accountOf } from "../esim/imports.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { isCurrency } from "../lib/currencies.ts";
import { isDate, time } from "../lib/dates.ts";
import { isUuid } from "../lib/ids.ts";
import { requestFailed } from "../lib/problem.ts";
import { SupplierError } from "../suppliers/http.ts";
import { amounts, cost } from "./esim-layout.ts";
import { amountOf, readForm, requestIdFor } from "./forms.ts";
import { canPublishEsims, empty, facts, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";

// Where staff see what we have at eSIM Go, stop all buying, and write down what they paid in. The role to look is checked where these pages are mounted, the one to change here.

const area = "/staff/esims/funds";
const shown = 20;
const messages: Record<string, string> = {
  not_connected: "eSIM Go is not connected.", currency_invalid: "Enter a currency code of three letters, such as USD.", expected_invalid: "Enter the balance that the portal shows, above 0.", low_invalid: "Enter an amount above 0, or nothing.",
  reason_invalid: "Enter a reason of up to 500 characters.", amount_invalid: "Enter an amount with up to two decimals.", date_invalid: "Enter the day it was paid, not later than today.", reference_invalid: "Enter a reference of up to 200 characters.",
  supplier_failed: "eSIM Go did not answer. Try again.", supplier_unauthorised: "eSIM Go refused the key.",
};
const notices: Record<string, Notice> = { checked: ["The balance matches."], saved: ["Saved."], read: ["The balance was read."] };
const problems: Record<string, string> = {
  stopped: "Buying was stopped", prices_unchecked: "Prices not checked", balance_unchecked: "Balance not checked", organisation_changed: "The organisation or its currency has changed", balance_missing: "No balance in the answer",
  supplier_unavailable: "eSIM Go did not answer", supplier_unauthorised: "eSIM Go refused the key", supplier_conflict: "eSIM Go was busy", supplier_rejected: "eSIM Go refused the request", supplier_notfound: "eSIM Go refused the request", answer_unexpected: "The answer did not fit the order",
  cost_strange: "The cost changed too much", cost_not_comparable: "No exchange rate for the cost", cost_too_high: "The margin is too low", not_orderable: "eSIM Go would not deliver it",
};
const problemText = (problem: string) => problems[problem] ?? words(problem);

const checkFacts = (check: BalanceCheck) => facts([
  ["Portal", cost(check.currency, check.expected)], ["Supplier's answer", check.answered === null ? none : amounts.format(check.answered)], ["Unit", check.unit === null ? none : check.unit === "Major" ? check.currency : `1/100 ${check.currency}`],
  ["Checked by", check.createdBy], ["Checked", time(check.createdAt)],
]);
const settingsText = ({ isStopped, lowBalance, countsTestCredit }: FundSettings) => [
  isStopped ? "Buying stopped" : "Buying on", lowBalance === null ? "No alert" : `Alert below ${amounts.format(lowBalance)}`, countsTestCredit ? "Test credit counts" : "Test credit does not count",
].join(", ");

async function showFunds(c: Ctx, problem?: string, status: 200 | 400 | 409 = 200) {
  const { db, now, esims } = c.get("services");
  const accountId = await accountOf(db, esims, now());
  const [check, funds, settings, paid, asked] = [await lastBalanceCheck(db, accountId), await fundsNow(db, accountId), await fundSettings(db, accountId, shown), await replenishments(db, accountId, shown), await validations(db, accountId, shown)];
  const current = settings[0];
  const currency = funds.reading?.currency ?? check?.currency ?? "USD";
  const isLow = funds.left !== null && funds.left < (current?.lowBalance ?? 0);
  const saved = noticeIn(c, notices);
  const canChange = canPublishEsims(c);
  const form = crypto.randomUUID();
  return page(c, "eSIM Go balance", html`<p><a href="/staff/esims">eSIM imports</a></p>
<h1>eSIM Go balance</h1>
${problem ? notice([messages[problem] ?? words(problem), true]) : saved ? notice(saved) : ""}
${esims.client ? "" : notice([messages.not_connected!, true])}
<section class="panel"><div class="title"><h2>Balance</h2>${current?.isStopped ? pill("Buying stopped", "bad") : isLow ? pill("Low", "bad") : funds.left === null ? pill("Not known", "plain") : pill("Enough", "good")}</div>
${facts([
    ["Available", cost(currency, funds.left)], ["Balance", cost(currency, funds.reading?.balance ?? null)], ["Of it test credit", cost(currency, funds.reading?.testCredit ?? null)], ["Held for orders", cost(currency, funds.held)],
    ["Read", funds.reading ? time(funds.reading.createdAt) : none], ...(funds.failure ? [["Last try", `${problemText(funds.failure.failure)}, ${time(funds.failure.createdAt)}`] as [string, string]] : []),
  ])}
${canChange && esims.client && check?.unit ? html`<form method="post" action="${area}/reading"><button type="submit">Read the balance</button></form>` : ""}</section>
<section class="panel"><div class="title"><h2>Portal</h2>${pill(check?.unit ? "Match" : check ? "Do not match" : "Not checked", check?.unit ? "good" : "bad")}</div>
${check ? checkFacts(check) : ""}
${canChange && esims.client ? html`<details${check?.unit ? "" : html` open`}><summary>Check the balance</summary><form method="post" action="${area}/check">
<label for="check-currency">Currency</label><input id="check-currency" name="currency" maxlength="3" value="${currency}" autocomplete="off" required>
<label for="expected">Balance in the portal</label><input id="expected" name="expected" inputmode="decimal" maxlength="20" autocomplete="off" required>
<button type="submit">Check</button></form></details>` : ""}</section>
<section class="panel"><h2>Settings</h2>
${canChange ? html`<form method="post" action="${area}/settings"><input type="hidden" name="form" value="${form}">
<fieldset><legend>Buying from eSIM Go</legend><label class="choice"><input type="radio" name="buying" value="on"${current?.isStopped ? "" : html` checked`}> On</label><label class="choice"><input type="radio" name="buying" value="stopped"${current?.isStopped ? html` checked` : ""}> Stopped</label></fieldset>
<label for="low">Alert below (${currency})</label><input id="low" name="low" inputmode="decimal" maxlength="20" value="${current?.lowBalance ?? ""}" autocomplete="off">
<label class="choice"><input type="checkbox" name="testCredit" value="yes"${current?.countsTestCredit ? html` checked` : ""}> Count test credit</label>
<label for="settings-reason">Reason</label><input id="settings-reason" name="reason" maxlength="500" required>
<button class="primary" type="submit">Save</button></form>` : ""}
${settings.length === 0 ? "" : table(["Setting", "Reason", "When", "Who"], settings.map((one) => [settingsText(one), one.reason, time(one.createdAt), one.createdBy]))}</section>
<section class="panel"><h2>Paid in</h2>
${canChange ? html`<details><summary>Add a payment</summary><form method="post" action="${area}/payments"><input type="hidden" name="form" value="${form}">
<label for="pay-currency">Currency</label><input id="pay-currency" name="currency" maxlength="3" value="${currency}" autocomplete="off" required>
<label for="amount">Amount</label><input id="amount" name="amount" maxlength="20" autocomplete="off" required>
<label for="paidOn">Paid on</label><input id="paidOn" name="paidOn" type="date" required>
<label for="reference">Reference</label><input id="reference" name="reference" maxlength="200" autocomplete="off" required>
<label for="pay-reason">Reason</label><input id="pay-reason" name="reason" maxlength="500" required>
<button class="primary" type="submit">Save</button></form></details>` : ""}
${paid.length === 0 ? empty("No payments yet.") : table(["Paid on", "Amount", "Reference", "Reason", "Added", "Who"], paid.map((one) => [one.paidOn, cost(one.currency, one.amount), one.reference, one.reason, time(one.createdAt), one.createdBy]))}</section>
<h2>Orders checked with eSIM Go</h2>
${asked.length === 0 ? empty("No orders yet.") : table(["When", "Before", "Result", "Cost", "Order"], asked.map((one) => [
    time(one.createdAt), one.purpose, one.problem ? pill(problemText(one.problem), "bad") : pill("Can be delivered", "good"), cost(one.currency, one.cost), one.orderReference ?? none]))}`, status);
}

/** Runs a question to the supplier and shows why it could not be answered. */
async function asking(c: Ctx, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return showFunds(c, error.kind === "Unauthorised" ? "supplier_unauthorised" : "supplier_failed", 409);
  }
}
const isReason = (reason: string) => reason.length > 0 && reason.length <= 500;
const publishersOnly = (c: Ctx) => { if (!canPublishEsims(c)) throw requestFailed(403); };

async function checkFromForm(c: Ctx) {
  const typed = await readForm(c, ["currency", "expected"]);
  const currency = typed.currency.toUpperCase();
  const expected = amountOf(typed.expected);
  const problem = !isCurrency(currency) ? "currency_invalid" : !(expected > 0) ? "expected_invalid" : null;
  if (problem) return showFunds(c, problem, 400);
  return asking(c, async () => {
    const services = c.get("services");
    const check = await checkBalance(services, signedIn(c).subject, { currency, expected });
    if (check === "not_connected") return showFunds(c, check, 409);
    if (check.unit) await readBalance(services, true);
    return c.redirect(check.unit ? `${area}?done=checked` : area, 303);
  });
}
async function saveSettings(c: Ctx) {
  const typed = await readForm(c, ["form", "buying", "low", "testCredit", "reason"]);
  const lowBalance = typed.low === "" ? null : amountOf(typed.low);
  if (!isUuid(typed.form) || !["on", "stopped"].includes(typed.buying)) throw requestFailed(400);
  const problem = lowBalance !== null && !(lowBalance > 0) ? "low_invalid" : !isReason(typed.reason) ? "reason_invalid" : null;
  if (problem) return showFunds(c, problem, 400);
  const { db, now, esims } = c.get("services");
  const { subject } = signedIn(c);
  const input = { isStopped: typed.buying === "stopped", lowBalance, countsTestCredit: typed.testCredit === "yes", reason: typed.reason };
  await saveFundSettings(db, await accountOf(db, esims, now()), requestIdFor(typed.form, subject, input), input, subject, now());
  return c.redirect(`${area}?done=saved`, 303);
}
async function savePayment(c: Ctx) {
  const typed = await readForm(c, ["form", "currency", "amount", "paidOn", "reference", "reason"]);
  const currency = typed.currency.toUpperCase();
  const amount = typed.amount.startsWith("-") ? -amountOf(typed.amount.slice(1)) : amountOf(typed.amount);
  if (!isUuid(typed.form)) throw requestFailed(400);
  const { db, now, esims } = c.get("services");
  const at = now();
  // It may already be tomorrow where staff are.
  const latest = new Date(at.getTime() + 14 * 60 * 60_000).toISOString().slice(0, 10);
  const problem = !isCurrency(currency) ? "currency_invalid" : Number.isNaN(amount) || amount === 0 ? "amount_invalid" : !isDate(typed.paidOn) || typed.paidOn > latest ? "date_invalid"
    : typed.reference === "" || typed.reference.length > 200 ? "reference_invalid" : !isReason(typed.reason) ? "reason_invalid" : null;
  if (problem) return showFunds(c, problem, 400);
  const { subject } = signedIn(c);
  const input = { currency, amount, paidOn: typed.paidOn, reference: typed.reference, reason: typed.reason };
  await saveReplenishment(db, await accountOf(db, esims, at), requestIdFor(typed.form, subject, input), input, subject, at);
  return c.redirect(`${area}?done=saved`, 303);
}

export const esimFundPages = new Hono<AppEnv>()
  .get("/", (c) => showFunds(c))
  .post("/check", (c) => { publishersOnly(c); return checkFromForm(c); })
  .post("/reading", (c) => { publishersOnly(c); return asking(c, async () => { await readBalance(c.get("services"), true); return c.redirect(`${area}?done=read`, 303); }); })
  .post("/settings", (c) => { publishersOnly(c); return saveSettings(c); })
  .post("/payments", (c) => { publishersOnly(c); return savePayment(c); });
