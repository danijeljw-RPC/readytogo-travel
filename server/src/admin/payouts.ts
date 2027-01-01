import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, pathId, type Services, signedIn } from "../lib/api.ts";
import { formatDate, isDate, time } from "../lib/dates.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { requestFailed } from "../lib/problem.ts";
import { addPoints } from "../rewards/exact.ts";
import { type Balance, balanceOf, goingBack } from "../rewards/ledger.ts";
import type { Recipient } from "../rewards/payout-recipient.ts";
import { channels } from "../rewards/payout-settings.ts";
import {
  addUp, approve, claim, correctPaid, endedStatuses, markUnclear, openStatuses, payoutReport, type PayoutStatus, readReference, recordFailed, recordPaid, reject, type ReportSum, revealRecipient, settlementProblem, type StaffResult, takeOver,
} from "../rewards/payouts.ts";
import { textProblem } from "../rewards/settings.ts";
import {
  bookingNames, cancelledBookings, countPayouts, findPayouts, findStaffPayout, isReferenceUsed, isStepTaken, type ListedPayout, listPayouts, payoutHistory, type StaffPayout, type StaffPayoutEvent,
} from "../rewards/staff.ts";
import { amountOf, requestIdFor, textField } from "./forms.ts";
import { code, empty, facts, type Html, isAgent, isRewardsManager, lines, type Notice, notice, page, pill, table, words } from "./layout.ts";
import { aud, changePages, type Facts, type Form, inputField, messages, none, numberIn, pageLinks, pageSize, pointsText, reasonField, signedText, written } from "./rewards.ts";

// Where staff see who gets a payout, and record what became of it after they paid outside this system. The role is checked where these pages are mounted.

const area = "/staff/payouts";
const statuses = [...openStatuses, ...endedStatuses];
const tones: Record<PayoutStatus, string> = { Requested: "wait", Approved: "wait", Paying: "wait", Paid: "good", Cancelled: "plain", Rejected: "plain", Failed: "bad" };
const statusPills = (status: PayoutStatus, isUnclear: boolean) => html`<div class="pills">${pill(status, tones[status])}${isUnclear ? pill("Unclear", "bad") : ""}</div>`;

const finder = (query = "") => html`<form class="lookup" method="post" action="${area}/find" role="search">
<label for="query">Payout ID or payment reference</label>
<div><input id="query" name="query" value="${query}" maxlength="200" autocomplete="off" spellcheck="false"><button class="primary" type="submit">Find</button></div>
</form>`;
const ageOf = (since: Date, now: Date): string => {
  const days = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 86_400_000));
  return days === 1 ? "1 day" : `${days} days`;
};
/** With how long each has been open, unless the list has ended ones. */
const payoutTable = (payouts: ListedPayout[], haveEnded: boolean, now: Date) => table(
  ["Requested", "Customer's email", "Channel", "Amount", "Status", "Claimed by", haveEnded ? "Ended" : "Open for"],
  payouts.map(({ id, requestedAt, email, channel, amount, status, claimedBy, endedAt, isUnclear }) => [
    html`<a href="${area}/${id}">${time(requestedAt)}</a>`, code(email ?? "None"), channel, aud(amount), statusPills(status, isUnclear), claimedBy ?? none, !haveEnded ? ageOf(requestedAt, now) : endedAt ? time(endedAt) : none,
  ]));

async function showQueue(c: Ctx) {
  const { db, now } = c.get("services");
  const asked = c.req.query("status") ?? "requested";
  const status = statuses.find((name) => name.toLowerCase() === asked);
  if (!status) throw requestFailed(404);
  const shown = numberIn(c, "page") ?? 1;
  const [counts, payouts] = await Promise.all([countPayouts(db), listPayouts(db, status, (shown - 1) * pageSize, pageSize + 1)]);
  const views = (label: string, some: readonly PayoutStatus[]) => html`<nav class="views" aria-label="${label}">${some.map((name) =>
    html`<a href="${area}?status=${name.toLowerCase()}"${name === status ? html` aria-current="page"` : ""}>${name} (${counts.get(name) ?? 0})</a>`)}</nav>`;
  return page(c, "Payouts", html`<div class="title"><h1>Payouts</h1><a class="button" href="${area}/report">Report</a></div>
${finder()}
${views("Open", openStatuses)}
${views("Ended", endedStatuses)}
${payouts.length === 0 ? empty("No payouts.") : payoutTable(payouts.slice(0, pageSize), endedStatuses.includes(status), now())}
${pageLinks((number) => `${area}?status=${asked}&page=${number}`, shown, payouts.length > pageSize)}`);
}

async function showReport(c: Ctx) {
  const { db, now } = c.get("services");
  const at = now();
  const [channelName, statusName, from, to] = ["channel", "status", "from", "to"].map((name) => c.req.query(name) ?? "") as [string, string, string, string];
  const channel = channels.find((name) => name === channelName) ?? null;
  const status = statuses.find((name) => name === statusName) ?? null;
  if ((channelName && !channel) || (statusName && !status)) throw requestFailed(404);
  const problem = [from, to].some((day) => day && !isDate(day)) ? "Enter both dates as days, or leave them empty." : from && to && to < from ? "The last day is before the first." : null;
  const [{ lines: found }, { held }] = await Promise.all([
    problem ? { lines: [] } : payoutReport(db, { channel, status, from: from || null, to: to || null }), payoutReport(db, { channel: null, status: null, from: null, to: null })]);
  const select = (name: string, label: string, options: readonly string[], chosen: string | null) => html`<div><label for="${name}">${label}</label><select id="${name}" name="${name}"><option value="">All</option>${
    options.map((option) => html`<option value="${option}"${option === chosen ? html` selected` : ""}>${option}</option>`)}</select></div>`;
  const sums = ({ count, points, fee, amount }: ReportSum) => [pointsText(count), pointsText(points), aud(fee), aud(amount)];
  const part = (title: string, some: typeof found) => (some.length === 0 ? "" : html`<h2>${title}</h2>
${table(["Channel", "Status", "Payouts", "Points", "Fees", "Amount"], [...some.map((line) => [line.channel, line.status, ...sums(line)]), ["Total", none, ...sums(addUp(some))]])}`);
  const [payouts, points, fees, amount] = sums(held) as [string, string, string, string];
  return page(c, "Payout report", html`<p><a href="${area}">Payouts</a></p>
<h1>Report</h1>
${problem ? notice([problem, true]) : ""}
<form class="panel grid" method="get" action="${area}/report">
${select("channel", "Channel", channels, channel)}
${select("status", "Status", statuses, status)}
${inputField({ from }, "from", "From", html`type="date"`)}
${inputField({ to }, "to", "To", html`type="date"`)}
<button class="primary" type="submit">Show</button>
</form>
${part("By date paid", found.filter((line) => line.status === "Paid"))}
${part("By date requested", found.filter((line) => line.status !== "Paid"))}
${found.length === 0 && !problem ? empty("No payouts.") : ""}
<section class="panel"><h2>Held now, all channels</h2>
${facts([["Payouts", payouts], ["Points", points], ["Fees", fees], ["Amount", amount], ["As at", time(at)]])}</section>`, problem ? 400 : 200);
}

/** Sent as a form, so that a reference never becomes part of an address. */
async function findPayout(c: Ctx) {
  const query = await textField(c, "query");
  const payouts = await findPayouts(c.get("services").db, query);
  if (payouts.length === 1) return c.redirect(`${area}/${payouts[0]!.id}`, 303);
  return page(c, "Payouts", html`<p><a href="${area}">Payouts</a></p>
<h1>Payouts</h1>
${finder(query)}
${payouts.length === 0 ? empty("No payout matches.") : payoutTable(payouts, true, c.get("services").now())}`);
}

type Step = "approve" | "claim" | "reject" | "paid" | "unclear" | "failed" | "take-over" | "correct";
const steps: Record<Step, { name: string; from: PayoutStatus[] }> = {
  "approve": { name: "Approve", from: ["Requested"] }, "claim": { name: "Claim for payment", from: ["Approved"] }, "reject": { name: "Reject", from: ["Requested", "Approved"] },
  "paid": { name: "Record as paid", from: ["Paying"] }, "unclear": { name: "Mark as unclear", from: ["Paying"] }, "failed": { name: "Record as failed", from: ["Paying"] },
  "take-over": { name: "Take over", from: ["Paying"] }, "correct": { name: "Correct to not paid", from: ["Paid"] },
};
interface Found { payout: StaffPayout; balance: Balance; /** Points of cancelled bookings that are still in the balance. */ going: number }
const find = async (c: Ctx): Promise<Found> => {
  const { db } = c.get("services");
  const payout = await findStaffPayout(db, pathId(c, "id"));
  if (!payout) throw requestFailed(404);
  const [balance, going] = await Promise.all([balanceOf(db, payout.customerId), goingBack(db, payout.customerId)]);
  return { payout, balance, going };
};
/** What a request found, read once for all the parts of its form. */
const foundFor = new WeakMap<Ctx, Found>();
const isBelowZero = ({ balance, going }: Found): boolean => addPoints(balance.available, -going) < 0;
/** Why this person cannot take a step as things stand, by the rules of the payout functions, or null when they can. */
const whyNot = (step: Step, found: Found, me: string): string | null => {
  const { subject, status, claimedBy, unclearAt } = found.payout;
  if (subject === me) return "payout_own";
  if (!steps[step].from.includes(status)) return "payout_status_changed";
  if (step === "take-over") return claimedBy === me ? "payout_claimed_by_you" : null;
  if (status === "Paying" && claimedBy !== me) return "payout_claimed_by_other";
  if ((step === "approve" || step === "claim") && isBelowZero(found)) return "payout_balance_below_zero";
  return step === "unclear" && unclearAt ? "payout_already_unclear" : null;
};

/** The end of its ID, which is random, by which staff tell their tabs apart. */
const shortId = (c: Ctx): string => pathId(c, "id").slice(-8);
const payoutPath = (c: Ctx): string => `${area}/${pathId(c, "id")}`;
const pillsOf = ({ status, unclearAt }: StaffPayout) => statusPills(status, status === "Paying" && unclearAt !== null);
/** Whoever pays it now may not know what was sent before. */
const mayBePaid = ({ status, unclearAt, isTakenOver }: StaffPayout): boolean => status === "Paying" && (unclearAt !== null || isTakenOver);
const paidWarning = notice(["A payment may already have been made", true]);
const history = (events: StaffPayoutEvent[]) => html`<section class="thread"><h2>History</h2>
${events.map(({ action, actor, reason, reference, paidOn, createdAt }) => html`<article><p class="meta">${words(action)}, ${actor}, ${time(createdAt)}</p>${reference && paidOn ? facts([["Payment reference", code(reference)], ["Date paid", formatDate(paidOn)]]) : ""}${reason ? html`<p class="body">${reason}</p>` : ""}</article>`)}
</section>`;

const balanceFacts = ({ balance, going }: Found): Facts => [
  ["Available", pointsText(balance.available)], ...(going === 0 ? [] : [["Cancelled bookings", signedText(-going)], ["Available after cancelled bookings", pointsText(addPoints(balance.available, -going))]] as Facts),
  ["Pending", pointsText(balance.pending)], ["Reserved", pointsText(balance.reserved)],
];
/** For how long an open page shows a recipient. */
const shownForSeconds = 120;
/** The cancelled bookings that take from the balance. */
async function cancelledPart(c: Ctx, customerId: string) {
  const { db } = c.get("services");
  const bookings = await cancelledBookings(db, customerId);
  const names = await bookingNames(db, customerId, bookings.map(({ componentId }) => componentId));
  const bookingLink = (componentId: string) => {
    const booking = names.get(componentId);
    return !booking ? none : isAgent(c) ? html`<a href="/staff/bookings/${booking.checkoutId}">${booking.title}</a>` : written(booking.title);
  };
  return bookings.length === 0 ? "" : html`<h2>Cancelled bookings</h2>
${table(["Booking", "Booking ID", "Status", "Points taken back", "Points to take back"], bookings.map(({ componentId, status, takenBack, toTakeBack }) =>
    [bookingLink(componentId), code(componentId), words(status), pointsText(takenBack), pointsText(toTakeBack)]))}`;
}

interface Shown { notice?: Notice | undefined; status?: 200 | 400 | 409; recipient?: Recipient; /** What staff typed and was not saved. */ typed?: Facts }
/** What a step came to, as the payout is now: somebody else may have gone on since. */
const outcomeOf = (c: Ctx, payout: StaffPayout): Notice | undefined => {
  const { status, unclearAt, claimedBy, isTakenOver, isCorrected } = payout;
  const isMine = status === "Paying" && claimedBy === signedIn(c).subject;
  const outcomes: Record<Step, [holds: boolean, text: string]> = {
    "approve": [status === "Approved", "The payout is approved."], "claim": [isMine && !mayBePaid(payout), "The payout is yours to pay."], "take-over": [isMine && isTakenOver, "You took over the payout."],
    "reject": [status === "Rejected", "The payout is rejected."], "paid": [status === "Paid", "The payout is recorded as paid."], "failed": [status === "Failed" && !isCorrected, "The payout is recorded as failed."], "correct": [isCorrected, "The payout is corrected to not paid."],
    "unclear": [status === "Paying" && unclearAt !== null, "The payout is marked as unclear."],
  };
  const done = c.req.query("done") ?? "";
  if (!Object.hasOwn(outcomes, done)) return undefined;
  const [holds, text] = outcomes[done as Step];
  return holds ? [text] : [messages.payout_status_changed!, true];
};
const refusalOf = (code: string): Shown => ({ notice: [messages[code] ?? words(code), true], status: 409 });

async function showPayout(c: Ctx, { notice: shown, status = 200, recipient: revealed, typed = [] }: Shown = {}) {
  const { db, now } = c.get("services");
  const found = await find(c);
  const { payout } = found;
  const me = signedIn(c).subject;
  console.info(JSON.stringify({ message: "staff member viewed payout", subject: me, payoutId: payout.id }));
  const [events, cancelled] = await Promise.all([payoutHistory(db, payout.id), cancelledPart(c, payout.customerId)]);
  const message = shown ?? outcomeOf(c, payout);
  // Somebody else may have taken it over since it was read.
  const isClaimers = whyNot("paid", found, me) === null;
  const isRevealed = isClaimers && revealed !== undefined;
  const recipient = isRevealed ? revealed : payout.recipient;
  const { id, channel, points, pointsPerAud, fee, amount, customerId, email, termsVersion, requestedAt, claimedAt, claimerName, unclearAt, reference, paidOn, endedAt } = payout;
  const path = `${area}/${id}`;
  // Whoever left the page open comes back to the payout as it is then, with the recipient masked.
  if (isRevealed) c.header("refresh", `${shownForSeconds}; url=${path}`);
  const possible = (Object.keys(steps) as Step[]).filter((step) => whyNot(step, found, me) === null);
  return page(c, `Payout ${shortId(c)}`, html`<p><a href="${area}">Payouts</a></p>
<div class="title"><h1>${aud(amount)}</h1>${pillsOf(payout)}</div>
${message ? notice(message) : ""}
${typed.length === 0 ? "" : html`<section class="panel alert"><h2>Not saved</h2>${facts(typed)}</section>`}
<section class="panel">${facts([
    ["Amount", aud(amount)], ["Channel", channel], ["Recipient", recipient.name], ["Account", recipient.account],
    ...(claimerName ? [["Claimed by", claimerName]] as Facts : []), ...(claimedAt ? [["First claimed", time(claimedAt)]] as Facts : []), ...(unclearAt ? [["Marked unclear", time(unclearAt)]] as Facts : []),
    ...(reference && paidOn ? [["Payment reference", code(reference)], ["Date paid", formatDate(paidOn)]] as Facts : []), ...(endedAt ? [["Ended", time(endedAt)]] as Facts : []),
  ])}
${mayBePaid(payout) ? paidWarning : ""}
${!isClaimers ? "" : isRevealed ? html`<a class="button" href="${path}">Hide recipient</a>` : html`<form class="actions" method="post" action="${path}">
<input type="hidden" name="formId" value="${uuidv7(now())}">
<button class="primary" type="submit">Show recipient</button>
</form>`}</section>
${possible.length === 0 ? "" : html`<nav class="actions" aria-label="Actions">${possible.map((step) => html`<a class="button" href="${path}/${step}">${steps[step].name}</a>`)}</nav>`}
<section class="panel"><h2>Request</h2>
${facts([
    ["Requested", time(requestedAt)], ["Points", pointsText(points)], ["Points for AUD 1", pointsText(pointsPerAud)], ["Value", aud(fromCents(toCents(amount) + toCents(fee)))], ["Fee", aud(fee)],
    ["Customer's email", email ?? "None"], ["Customer ID", isRewardsManager(c) ? html`<a href="/staff/rewards/members/${customerId}">${code(customerId)}</a>` : code(customerId)],
    ["Terms", `Version ${termsVersion}`], ["Payout ID", code(id)],
  ])}</section>
<section class="panel"><div class="title"><h2>Balance now</h2>${isBelowZero(found) ? pill("BelowZero", "bad") : ""}</div>${facts(balanceFacts(found))}</section>
${cancelled}
${history(events)}`, status);
}

/** Shows the recipient at the payout's own address, so that going there again shows it masked. */
async function showRecipient(c: Ctx) {
  const formId = await textField(c, "formId");
  if (!isUuid(formId)) return showPayout(c, { notice: ["This form cannot be used. Open a new one.", true], status: 400 });
  const { subject } = signedIn(c);
  const result = await revealRecipient(c.get("services"), subject, pathId(c, "id"), requestIdFor(formId, subject, {}));
  return showPayout(c, result.ok ? { recipient: result.recipient } : refusalOf(result.code));
}

/** What is the matter with the payout, and not with what was typed. */
const stateProblems = new Set([
  "payout_own", "payout_status_changed", "payout_claimed_by_other", "payout_claimed_by_you", "payout_claimer_changed", "payout_already_unclear", "payout_balance_below_zero", "payout_account_closed", "rewards_request_reused",
]);
const typedNames: Form = { reference: "Payment reference", amount: "Amount paid (AUD)", paidOn: "Date paid in Sydney", note: "Note", reason: "Reason" };

interface StepPages {
  checkTitle: string;
  /** What is typed, all empty at first. */
  start?: Form;
  fields?: (form: Form) => Html;
  /** What the form knows besides the version, which its function asks for. */
  seen?: (payout: StaffPayout) => Form;
  /** What is wrong with what was typed. */
  problem?: (c: Ctx, form: Form, payout: StaffPayout) => string | null | Promise<string | null>;
  facts: (form: Form, found: Found) => Facts;
  before?: Html;
  after?: (c: Ctx, payout: StaffPayout) => Promise<Html | string>;
  save: (services: Services, me: string, id: string, form: Form, requestId: string, version: number) => Promise<StaffResult>;
}
function stepPages(step: Step, { checkTitle, start = {}, fields, seen, problem, facts: ownFacts, before, after, save }: StepPages) {
  /** Why the payout is no longer the one that the form was opened for. */
  const changed = (c: Ctx, form: Form, found: Found): string | null => {
    const { claimedBy, version } = found.payout;
    return whyNot(step, found, signedIn(c).subject) ?? (step === "take-over" && form.from !== claimedBy ? "payout_claimer_changed" : form.version !== String(version) ? "payout_status_changed" : null);
  };
  const isUsed = (c: Ctx, requestId: string) => isStepTaken(c.get("services").db, requestId);
  const foundBy = (c: Ctx) => foundFor.get(c)!;
  const names = [...(step === "take-over" ? ["from"] : step === "reject" ? ["seen"] : []), "version"];
  return changePages<Form>({
    title: steps[step].name, checkTitle, confirm: steps[step].name, about: shortId, worksWhileOff: true,
    path: (c) => `${payoutPath(c)}/${step}`, back: (c) => ({ path: payoutPath(c), name: "Payout" }), saved: (c) => ({ path: payoutPath(c), name: "Payout" }), done: (c) => `${payoutPath(c)}?done=${step}`,
    start, ...(fields ? { fields } : {}),
    seen: { names, now: async (c) => {
      const found = foundBy(c);
      return whyNot(step, found, signedIn(c).subject) ?? { ...seen?.(found.payout), version: String(found.payout.version) };
    } },
    read: (form) => form,
    async check(c, form) {
      const found = foundBy(c);
      return changed(c, form, found) ?? await problem?.(c, form, found.payout) ?? null;
    },
    async preview(c, form) {
      const found = foundBy(c);
      const { amount, channel, recipient, email, unclearAt } = found.payout;
      return html`${before ?? ""}
${pillsOf(found.payout)}
${facts([
        ["Amount", aud(amount)], ["Channel", channel], ["Recipient", recipient.name], ["Account", recipient.account], ["Customer's email", email ?? "None"],
        ...(unclearAt ? [["Marked unclear", time(unclearAt)]] as Facts : []), ...ownFacts(form, found),
      ])}
${await after?.(c, found.payout) ?? ""}`;
    },
    isUsed,
    async save(c, form, requestId) {
      const code = changed(c, form, foundBy(c));
      // A form that was saved gets its first answer again, whatever happened since. That may have been just now.
      if (code && !(await isUsed(c, requestId))) return { ok: false, code };
      return save(c.get("services"), signedIn(c).subject, pathId(c, "id"), form, requestId, Number(form.version));
    },
    refused: (c, form, problem) => (!stateProblems.has(problem) ? null : showPayout(c, {
      ...refusalOf(problem), typed: problem === "rewards_request_reused" ? [] : Object.keys(start).flatMap((name): Facts => (form[name] ? [[typedNames[name]!, lines(form[name])]] : [])),
    })),
  });
}

const withReason = { start: { reason: "" }, fields: reasonField, problem: (_: Ctx, form: Form) => textProblem("reason", form.reason!, 500) };
const reasonFact = (form: Form): Facts => [["Reason", lines(form.reason!)]];
const givenBack = ({ payout }: Found): Facts => [["Points given back", pointsText(payout.points)]];
const balanceBefore = { facts: (_: Form, found: Found) => balanceFacts(found), after: (c: Ctx, { customerId }: StaffPayout) => cancelledPart(c, customerId) };

const stepRoutes: Record<Step, Hono<AppEnv>> = {
  "approve": stepPages("approve", { checkTitle: "Check the approval", ...balanceBefore, save: (services, me, id, _, ...sent) => approve(services, me, id, ...sent) }),
  "claim": stepPages("claim", { checkTitle: "Check the claim", ...balanceBefore, save: (services, me, id, _, ...sent) => claim(services, me, id, ...sent) }),
  "reject": stepPages("reject", {
    checkTitle: "Check the rejection", ...withReason, seen: ({ status }) => ({ seen: status }), facts: (form, found) => [...givenBack(found), ...reasonFact(form)],
    save: (services, me, id, { seen, reason }, ...sent) => reject(services, me, id, { seen: seen === "Approved" ? seen : "Requested", reason: reason! }, ...sent),
  }),
  "paid": stepPages("paid", {
    checkTitle: "Check the payment", start: { reference: "", amount: "", paidOn: "", note: "" },
    fields: (form) => html`${inputField(form, "reference", typedNames.reference!, html`maxlength="200" spellcheck="false" required`)}
${inputField(form, "amount", typedNames.amount!, html`inputmode="decimal" maxlength="16" required`)}
${inputField(form, "paidOn", typedNames.paidOn!, html`type="date" required`)}
${inputField(form, "note", "Note (optional, no personal details)", html`maxlength="500"`)}`,
    async problem(c, form, payout) {
      const { db, now } = c.get("services");
      const noteProblem = form.note!.trim() ? textProblem("reason", form.note!, 500) : null;
      if (noteProblem) return noteProblem;
      const read = readReference(form.reference!);
      return !read.ok ? read.code : settlementProblem(payout, { amount: amountOf(form.amount!), paidOn: form.paidOn! }, now())
        ?? (await isReferenceUsed(db, payout.channel, read.reference) ? "payout_reference_used" : null);
    },
    facts(form) {
      const read = readReference(form.reference!);
      return [["Payment reference", code(read.ok ? read.reference : "")], ["Date paid", formatDate(form.paidOn!)], ...(form.note!.trim() ? [["Note", lines(form.note!)]] as Facts : [])];
    },
    save: (services, me, id, { reference, amount, paidOn, note }, ...sent) => recordPaid(services, me, id, { reference: reference!, amount: amountOf(amount!), paidOn: paidOn!, note: note! }, ...sent),
  }),
  "unclear": stepPages("unclear", { checkTitle: "Check the mark", ...withReason, facts: reasonFact, save: (services, me, id, { reason }, ...sent) => markUnclear(services, me, id, reason!, ...sent) }),
  "failed": stepPages("failed", {
    checkTitle: "Check the failure", ...withReason, facts: (form, found) => [["Money sent", "None"], ...givenBack(found), ...reasonFact(form)],
    save: (services, me, id, { reason }, ...sent) => recordFailed(services, me, id, reason!, ...sent),
  }),
  "correct": stepPages("correct", {
    checkTitle: "Check the correction", ...withReason,
    facts: (form, found) => [["Payment reference", code(found.payout.reference!)], ["Date paid", formatDate(found.payout.paidOn!)], ["Money sent to this customer", "None"], ...givenBack(found), ...reasonFact(form)],
    save: (services, me, id, { reason }, ...sent) => correctPaid(services, me, id, reason!, ...sent),
  }),
  "take-over": stepPages("take-over", {
    checkTitle: "Check the take-over", ...withReason, seen: ({ claimedBy }) => ({ from: claimedBy! }), before: paidWarning,
    facts: (form, { payout }) => [["Claimed by", payout.claimerName!], ["First claimed", time(payout.claimedAt!)], ...reasonFact(form)],
    after: async (c, { id }) => history(await payoutHistory(c.get("services").db, id)),
    save: (services, me, id, { from, reason }, ...sent) => takeOver(services, me, id, { from: from!, reason: reason! }, ...sent),
  }),
};

export const payoutPages = new Hono<AppEnv>()
  .get("/", showQueue)
  .post("/find", findPayout)
  .get("/report", showReport)
  .get("/:id", (c) => showPayout(c))
  .post("/:id", showRecipient)
  .use("/:id/:step/*", async (c, next) => {
    foundFor.set(c, await find(c));
    await next();
  });
for (const step of Object.keys(steps) as Step[]) payoutPages.route(`/:id/${step}`, stepRoutes[step]);
