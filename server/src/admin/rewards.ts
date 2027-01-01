import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, pathId, signedIn } from "../lib/api.ts";
import { comesTwice, sydneyTime, time } from "../lib/dates.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { displayMoney, fromCents, toCents } from "../lib/money.ts";
import { requestFailed } from "../lib/problem.ts";
import type { AwardOutcome } from "../rewards/earn.ts";
import {
  type Basis, bases, countedOf, type EarningChoices, earningSettingsAt, type EarningSettingsInput, earningSettingsProblem, listEarningSettings, paidWithPointsChoices, proposed,
  publishEarningSettings, type Rounding, roundings, withoutBreakdowns,
} from "../rewards/earning-settings.ts";
import { addPoints } from "../rewards/exact.ts";
import { adjust, type Adjustment, balanceOf, type Exposure, exposure, type Figure, isAdjusted, membersBehind, planAdjustment, reservedAudOf, worthOf } from "../rewards/ledger.ts";
import { type Channel, type ChannelInput, channelProblem, channels, channelsAt, publishChannel } from "../rewards/payout-settings.ts";
import { arePayoutsOpen } from "../rewards/payouts.ts";
import { arePointsUsable } from "../rewards/checkout-points.ts";
import { audFor, pointsFor } from "../rewards/points.ts";
import { publishSmallestUse, smallestUseAt, smallestUseProblem } from "../rewards/redemption-settings.ts";
import { findStaffRedemption, isSettled, listRedemptions, openRedemptions, settle, type Settlement, settlementProblem, type StaffRedemption } from "../rewards/settlements.ts";
import {
  currentTerms, isPublished, isRunningAt, missingAt, nextTime, type Part, type Product, publishRule, publishTerms, publishValue, ruleAt, type RuleInput, ruleProblem, type RunningInput,
  runningProblem, setRunning, type SettingsTable, type TermsInput, termsProblem, valueAt, type ValueInput, valueProblem,
} from "../rewards/settings.ts";
import {
  bookingNames, type Customer, findCustomer, judgedBookings, judgedEsims, listRules, lookUpCustomer, memberEntries, membershipHistory, type SettingsChange, settingsHistory,
  upcomingRunning, upcomingSmallestUse, upcomingValue,
} from "../rewards/staff.ts";
import { paidSellersOf } from "../search/capabilities.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { ESIM_GO } from "../esim/esim-go.ts";
import { amountOf, readForm, requestIdFor, textField } from "./forms.ts";
import { code, empty, facts, type Html, isAgent, isRewardsManager, lines, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";

// Where staff run the points programme. The role is checked where these pages are mounted.

const area = "/staff/rewards";
export const pageSize = 50;
export const none = "–";

const exact = new Intl.NumberFormat("en-AU", { maximumFractionDigits: 3 });
export const pointsText = (points: number): string => `${points < 0 ? "−" : ""}${exact.format(Math.abs(points))}`;
export const signedText = (points: number): string => `${points > 0 ? "+" : ""}${pointsText(points)}`;
export const aud = (amount: number | null): string => (amount === null ? none : `${amount < 0 ? "−" : ""}${displayMoney("AUD", Math.abs(amount))}`);
const worth = (points: number, pointsPerAud: number | null): number | null => (pointsPerAud === null ? null : audFor(points, pointsPerAud));
const withWorth = (points: number, pointsPerAud: number | null): string =>
  (pointsPerAud === null ? pointsText(points) : `${pointsText(points)} (${aud(worth(points, pointsPerAud))})`);

/** Typed text in a table, which breaks anywhere rather than widen it. */
export const written = (text: string) => html`<p class="body">${text}</p>`;

export const areaViews = (shown: "" | "/members" | "/report" | "/settings") => html`<nav class="views" aria-label="Points">
${([["", "Overview"], ["/members", "Members"], ["/report", "Report"], ["/settings", "Settings"]] as const).map(([path, name]) =>
  html`<a href="${area}${path}"${path === shown ? html` aria-current="page"` : ""}>${name}</a>`)}</nav>`;
const statePill = (c: Ctx, isRunning: boolean) =>
  (!c.get("services").rewardsEnabled ? pill("Switched off", "plain") : isRunning ? pill("Running", "good") : pill("Paused", "wait"));

type Amount = Exclude<Figure, "members">;
const figures: Record<Figure, { name: string; show: string }> = {
  members: { name: "Members", show: "members" }, available: { name: "Available", show: "available" }, pending: { name: "Pending", show: "pending" },
  reserved: { name: "Reserved", show: "reserved" }, owed: { name: "Total owed", show: "owed" }, belowZero: { name: "Below zero", show: "below-zero" },
};
const amountsOf = (found: Exposure): Record<Amount, { points: number; aud: number | null }> => {
  const { available, pending, reserved, belowZero, pointsPerAud } = found;
  const aud = worthOf(found, pointsPerAud);
  return {
    available: { points: available, aud: aud.available }, pending: { points: pending, aud: aud.pending }, reserved: { points: reserved, aud: aud.reserved },
    owed: { points: addPoints(available, pending, reserved), aud: aud.owed }, belowZero: { points: belowZero, aud: aud.belowZero },
  };
};
const listLink = (figure: Figure, text: string) => html`<a href="${area}/members?show=${figures[figure].show}">${text}</a>`;

async function showOverview(c: Ctx) {
  const { db, now } = c.get("services");
  const at = now();
  const [found, isRunning, { held, returning }] = await Promise.all([exposure(db, at), isRunningAt(db, at), openRedemptions(db)]);
  return page(c, "Points", html`<div class="title"><h1>Points</h1>${statePill(c, isRunning)}</div>
${areaViews("")}
<section class="panel">${facts([
    ["Members", listLink("members", pointsText(found.members))], ["Points for AUD 1", found.pointsPerAud === null ? none : pointsText(found.pointsPerAud)], ["As at", time(found.asOf)],
  ])}</section>
${table(["Figure", "Points", "AUD"], (Object.entries(amountsOf(found)) as [Amount, { points: number; aud: number | null }][]).map(([figure, amount]) =>
    [figures[figure].name, listLink(figure, pointsText(amount.points)), aud(amount.aud)]))}
<h2>Points for bookings</h2>
${table(["State", "Bookings", "Points", "AUD"], [["Held", held] as const, ["Returning", returning] as const].map(([state, { bookings, points, amount }]) => [state, pointsText(bookings), pointsText(points), aud(amount)]))}`);
}

/** A page or entry number from the address, or null without one. */
export const numberIn = (c: Ctx, name: string): number | null => {
  const typed = c.req.query(name);
  if (typed === undefined) return null;
  if (!/^[1-9]\d{0,9}$/.test(typed)) throw requestFailed(404);
  return Number(typed);
};
export const pageLinks = (address: (page: number) => string, shown: number, hasMore: boolean) => (shown === 1 && !hasMore ? "" : html`<nav class="actions" aria-label="Pages">
${shown > 1 ? html`<a class="button" href="${address(shown - 1)}">Previous</a>` : ""}
${hasMore ? html`<a class="button" href="${address(shown + 1)}">Next</a>` : ""}</nav>`);

const finder = (query = "") => html`<form class="lookup" method="post" action="${area}/members" role="search">
<label for="query">Email or customer ID</label>
<div><input id="query" name="query" value="${query}" maxlength="320" autocomplete="off" spellcheck="false"><button class="primary" type="submit">Find</button></div>
</form>`;
/** Sent as a form, so that an email never becomes part of an address. */
async function findMember(c: Ctx) {
  const query = await textField(c, "query");
  const customer = await lookUpCustomer(c.get("services").db, query);
  if (customer) return c.redirect(`${area}/members/${customer.id}`, 303);
  return page(c, "Members", html`<h1>Members</h1>
${areaViews("/members")}
${finder(query)}
${empty("No customer matches.")}`);
}

async function showMembers(c: Ctx) {
  const { db, now } = c.get("services");
  const show = c.req.query("show") ?? "members";
  const figure = (Object.keys(figures) as Figure[]).find((name) => figures[name].show === show);
  if (!figure) throw requestFailed(404);
  const shown = numberIn(c, "page") ?? 1;
  const { exposure: found, count, members } = await membersBehind(db, now(), figure, (shown - 1) * pageSize, pageSize);
  const amount = figure === "members" ? null : amountsOf(found)[figure];
  return page(c, "Members", html`<h1>Members</h1>
${areaViews("/members")}
${finder()}
${figure === "members" ? "" : html`<h2>${figures[figure].name}</h2>`}
${facts([...(amount ? [["Points", pointsText(amount.points)], ["AUD", aud(amount.aud)]] as [string, Html | string][] : []), ["Members", pointsText(count)], ["As at", time(found.asOf)]])}
${members.length === 0 ? empty("No members.") : table(["Customer ID", "Email", "Points", "AUD"], members.map(({ customerId, email, points, aud: value }) =>
    [html`<a href="${area}/members/${customerId}">${code(customerId)}</a>`, code(email ?? "None"), pointsText(points), aud(value)]))}
${pageLinks((number) => `${area}/members?show=${show}&page=${number}`, shown, count > shown * pageSize)}`);
}

/** What the pages answer to each code of the points functions, and to what only a form can get wrong. */
export const messages: Record<string, string> = {
  rewards_off: "Points are switched off", payouts_off: "Payouts are switched off",
  rewards_reason_required: "Enter the reason.", rewards_reason_too_long: "Shorten the reason to 500 characters.", rewards_reason_invalid: "Type the reason again.",
  rewards_terms_required: "Enter the terms.", rewards_terms_too_long: "Shorten the terms to 10,000 characters.", rewards_terms_invalid: "Type the terms again.",
  rewards_action_required: "Choose to set or withdraw the rule.", rewards_product_unknown: "Choose hotels, flights or eSIMs.", rewards_provider_unknown: "Choose a provider.",
  rewards_percentage_invalid: "Enter a percentage from 0 to 100, such as 2.5.", rewards_maximum_invalid: "Enter a whole number of points above zero, or leave it empty.",
  rewards_settings_action_required: "Choose to set or withdraw the settings.", rewards_scope_unknown: "Choose all products, hotels, flights or eSIMs.",
  rewards_provider_needs_product: "Choose a product for this provider.", rewards_basis_unknown: "Choose what earns points.", rewards_rounding_unknown: "Choose the rounding.",
  rewards_without_breakdown_unknown: "Choose what counts without a breakdown.", rewards_paid_with_points_unknown: "Choose whether the part paid with points counts.",
  rewards_settings_not_needed: "Remove the choices, or set the settings.",
  rewards_percentage_not_needed: "Remove the percentage and the maximum, or set a rule.",
  rewards_start_required: "Choose when it starts.", rewards_start_invalid: "Enter the date and time it starts.", rewards_start_in_past: "The start has passed.",
  rewards_start_twice: "Clocks go back then. Choose another time.",
  rewards_start_not_needed: "Remove the date and time, or choose a later start.",
  rewards_value_invalid: "Enter a whole number of points from 1 to 10,000.", rewards_not_ready: "The programme cannot start.",
  rewards_member_not_found: "This customer never joined.", rewards_points_invalid: "Enter whole points up to 1,000,000, such as +500 or -500.",
  rewards_booking_not_found: "This customer has no booking with this ID.", rewards_balance_too_low: "There are not enough available points.",
  rewards_own_points: "You cannot adjust your own points.", rewards_account_closed: "This account is closed.", rewards_booking_points_too_low: "This booking does not have that many points.",
  rewards_booking_not_adjustable: "Points for this booking cannot be corrected.",
  payout_channel_unknown: "Choose a channel.", payout_action_required: "Choose to open or close the channel.", payout_minimum_invalid: "Enter the smallest number of points, above zero.",
  payout_fee_invalid: "Enter the fee from 0 to 10,000, such as 1.50.", payout_settings_not_needed: "Remove the number of points and the fee, or open the channel.",
  payout_own: "You cannot handle your own payout.", payout_status_changed: "The payout has changed. Check it before you go on.",
  payout_balance_below_zero: "The customer's balance is below zero.", payout_claimed_by_other: "Somebody else is paying this payout.",
  payout_claimed_by_you: "You are already paying this payout.", payout_claimer_changed: "Somebody else took over this payout.", payout_already_unclear: "This payout is already marked as unclear.",
  payout_account_closed: "The customer has closed their account, so the points cannot go back.",
  payout_recipient_sealed: "The recipient cannot be opened with the present key.",
  payout_reference_required: "Enter the payment reference.", payout_reference_invalid: "Enter the reference in plain letters, numbers and signs, up to 100.",
  payout_reference_used: "This reference was already used for another payout.", payout_amount_wrong: "Enter the exact amount of the payout, such as 1234.50.",
  payout_date_invalid: "Enter the date it was paid.", payout_date_before_claim: "The date is before the payout was claimed.", payout_date_in_future: "The date is in the future.",
  redemption_action_required: "Choose to set or withdraw the number.", redemption_minimum_invalid: "Enter the smallest number of points, above zero.",
  redemption_minimum_not_needed: "Remove the number of points, or set it.",
  redemption_points_invalid: "Enter the points that go back, from 0 to those used.", redemption_settled: "These points were already settled.",
  redemption_decided: "Nothing is left to settle here.", redemption_under_way: "The payment or booking is still under way.",
  redemption_case_open: "Close the booking's problem case first.", redemption_changed: "The booking has changed. Check it before you go on.",
  rewards_request_invalid: "Open a new form.", rewards_request_reused: "This form was already saved. Open a new one for another change.",
};
/** What is wrong with the state of things and not with what was typed. */
const conflicts = new Set([
  "rewards_not_ready", "rewards_request_reused", "rewards_member_not_found", "rewards_balance_too_low", "rewards_own_points", "rewards_account_closed", "rewards_booking_points_too_low", "rewards_booking_not_adjustable",
  "payout_reference_used",
]);

const showOff = (c: Ctx, off: string) => page(c, "Points", html`<p><a href="${area}">Points</a></p>
<h1>${messages[off]}</h1>`, 409);

export type Form = Record<string, string>;
export type Facts = [name: string, value: Html | string][];
/** A change that staff type in, see in full and then confirm. `path` is where its form is, and the pages after it. */
export interface Change<I extends object> {
  title: string;
  checkTitle: string;
  confirm: string;
  /** What the browser's title says after the page's own. */
  about?: (c: Ctx) => string;
  path: (c: Ctx) => string;
  back: (c: Ctx) => { path: string; name: string };
  /** Where what was saved is listed. */
  saved: (c: Ctx) => { path: string; name: string };
  /** Where confirming leads. */
  done: (c: Ctx) => string;
  /** The names of its fields, with what they start as. */
  start: Form;
  /** Without any, its page starts with the preview. */
  fields?: (form: Form) => Html;
  /** The names of what its form knows of the state of things, and what they are now, or why there is nothing to change. */
  seen?: { names: string[]; now: (c: Ctx) => Promise<Form | string> };
  /** Reads what was typed, or says what is missing. */
  read: (form: Form, c: Ctx) => I | string;
  /** The same checks as `save` makes. */
  check: (c: Ctx, input: I) => string | null | Promise<string | null>;
  preview: (c: Ctx, input: I) => Promise<Html>;
  /** Whether a request ID was already saved. */
  isUsed: (c: Ctx, requestId: string) => Promise<boolean>;
  save: (c: Ctx, input: I, requestId: string) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** Answers a refusal with a page of its own, or with null to show the form again. */
  refused?: (c: Ctx, form: Form, code: string) => Promise<Response> | null;
  worksWhileOff?: boolean;
  /** Needs payouts to be switched on, besides points. */
  isForPayouts?: boolean;
}

const newForm = (c: Ctx, start: Form): Form => ({ formId: uuidv7(c.get("services").now()), ...start });
const formPanel = (path: string, form: Form, fields: Html) => html`<form class="panel grid" method="post" action="${path}/preview">
<input type="hidden" name="formId" value="${form.formId}">
${fields}
<button class="primary" type="submit">Preview</button>
</form>`;

export function changePages<I extends object>(change: Change<I>) {
  const unseen = change.seen?.names ?? [];
  const offCode = (c: Ctx): string | null => {
    const services = c.get("services");
    return change.worksWhileOff ? null : !services.rewardsEnabled ? "rewards_off" : change.isForPayouts && !arePayoutsOpen(services) ? "payouts_off" : null;
  };
  const names = ["formId", ...unseen, ...Object.keys(change.start)];
  const top = (c: Ctx, title: string) => html`<p><a href="${change.back(c).path}">${change.back(c).name}</a></p>
<h1>${title}</h1>`;
  const show = (c: Ctx, title: string, main: Html, status?: 200 | 400 | 409) => page(c, change.about ? `${title}, ${change.about(c)}` : title, html`${top(c, title)}
${main}`, status);
  const savedLink = (c: Ctx) => html`<a class="button" href="${change.saved(c).path}">${change.saved(c).name}</a>`;
  const newLink = (c: Ctx) => html`<a class="button" href="${change.path(c)}">${change.title}</a>`;
  // Without the values, so that going back and changing them does not make a second change.
  const requestId = (c: Ctx, form: Form) => requestIdFor(form.formId!, signedIn(c).subject, {});
  const showForm = async (c: Ctx, form: Form, problem: string | null = null): Promise<Response> => {
    const refused = problem && change.refused?.(c, form, problem);
    if (refused) return refused;
    // Only what is missing right now is worth naming.
    const missing = problem === "rewards_not_ready" ? await missingAt(c.get("services").db, c.get("services").now()) : [];
    const text = problem && [messages[problem] ?? words(problem), ...(missing.length > 0 ? [`Missing: ${partsText(missing)}.`] : [])].join(" ");
    return show(c, change.title, html`${text ? notice([text, true]) : ""}
${problem === "rewards_request_reused" ? html`<div class="actions">${savedLink(c)}${newLink(c)}</div>` : ""}
${formPanel(change.path(c), form, html`${unseen.map((name) => html`<input type="hidden" name="${name}" value="${form[name]}">`)}${change.fields?.(form)}`)}`, !problem ? 200 : conflicts.has(problem) ? 409 : 400);
  };
  const showPreview = async (c: Ctx, form: Form): Promise<Response> => {
    const input = change.read(form, c);
    const problem = typeof input === "string" ? input : await change.check(c, input);
    // Asked last, because the form may be saved meanwhile, and be what changed the state of things itself.
    if (await change.isUsed(c, requestId(c, form))) return showForm(c, form, "rewards_request_reused");
    if (typeof input === "string" || problem) return showForm(c, form, problem);
    return show(c, change.checkTitle, html`<section class="panel">
${await change.preview(c, input)}
<form class="actions" method="post" action="${change.path(c)}">
${Object.entries(form).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}
<button class="primary" type="submit">${change.confirm}</button>
${change.fields ? html`<button type="submit" formaction="${change.path(c)}/form">Change</button>` : ""}
</form>
</section>`);
  };
  const showFirst = change.fields ? (c: Ctx, form: Form) => showForm(c, form) : showPreview;
  const open = async (c: Ctx) => {
    const seen = await change.seen?.now(c) ?? {};
    return typeof seen === "string" ? showForm(c, newForm(c, change.start), seen) : showFirst(c, { ...newForm(c, change.start), ...seen });
  };
  /** Runs `answer` with what was sent, unless what it needs is off or the form has no ID of its own, with which it could change things twice. */
  const withForm = (answer: (c: Ctx, form: Form) => Promise<Response>) => async (c: Ctx) => {
    const off = offCode(c);
    if (off) return showOff(c, off);
    const form = await readForm(c, names);
    return isUuid(form.formId!) ? answer(c, form) : show(c, change.title, html`${notice(["This form cannot be used. Open a new one.", true])}
${newLink(c)}`, 400);
  };
  return new Hono<AppEnv>()
    .get("/", (c) => {
      const off = offCode(c);
      return off ? showOff(c, off) : open(c);
    })
    .post("/form", withForm(showFirst))
    .post("/preview", withForm(showPreview))
    .post("/", withForm(async (c, form) => {
      const input = change.read(form, c);
      const result = typeof input === "string" ? { ok: false as const, code: input }
        : await change.save(c, input, requestId(c, form));
      return result.ok ? c.redirect(change.done(c), 303) : showForm(c, form, result.code);
    }));
}

export const inputField = (form: Form, name: string, label: string, attributes: Html) =>
  html`<div><label for="${name}">${label}</label><input id="${name}" name="${name}" ${attributes} value="${form[name]}" autocomplete="off"></div>`;
const choices = (form: Form, name: string, legend: string, options: [value: string, label: string][]) => html`<fieldset class="wide"><legend>${legend}</legend><div class="actions">${
  options.map(([value, label]) => html`<label class="choice"><input type="radio" name="${name}" value="${value}"${form[name] === value ? html` checked` : ""}>${label}</label>`)}</div></fieldset>`;
const textArea = (form: Form, name: string, label: string, longest: number, rows = 3) =>
  html`<div class="wide"><label for="${name}">${label}</label><textarea id="${name}" name="${name}" rows="${rows}" maxlength="${longest}" required>${form[name]}</textarea></div>`;
export const reasonField = (form: Form) => textArea(form, "reason", "Reason (no personal details)", 500);

const settingsArea = `${area}/settings`;
const settingsChange = (kind: string, table: SettingsTable) => ({
  isUsed: (c: Ctx, requestId: string) => isPublished(c.get("services").db, table, requestId),
  path: () => `${settingsArea}/${kind}`, back: () => ({ path: settingsArea, name: "Settings" }),
  saved: () => ({ path: `${settingsArea}#history`, name: "History" }), done: () => `${settingsArea}?done=${kind}`,
});
const savedNotices: Record<string, Notice> = {
  rule: ["The rule is saved."], earning: ["The earning settings are saved."], value: ["The point value is saved."], terms: ["The terms are published."], start: ["The change is saved."], pause: ["The change is saved."], channel: ["The payout channel is saved."],
  checkout: ["The smallest number of points is saved."],
};

const parts: Record<Part, string> = { value: "point value", terms: "terms", rule: "rule" };
const partsText = (missing: Part[]): string => missing.map((part) => parts[part]).join(", ");
const products: Record<Product, string> = { Hotel: "Hotels", Flight: "Flights", Esim: "eSIMs" };
const isProduct = (value: string | undefined): value is Product => value !== undefined && Object.hasOwn(products, value);
/** Suppliers by the names staff know. */
const providers: Record<string, string> = { [LITEAPI]: "Nuitée", [DUFFEL]: "Duffel", [ESIM_GO]: "eSIM Go" };
const payable = new Set((Object.keys(products) as Product[]).flatMap(paidSellersOf));
const providerText = (provider: string | null): string => (provider === null ? "Any provider" : providers[provider] ?? provider);
const rateText = (percentage: number | null, maximumPoints: number | null): string =>
  (percentage === null ? "withdrawn" : `${percentage}%${maximumPoints === null ? "" : `, at most ${pointsText(maximumPoints)} points`}`);
const valueText = (pointsPerAud: number): string => `${pointsText(pointsPerAud)} point${pointsPerAud === 1 ? "" : "s"} for AUD 1`;
const runningText = (isRunning: boolean): string => (isRunning ? "Running" : "Paused");
const startText = (at: Date, now: Date): string => (at > now ? time(at) : "At once");

const wholeOf = (typed: string): number => (/^\d{1,16}$/.test(typed) ? Number(typed) : Number.NaN);

/** When a change starts, as its form says, or what is wrong with that. */
const readStart = (form: Form): { startsAt: Date | null } | string => {
  if (form.start !== "now" && form.start !== "later") return "rewards_start_required";
  if (form.start === "now") return form.startsAt ? "rewards_start_not_needed" : { startsAt: null };
  const startsAt = sydneyTime(form.startsAt!);
  return !startsAt ? "rewards_start_invalid" : comesTwice(startsAt) ? "rewards_start_twice" : { startsAt };
};
const startFields = (form: Form) => html`${choices(form, "start", "Starts", [["now", "At once"], ["later", "Later"]])}
<div class="wide">${inputField(form, "startsAt", "Date and time in Sydney", html`type="datetime-local"`)}</div>`;

const ruleChange: Change<RuleInput> = {
  ...settingsChange("rule", "earning_rules"), title: "New rule", checkTitle: "Check the rule", confirm: "Publish",
  start: { action: "set", product: "", provider: "", percentage: "", maximumPoints: "", start: "now", startsAt: "", reason: "" },
  fields: (form) => html`${choices(form, "action", "Change", [["set", "Set the rule"], ["withdraw", "Withdraw the rule"]])}
${choices(form, "product", "Product", Object.entries(products))}
${choices(form, "provider", "Provider", [["any", "Any provider"], ...Object.entries(providers).filter(([provider]) => payable.has(provider))])}
${inputField(form, "percentage", "Percentage (%)", html`inputmode="decimal" maxlength="6"`)}
${inputField(form, "maximumPoints", "Maximum points for a booking (optional)", html`inputmode="numeric" maxlength="16"`)}
${startFields(form)}
${reasonField(form)}`,
  read(form) {
    if (form.action !== "set" && form.action !== "withdraw") return "rewards_action_required";
    if (!isProduct(form.product)) return "rewards_product_unknown";
    if (form.provider !== "any" && !Object.hasOwn(providers, form.provider!)) return "rewards_provider_unknown";
    if (form.action === "withdraw" && (form.percentage || form.maximumPoints)) return "rewards_percentage_not_needed";
    const start = readStart(form);
    if (typeof start === "string") return start;
    return {
      product: form.product, provider: form.provider === "any" ? null : form.provider!, percentage: form.action === "withdraw" ? null : amountOf(form.percentage!),
      maximumPoints: form.maximumPoints ? wholeOf(form.maximumPoints) : null, ...start, reason: form.reason!,
    };
  },
  check: async (c, input) => ruleProblem(input, await nextTime(c.get("services").db, "earning_rules", c.get("services").now())),
  async preview(c, input) {
    const { db, now } = c.get("services");
    const at = now();
    const { product, provider, percentage, maximumPoints } = input;
    const start = input.startsAt ?? await nextTime(db, "earning_rules", at);
    const [rules, pointsPerAud] = await Promise.all([listRules(db, start), valueAt(db, start)]);
    const ofProduct = rules.filter((rule) => rule.product === product);
    const inForce = (of: string | null) => ofProduct.find((rule) => rule.provider === of && rule.startsAt <= start);
    const scheduled = ofProduct.filter(({ startsAt }) => startsAt > start);
    const replaced = inForce(provider);
    /** The rule of exactly this provider once the change is made. */
    const afterwards = (of: string | null) => (of !== provider ? inForce(of) : percentage === null ? undefined : { provider, percentage, maximumPoints });
    const roundingOf = new Map(await Promise.all(paidSellersOf(product).map(async (seller) => [seller, (await earningSettingsAt(db, product, seller, start)).rounding] as const)));
    const earned = (counted: number, rule: ReturnType<typeof afterwards>, seller: string): string => (pointsPerAud === null ? none
      : withWorth(rule ? pointsFor(counted, rule.percentage!, pointsPerAud, rule.maximumPoints, roundingOf.get(seller)!) : 0, pointsPerAud));
    const counted = [100, 1_000];
    return html`${facts([
      ["Product", products[product]], ["Provider", providerText(provider)], ["Percentage", percentage === null ? "Withdrawn" : `${percentage}%`],
      ["Maximum points", maximumPoints === null ? "None" : pointsText(maximumPoints)], ["Starts", startText(start, at)],
      ["Replaces", replaced ? rateText(replaced.percentage, replaced.maximumPoints) : "None"], ["Reason", lines(input.reason)],
    ])}
<h2>After the change</h2>
${table(["Provider", "Rule", ...counted.map((amount) => `Points for ${aud(amount)}`)], paidSellersOf(product).map((seller) => {
      // As ruleAt chooses: a provider's own rule goes first.
      const rule = afterwards(seller) ?? afterwards(null);
      return [providerText(seller), rule ? `${providerText(rule.provider)}, ${rateText(rule.percentage, rule.maximumPoints)}` : "None", ...counted.map((amount) => earned(amount, rule, seller))];
    }))}
${scheduled.length === 0 ? "" : html`<h2>Scheduled</h2>
${table(["Provider", "Rule", "From"], scheduled.map((rule) => [providerText(rule.provider), rateText(rule.percentage, rule.maximumPoints), time(rule.startsAt)]))}`}`;
  },
  save: (c, input, requestId) => publishRule(c.get("services"), signedIn(c).subject, input, requestId),
};

const basisNames: Record<Basis, string> = { Gross: "Whole price", WithoutTaxes: "Without taxes", WithoutTaxesAndFees: "Without taxes and fees" };
const roundingNames: Record<Rounding, string> = { Down: "Down to whole points", Nearest: "To the nearest whole point", Fractions: "Fractions of a point" };
const withoutBreakdownNames: Record<EarningChoices["withoutBreakdown"], string> = { Gross: "Whole price", Nothing: "No points" };
const scopeText = (product: Product | null): string => (product === null ? "All products" : products[product]);
const namedChoices = <T extends string>(all: readonly T[], names: Record<T, string>): [T, string][] => all.map((choice) => [choice, names[choice]]);
const paidWithPointsNames: Record<EarningChoices["paidWithPoints"], string> = { LeaveOut: "Left out", Count: "Counted" };
/** Settings in words, one for each column. */
const choiceTexts = (settings: EarningChoices | null): [string, string, string, string] => (settings
  ? [basisNames[settings.basis], roundingNames[settings.rounding], withoutBreakdownNames[settings.withoutBreakdown], paidWithPointsNames[settings.paidWithPoints]] : ["Withdrawn", none, none, none]);
const choiceHeadings = ["Earns points", "Rounding", "Without a breakdown", "Part paid with points"];
const choicesText = (settings: EarningChoices | null): string => {
  const [basis, rounding, withoutBreakdown, paidWithPoints] = choiceTexts(settings);
  return settings ? `${basis}, ${rounding.toLowerCase()}, without a breakdown: ${withoutBreakdown.toLowerCase()}, paid with points: ${paidWithPoints.toLowerCase()}` : basis;
};
/** The booking by which the ways to earn are compared. */
const example = { price: 254.76, breakdown: { base: 220, taxes: 22, fees: 12.76 } };

const earningChange: Change<EarningSettingsInput> = {
  ...settingsChange("earning", "earning_settings"), title: "New earning settings", checkTitle: "Check the earning settings", confirm: "Publish",
  start: { action: "set", product: "", provider: "", basis: "", rounding: "", withoutBreakdown: "", paidWithPoints: "", start: "now", startsAt: "", reason: "" },
  fields: (form) => html`${choices(form, "action", "Change", [["set", "Set"], ["withdraw", "Withdraw"]])}
${choices(form, "product", "Product", [["all", "All products"], ...Object.entries(products)])}
${choices(form, "provider", "Provider", [["any", "Any provider"], ...Object.entries(providers).filter(([provider]) => payable.has(provider))])}
${choices(form, "basis", "Earns points", namedChoices(bases, basisNames))}
${choices(form, "rounding", "Rounding", namedChoices(roundings, roundingNames))}
${choices(form, "withoutBreakdown", "Without a breakdown", namedChoices(withoutBreakdowns, withoutBreakdownNames))}
${choices(form, "paidWithPoints", "Part paid with points", namedChoices(paidWithPointsChoices, paidWithPointsNames))}
${startFields(form)}
${reasonField(form)}`,
  read(form) {
    if (form.action !== "set" && form.action !== "withdraw") return "rewards_settings_action_required";
    if (form.product !== "all" && !isProduct(form.product)) return "rewards_scope_unknown";
    if (form.provider !== "any" && !Object.hasOwn(providers, form.provider!)) return "rewards_provider_unknown";
    if (form.action === "withdraw" && (form.basis || form.rounding || form.withoutBreakdown || form.paidWithPoints)) return "rewards_settings_not_needed";
    const start = readStart(form);
    if (typeof start === "string") return start;
    return {
      product: form.product === "all" ? null : form.product, provider: form.provider === "any" ? null : form.provider!, ...start, reason: form.reason!,
      choices: form.action === "withdraw" ? null
        : { basis: form.basis, rounding: form.rounding, withoutBreakdown: form.withoutBreakdown, paidWithPoints: form.paidWithPoints } as EarningChoices,
    };
  },
  check: async (c, input) => earningSettingsProblem(input, await nextTime(c.get("services").db, "earning_settings", c.get("services").now())),
  async preview(c, input) {
    const { db, now } = c.get("services");
    const at = now();
    const { product, provider } = input;
    const start = input.startsAt ?? await nextTime(db, "earning_settings", at);
    const [listed, pointsPerAud] = await Promise.all([listEarningSettings(db, start), valueAt(db, start)]);
    const inForce = (product: Product | null, provider: string | null) => listed.find((each) => each.product === product && each.provider === provider && each.startsAt <= start)?.choices ?? null;
    /** The settings of exactly this product and provider once the change is made. */
    const afterwards = (of: Product | null, by: string | null) => (of === product && by === provider ? input.choices : inForce(of, by));
    const scheduled = listed.filter((each) => each.startsAt > start);
    const replaced = inForce(product, provider);
    const texts = choiceTexts(input.choices);
    const sold = (Object.keys(products) as Product[]).filter((each) => product === null || each === product)
      .flatMap((each) => paidSellersOf(each).filter((seller) => provider === null || seller === provider).map((seller) => ({ product: each, seller })));
    const sellers = await Promise.all(sold.map(async ({ product, seller }) => ({
      product, seller, rule: await ruleAt(db, product, seller, start),
      // As earningSettingsAt chooses: the most exact go first.
      settings: afterwards(product, seller) ?? afterwards(product, null) ?? afterwards(null, null) ?? proposed,
    })));
    return html`${facts([
      ["Product", scopeText(product)], ["Provider", providerText(provider)], ...choiceHeadings.map((heading, index): Facts[number] => [heading, texts[index]!]),
      ["Starts", startText(start, at)], ["Replaces", replaced ? choicesText(replaced) : "None"], ["Reason", lines(input.reason)],
    ])}
<h2>After the change</h2>
${table(["Product", "Provider", ...choiceHeadings], sellers.map(({ product, seller, settings }) => [products[product], providerText(seller), ...choiceTexts(settings)]))}
<h2>Example</h2>
${facts([["Price", aud(example.price)], ["Taxes", aud(example.breakdown.taxes)], ["Fees", aud(example.breakdown.fees)], ["Points for AUD 1", pointsPerAud === null ? none : pointsText(pointsPerAud)]])}
${table(["Product", "Provider", "Rule", "Earns points", "Amount", "Points"], sellers.flatMap(({ product, seller, rule, settings }) => bases.map((basis) => {
      const counted = countedOf({ ...settings, basis }, example.price, example.breakdown, 0)!;
      return [products[product], providerText(seller), rule ? rateText(rule.percentage, rule.maximumPoints) : "None", basisNames[basis], aud(counted),
        pointsPerAud === null ? none : withWorth(rule ? pointsFor(counted, rule.percentage, pointsPerAud, rule.maximumPoints, settings.rounding) : 0, pointsPerAud)];
    })))}
${scheduled.length === 0 ? "" : html`<h2>Scheduled</h2>
${earningTable(scheduled)}`}`;
  },
  save: (c, input, requestId) => publishEarningSettings(c.get("services"), signedIn(c).subject, input, requestId),
};
const earningTable = (listed: Awaited<ReturnType<typeof listEarningSettings>>, isProposed = false) =>
  table(["Product", "Provider", ...choiceHeadings, "From"], [
    ...(isProposed ? [[scopeText(null), providerText(null), ...choiceTexts(proposed), "Proposed"]] : []),
    ...listed.map(({ product, provider, choices: settings, startsAt }) => [scopeText(product), providerText(provider), ...choiceTexts(settings), time(startsAt)])]);

const valueChange: Change<ValueInput> = {
  ...settingsChange("value", "point_values"), title: "New point value", checkTitle: "Check the point value", confirm: "Publish",
  start: { pointsPerAud: "", reason: "" },
  fields: (form) => html`${inputField(form, "pointsPerAud", "Points for AUD 1", html`inputmode="numeric" maxlength="5" required`)}
${reasonField(form)}`,
  read: (form) => ({ pointsPerAud: wholeOf(form.pointsPerAud!), reason: form.reason! }),
  check: (_, input) => valueProblem(input),
  async preview(c, input) {
    const { db, now } = c.get("services");
    const at = now();
    const start = await nextTime(db, "point_values", at);
    const found = await exposure(db, start);
    const [before, after] = [amountsOf(found), amountsOf({ ...found, pointsPerAud: input.pointsPerAud })];
    return html`${facts([
      ["Points for AUD 1", pointsText(input.pointsPerAud)], ["Before", found.pointsPerAud === null ? none : pointsText(found.pointsPerAud)], ["Starts", startText(start, at)],
      ["Reason", lines(input.reason)],
    ])}
${table(["Figure", "Points", "Before", "After"], (["available", "pending", "reserved", "owed"] as const).map((figure) =>
      [figures[figure].name, pointsText(before[figure].points), aud(before[figure].aud), aud(after[figure].aud)]))}`;
  },
  save: (c, input, requestId) => publishValue(c.get("services"), signedIn(c).subject, input, requestId),
};

const termsChange: Change<TermsInput> = {
  ...settingsChange("terms", "terms"), title: "New terms", checkTitle: "Check the terms", confirm: "Publish",
  start: { terms: "", reason: "" },
  fields: (form) => html`${textArea(form, "terms", "Terms", 10_000, 12)}
${reasonField(form)}`,
  read: (form) => ({ body: form.terms!, reason: form.reason! }),
  check: (_, input) => termsProblem(input),
  async preview(c, input) {
    const { members } = await exposure(c.get("services").db, c.get("services").now());
    return facts([["Members on earlier versions", pointsText(members)], ["Reason", lines(input.reason)], ["Terms", lines(input.body)]]);
  },
  save: (c, input, requestId) => publishTerms(c.get("services"), signedIn(c).subject, input, requestId),
};

const runningChange = (isRunning: boolean): Change<RunningInput> => ({
  ...settingsChange(isRunning ? "start" : "pause", "programme_changes"), confirm: isRunning ? "Start" : "Pause", worksWhileOff: !isRunning,
  title: isRunning ? "Start the programme" : "Pause the programme", checkTitle: isRunning ? "Check the start" : "Check the pause",
  start: { reason: "" },
  fields: reasonField,
  read: (form) => ({ isRunning, reason: form.reason! }),
  check: async (c, input) => runningProblem(c.get("services").db, input, await nextTime(c.get("services").db, "programme_changes", c.get("services").now())),
  async preview(c, input) {
    const { db, now } = c.get("services");
    const at = now();
    const [isRunningNow, start] = await Promise.all([isRunningAt(db, at), nextTime(db, "programme_changes", at)]);
    return facts([["Programme", runningText(isRunning)], ["Now", runningText(isRunningNow)], ["Starts", startText(start, at)], ["Reason", lines(input.reason)]]);
  },
  save: (c, input, requestId) => setRunning(c.get("services"), signedIn(c).subject, input, requestId),
});

const channelText = (settings: ChannelInput | undefined): string =>
  (settings ? `${settings.minimumPoints === 1 ? "At least 1 point" : `At least ${pointsText(settings.minimumPoints)} points`}, fee ${aud(settings.fee)}` : "Closed");
const channelChange: Change<{ channel: Channel; settings: ChannelInput | null; reason: string }> = {
  ...settingsChange("channel", "payout_channels"), title: "Change a payout channel", checkTitle: "Check the payout channel", confirm: "Publish", isForPayouts: true,
  start: { channel: "", action: "", minimumPoints: "", fee: "", reason: "" },
  fields: (form) => html`${choices(form, "channel", "Channel", channels.map((channel) => [channel, channel]))}
${choices(form, "action", "Change", [["open", "Open or change"], ["close", "Close"]])}
${inputField(form, "minimumPoints", "Smallest number of points", html`inputmode="numeric" maxlength="16"`)}
${inputField(form, "fee", "Fee (AUD)", html`inputmode="decimal" maxlength="8"`)}
${reasonField(form)}`,
  read(form) {
    const channel = channels.find((name) => name === form.channel);
    if (!channel) return "payout_channel_unknown";
    if (form.action !== "open" && form.action !== "close") return "payout_action_required";
    if (form.action === "close" && (form.minimumPoints || form.fee)) return "payout_settings_not_needed";
    return { channel, settings: form.action === "close" ? null : { minimumPoints: wholeOf(form.minimumPoints!), fee: amountOf(form.fee!) }, reason: form.reason! };
  },
  check: (_, { channel, settings, reason }) => channelProblem(channel, settings, reason),
  async preview(c, { channel, settings, reason }) {
    const { db, now } = c.get("services");
    const at = now();
    const start = await nextTime(db, "payout_channels", at);
    return facts([
      ["Channel", channel], ["Smallest number of points", settings ? pointsText(settings.minimumPoints) : "Closed"], ["Fee", aud(settings?.fee ?? null)],
      ["Before", channelText((await channelsAt(db, start)).find((open) => open.channel === channel))], ["Starts", startText(start, at)], ["Reason", lines(reason)],
    ]);
  },
  save: (c, { channel, settings, reason }, requestId) => publishChannel(c.get("services"), signedIn(c).subject, channel, settings, reason, requestId),
};

const smallestText = (minimumPoints: number | null): string => (minimumPoints === null ? "Not set" : pointsText(minimumPoints));
const smallestChange: Change<{ minimumPoints: number | null; reason: string }> = {
  ...settingsChange("checkout", "redemption_settings"), title: "Points at checkout", checkTitle: "Check the smallest number", confirm: "Publish",
  start: { action: "", minimumPoints: "", reason: "" },
  fields: (form) => html`${choices(form, "action", "Change", [["set", "Set the number"], ["withdraw", "Withdraw the number"]])}
${inputField(form, "minimumPoints", "Smallest number of points", html`inputmode="numeric" maxlength="16"`)}
${reasonField(form)}`,
  read(form) {
    if (form.action !== "set" && form.action !== "withdraw") return "redemption_action_required";
    if (form.action === "withdraw" && form.minimumPoints) return "redemption_minimum_not_needed";
    return { minimumPoints: form.action === "withdraw" ? null : wholeOf(form.minimumPoints!), reason: form.reason! };
  },
  check: (_, { minimumPoints, reason }) => smallestUseProblem(minimumPoints, reason),
  async preview(c, { minimumPoints, reason }) {
    const { db, now } = c.get("services");
    const at = now();
    const start = await nextTime(db, "redemption_settings", at);
    const [before, pointsPerAud] = await Promise.all([smallestUseAt(db, start), valueAt(db, start)]);
    return facts([
      ["Smallest number of points", smallestText(minimumPoints)], ["AUD", aud(minimumPoints === null ? null : worth(minimumPoints, pointsPerAud))],
      ["Before", smallestText(before)], ["Starts", startText(start, at)], ["Reason", lines(reason)],
    ]);
  },
  save: (c, { minimumPoints, reason }, requestId) => publishSmallestUse(c.get("services"), signedIn(c).subject, minimumPoints, reason, requestId),
};

const fromText = (startsAt: string, createdAt: Date): string => (new Date(startsAt) > createdAt ? ` From ${time(startsAt)}` : "");
const changeText = (change: SettingsChange): Html | string => {
  // Written out by kind, because each one has values of its own.
  if (change.kind === "Programme") return `Programme: ${runningText(change.values.is_running).toLowerCase()}`;
  if (change.kind === "Point value") return `Point value: ${valueText(change.values.points_per_aud)}`;
  if (change.kind === "Terms") return html`<details><summary>Terms: version ${change.values.version}</summary><p class="body">${change.values.body}</p></details>`;
  if (change.kind === "Payout channel") {
    const { channel, minimum_points: minimumPoints, fee } = change.values;
    const text = channelText(minimumPoints === null || fee === null ? undefined : { minimumPoints, fee });
    return `Payout channel: ${channel}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  }
  if (change.kind === "Points at checkout") {
    const { minimum_points: minimumPoints } = change.values;
    return `Points at checkout: ${minimumPoints === null ? "withdrawn" : `at least ${pointsText(minimumPoints)} point${minimumPoints === 1 ? "" : "s"}`}`;
  }
  if (change.kind === "Earning") {
    const { product, provider, basis, rounding, without_breakdown: withoutBreakdown, paid_with_points: paidWithPoints, starts_at: startsAt } = change.values;
    const text = [scopeText(product), provider === null ? "any provider" : providerText(provider), choicesText(basis && { basis, rounding, withoutBreakdown, paidWithPoints }).replace(/^./, (first) => first.toLowerCase())];
    return `Earning: ${text.join(", ")}${fromText(startsAt, change.createdAt)}`;
  }
  const { product, provider, percentage, maximum_points: maximumPoints, starts_at: startsAt } = change.values;
  return `Rule: ${products[product]}, ${provider === null ? "any provider" : providerText(provider)}, ${rateText(percentage, maximumPoints)}${fromText(startsAt, change.createdAt)}`;
};

async function showSettings(c: Ctx) {
  const { db, now, rewardsEnabled } = c.get("services");
  const at = now();
  const shown = numberIn(c, "page") ?? 1;
  const [isRunning, nextRunning, pointsPerAud, nextValue, rules, terms, missing, history, open, earning, smallest, nextSmallest] = await Promise.all([
    isRunningAt(db, at), upcomingRunning(db, at), valueAt(db, at), upcomingValue(db, at), listRules(db, at), currentTerms(db), missingAt(db, at),
    settingsHistory(db, (shown - 1) * pageSize, pageSize + 1), channelsAt(db, at), listEarningSettings(db, at), smallestUseAt(db, at), upcomingSmallestUse(db, at)]);
  const missingText = partsText(missing);
  const saved = noticeIn(c, savedNotices);
  const button = (kind: string, label: string) => (rewardsEnabled || kind === "pause" ? html`<a class="button" href="${settingsArea}/${kind}">${label}</a>` : "");
  return page(c, "Points settings", html`<div class="title"><h1>Settings</h1>${statePill(c, isRunning)}</div>
${areaViews("/settings")}
${saved ? notice(saved) : ""}
<section class="panel"><div class="title"><h2>Programme</h2>${nextRunning?.value ?? isRunning ? button("pause", "Pause") : button("start", "Start")}</div>
${facts([
    ["Now", runningText(isRunning)], ...(nextRunning ? [[`From ${time(nextRunning.from)}`, runningText(nextRunning.value)]] as Facts : []),
    ...(missing.length > 0 ? [["Missing", missingText.charAt(0).toUpperCase() + missingText.slice(1)]] as Facts : []),
  ])}</section>
<section class="panel"><div class="title"><h2>Point value</h2>${button("value", "New point value")}</div>
${facts([["Points for AUD 1", pointsPerAud === null ? none : pointsText(pointsPerAud)], ...(nextValue ? [[`From ${time(nextValue.from)}`, valueText(nextValue.value)]] as Facts : [])])}</section>
<div class="title"><h2>Rules</h2>${button("rule", "New rule")}</div>
${rules.length === 0 ? html`<p>No rules.</p>` : table(["Product", "Provider", "Points", "From"], rules.map(({ product, provider, percentage, maximumPoints, startsAt }) =>
    [products[product], providerText(provider), rateText(percentage, maximumPoints), time(startsAt)]))}
<div class="title"><h2>Earning</h2>${button("earning", "New earning settings")}</div>
${earningTable(earning, !earning.some(({ product, startsAt }) => product === null && startsAt <= at))}
<section class="panel"><div class="title"><h2>Terms</h2>${button("terms", "New terms")}</div>
${terms ? facts([["Version", String(terms.version)], ["Terms", lines(terms.body)]]) : html`<p>No terms.</p>`}</section>
<section class="panel"><div class="title"><h2>Points at checkout</h2>${rewardsEnabled && !arePointsUsable(c.get("services")) ? pill("Switched off", "plain") : ""}${button("checkout", "Change the number")}</div>
${facts([["Smallest number of points", smallestText(smallest)], ...(nextSmallest ? [[`From ${time(nextSmallest.from)}`, smallestText(nextSmallest.value)]] as Facts : [])])}</section>
<div class="title"><h2>Payout channels</h2>${arePayoutsOpen(c.get("services")) ? button("channel", "Change a channel") : ""}</div>
${table(["Channel", "Smallest number of points", "Fee"], channels.map((channel) => {
    const settings = open.find((each) => each.channel === channel);
    return [channel, settings ? pointsText(settings.minimumPoints) : "Closed", aud(settings?.fee ?? null)];
  }))}
<h2 id="history">History</h2>
${history.length === 0 ? html`<p>No changes.</p>` : table(["Change", "Reason", "By", "Time"], history.slice(0, pageSize).map((change) =>
    [changeText(change), written(change.reason), written(change.actor), time(change.createdAt)]))}
${pageLinks((number) => `${settingsArea}?page=${number}`, shown, history.length > pageSize)}`);
}

const customerIn = async (c: Ctx): Promise<Customer> => {
  const customer = await findCustomer(c.get("services").db, pathId(c, "id"));
  if (!customer) throw requestFailed(404);
  return customer;
};
const memberPath = (c: Ctx): string => `${area}/members/${pathId(c, "id")}`;

const adjustment: Change<Adjustment> = {
  title: "Adjust points", checkTitle: "Check the adjustment", confirm: "Adjust", worksWhileOff: true,
  path: (c) => `${memberPath(c)}/adjust`, back: (c) => ({ path: memberPath(c), name: "Member" }),
  saved: (c) => ({ path: `${memberPath(c)}#entries`, name: "Entries" }), done: (c) => `${memberPath(c)}?done=adjusted`,
  start: { points: "", bookingId: "", belowZero: "", reason: "" },
  fields: (form) => html`${inputField(form, "points", "Points (+ or -)", html`maxlength="8" required`)}
${inputField(form, "bookingId", "Booking ID (optional)", html`maxlength="36" spellcheck="false"`)}
<div class="wide"><label class="choice"><input type="checkbox" name="belowZero" value="yes"${form.belowZero === "yes" ? html` checked` : ""}>Below zero</label></div>
${reasonField(form)}`,
  read: (form, c) => ({
    customerId: pathId(c, "id"), points: /^[+−-]?\d{1,7}$/.test(form.points!) ? Number(form.points!.replace("−", "-")) : Number.NaN,
    reason: form.reason!, componentBookingId: form.bookingId!.toLowerCase() || null, mayGoBelowZero: form.belowZero === "yes",
  }),
  isUsed: (c, requestId) => isAdjusted(c.get("services").db, requestId),
  async check(c, input) {
    const planned = await planAdjustment(c.get("services").db, signedIn(c).subject, input);
    return planned.ok ? null : planned.code;
  },
  async preview(c, input) {
    const { customerId, points, reason, componentBookingId } = input;
    const { db, now } = c.get("services");
    const [{ email }, planned, pointsPerAud, names] = await Promise.all([
      customerIn(c), planAdjustment(db, signedIn(c).subject, input), valueAt(db, now()), bookingNames(db, customerId, componentBookingId ? [componentBookingId] : [])]);
    // Something else changed the points since they were checked.
    if (!planned.ok) throw requestFailed(409);
    const { before, pending, available } = planned.plan;
    return facts([
      ["Email", email ?? "None"], ["Customer ID", code(customerId)], ["Points", `${signedText(points)}${pointsPerAud === null ? "" : ` (${aud(worth(points, pointsPerAud))})`}`],
      ["Pending before", withWorth(before.pending, pointsPerAud)], ["Pending after", withWorth(addPoints(before.pending, pending), pointsPerAud)],
      ["Available before", withWorth(before.available, pointsPerAud)], ["Available after", withWorth(addPoints(before.available, available), pointsPerAud)],
      ["Below zero", input.mayGoBelowZero ? "Yes" : "No"], ["Booking", componentBookingId ? names.get(componentBookingId)?.title ?? none : "None"], ["Booking ID", componentBookingId ? code(componentBookingId) : "None"],
      ["Reason", lines(reason)],
    ]);
  },
  save: (c, input, requestId) => adjust(c.get("services"), signedIn(c).subject, input, requestId),
};

const outcomes: Record<AwardOutcome, string> = {
  Earned: "Earned", NotMember: "Not a member", NotRunning: "Programme paused", NoRule: "No points by rule", NoValue: "No point value", NotAud: "Not in AUD", TooSmall: "Amount too small",
  NoBreakdown: "No breakdown",
};

const stateNames: Record<StaffRedemption["status"], [name: string, tone: string]> = { Held: ["Held", "wait"], Taken: ["Used", "good"], Returning: ["Returning", "wait"], Returned: ["Returned", "plain"] };
const redemptionPill = ({ status }: StaffRedemption) => pill(...stateNames[status]);
/** The points used at checkouts, with what became of them. Only staff see the voucher codes. Those who may settle points get a link to it. */
export const redemptionTable = (c: Ctx, redemptions: StaffRedemption[], bookingOf?: (redemption: StaffRedemption) => Html | string) =>
  table([...(bookingOf ? ["Booking"] : []), "State", "Points", "AUD", "Points back", "Voucher code", "Times", "Settled"], redemptions.map((redemption) => {
    const { id, customerId, points, amount, pointsBack, voucherCode, heldAt, takenAt, returningAt, returnedAt, settlement, problem } = redemption;
    const times = ([["Held", heldAt], ["Used", takenAt], ["Return started", returningAt], ["Returned", returnedAt]] as const).flatMap(([step, at]) => (at ? [html`<div>${step} ${time(at)}</div>`] : []));
    const back = pointsBack ?? settlement?.points ?? null;
    const action = problem === null && isRewardsManager(c) ? html` <a class="button" href="${area}/members/${customerId}/redemptions/${id}/settle">Settle</a>` : "";
    return [...(bookingOf ? [bookingOf(redemption)] : []), html`${redemptionPill(redemption)}${action}`, pointsText(points), aud(amount), back === null ? none : pointsText(back), code(voucherCode), html`${times}`,
      settlement ? html`${settlement.actor}, ${time(settlement.createdAt)} ${written(settlement.reason)}` : none];
  }));

/** The points in the address, of the member in the address. */
const redemptionIn = async (c: Ctx): Promise<StaffRedemption> => {
  const redemption = await findStaffRedemption(c.get("services").db, c.get("services").now(), pathId(c, "redemptionId"));
  if (redemption?.customerId !== pathId(c, "id")) throw requestFailed(404);
  return redemption;
};
/** What stands in the way of settling whatever is typed, or has changed since the form was opened. */
const settleRefusals = new Set(["redemption_settled", "redemption_decided", "redemption_under_way", "redemption_case_open", "redemption_changed", "rewards_own_points"]);
const settlementOf = (c: Ctx, form: Form): Settlement => ({
  redemptionId: pathId(c, "redemptionId"), pointsBack: /^\d{1,16}(\.\d{1,3})?$/.test(form.points!) ? Number(form.points) : Number.NaN, reason: form.reason!, mark: form.mark!,
});
const settling: Change<Settlement> = {
  title: "Settle points", checkTitle: "Check the points", confirm: "Settle", worksWhileOff: true,
  path: (c) => `${memberPath(c)}/redemptions/${pathId(c, "redemptionId")}/settle`, back: (c) => ({ path: memberPath(c), name: "Member" }),
  saved: (c) => ({ path: `${memberPath(c)}#redemptions`, name: "Points used" }), done: (c) => `${memberPath(c)}?done=settled`,
  start: { points: "", reason: "" },
  fields: (form) => html`${inputField(form, "points", "Points that go back", html`inputmode="decimal" maxlength="20" required`)}
${reasonField(form)}`,
  seen: { names: ["mark"], now: async (c) => {
    const { mark } = await redemptionIn(c);
    const problem = await settlementProblem(c.get("services").db, c.get("services").now(), signedIn(c).subject, { redemptionId: pathId(c, "redemptionId"), pointsBack: 0, reason: "", mark });
    return problem !== null && settleRefusals.has(problem) ? problem : { mark };
  } },
  read: (form, c) => settlementOf(c, form),
  isUsed: (c, requestId) => isSettled(c.get("services").db, requestId),
  check: (c, input) => settlementProblem(c.get("services").db, c.get("services").now(), signedIn(c).subject, input),
  async preview(c, { pointsBack, reason }) {
    const { db } = c.get("services");
    const [{ email }, redemption] = await Promise.all([customerIn(c), redemptionIn(c)]);
    const { customerId, componentId, points, amount, voucherCode } = redemption;
    const [{ available }, names] = await Promise.all([balanceOf(db, customerId), bookingNames(db, customerId, [componentId])]);
    // By what they were worth at the checkout. What is kept is the rest, so that both add up to what was used.
    const back = Math.round(toCents(amount) * pointsBack / points);
    const withAmount = (some: number, cents: number) => `${pointsText(some)} (${aud(fromCents(cents))})`;
    return facts([
      ["Email", email ?? "None"], ["Customer ID", code(customerId)], ["Booking", names.get(componentId)?.title ?? none], ["Booking ID", code(componentId)], ["State", redemptionPill(redemption)],
      ["Points used", withAmount(points, toCents(amount))], ["Points back", withAmount(pointsBack, back)], ["Points kept", withAmount(addPoints(points, -pointsBack), toCents(amount) - back)],
      ["Available before", pointsText(available)], ["Available after", pointsText(addPoints(available, pointsBack))],
      ["Voucher code", code(voucherCode)], ["Voucher", pointsBack > 0 ? "Switched off" : "Unchanged"], ["Reason", lines(reason)],
    ]);
  },
  save: (c, input, requestId) => settle(c.get("services"), signedIn(c).subject, input, requestId),
  refused: (c, _, problem) => (settleRefusals.has(problem) ? showMember(c, [messages[problem]!, true], 409) : null),
};

const memberNotices: Record<string, Notice> = { adjusted: ["The balance is corrected."], settled: ["The points are settled."] };

async function showMember(c: Ctx, shown = noticeIn(c, memberNotices), status: 200 | 409 = 200) {
  const { db, now } = c.get("services");
  const { id, email, hasJoined, isClosed } = await customerIn(c);
  console.info(JSON.stringify({ message: "staff member viewed points member", subject: signedIn(c).subject, customerId: id }));
  const [entriesPage, bookingsPage, redemptionsPage] = [numberIn(c, "entries") ?? 1, numberIn(c, "bookings") ?? 1, numberIn(c, "redemptions") ?? 1];
  const [balance, reservedAud, pointsPerAud, { total, events }, entries, redemptions, bookings, esims] = await Promise.all([
    balanceOf(db, id), reservedAudOf(db, id), valueAt(db, now()), membershipHistory(db, id, pageSize), memberEntries(db, id, (entriesPage - 1) * pageSize, pageSize + 1),
    listRedemptions(db, now(), { customerId: id }, (redemptionsPage - 1) * pageSize, pageSize + 1),
    // What somebody booked who never joined is no business of the programme.
    hasJoined ? judgedBookings(db, id, (bookingsPage - 1) * pageSize, pageSize + 1) : [], hasJoined ? judgedEsims(db, id, pageSize) : []]);
  const [shownEntries, shownRedemptions, shownBookings] = [entries.slice(0, pageSize), redemptions.slice(0, pageSize), bookings.slice(0, pageSize)];
  const names = await bookingNames(db, id, [...shownEntries, ...shownRedemptions, ...shownBookings].flatMap(({ componentId }) => componentId ?? []));
  const newest = events[0];
  /** Only those who can open a booking get a link to it. One that is gone has only its ID left. */
  const bookingLink = (componentId: string | null) => {
    if (componentId === null) return none;
    const booking = names.get(componentId);
    return !booking ? code(componentId) : isAgent(c) ? html`<a href="/staff/bookings/${booking.checkoutId}">${booking.title}</a>` : written(booking.title);
  };
  const path = `${area}/members/${id}`;
  return page(c, "Member", html`<p><a href="${area}/members">Members</a></p>
<div class="title"><h1>Member</h1>${isClosed ? pill("Closed", "plain") : !newest ? pill("Not a member", "plain") : newest.action === "Joined" ? pill("Member", "good") : pill("Left", "plain")}</div>
${shown ? notice(shown) : ""}
<section class="panel">${facts([
    ["Email", email ?? "None"], ["Customer ID", code(id)], ...(newest ? [[newest.action === "Joined" ? "Member since" : "Left", time(newest.createdAt)]] as Facts : []),
    ["Available", withWorth(balance.available, pointsPerAud)], ["Pending", withWorth(balance.pending, pointsPerAud)], ["Reserved", pointsPerAud === null ? pointsText(balance.reserved) : `${pointsText(balance.reserved)} (${aud(reservedAud)})`],
  ])}</section>
${hasJoined && !isClosed ? html`<h2>Adjust points</h2>
${formPanel(`${path}/adjust`, newForm(c, adjustment.start), adjustment.fields!(adjustment.start))}` : ""}
<h2 id="entries">Entries</h2>
${shownEntries.length === 0 ? html`<p>No entries.</p>` : table(["No.", "Kind", "Available", "Pending", "Reserved", "Booking", "Details", "By", "Time"], shownEntries.map((entry) => [
    String(entry.number), entry.kind, signedText(entry.available), signedText(entry.pending), signedText(entry.reserved), entry.esimOrder ? `eSIM ${entry.esimOrder}` : bookingLink(entry.componentId),
    entry.reason ? written(entry.reason) : entry.percentage !== null && entry.counted !== null ? `${entry.percentage}% of ${aud(entry.counted)}`
      : entry.usedAud !== null ? `Points at checkout, ${aud(entry.usedAud)}` : none, entry.actor ? written(entry.actor) : none, time(entry.createdAt),
  ]))}
${pageLinks((number) => `${path}?entries=${number}`, entriesPage, entries.length > pageSize)}
${!hasJoined ? "" : html`<h2 id="redemptions">Points used</h2>
${shownRedemptions.length === 0 ? html`<p>No points used.</p>` : redemptionTable(c, shownRedemptions, ({ componentId }) => bookingLink(componentId))}
${pageLinks((number) => `${path}?redemptions=${number}`, redemptionsPage, redemptions.length > pageSize)}
<h2>Paid bookings</h2>
${shownBookings.length === 0 ? html`<p>No paid bookings.</p>` : table(["Booking", "Booking ID", "Price", "Taxes", "Fees", "Coupon", "Paid with points", "Paid", "Counted", "Percentage", "Points", "Result", "Time"], shownBookings.map(({ componentId, percentage, points, outcome, createdAt, ...amounts }) => {
    const name = names.get(componentId);
    const money = (amount: number | null) => (name && amount !== null ? displayMoney(name.currency, amount) : none);
    return [name ? bookingLink(componentId) : none, code(componentId), money(amounts.price), money(amounts.taxes), money(amounts.fees), money(amounts.coupon), money(amounts.pointsValue), money(amounts.paid), money(amounts.counted),
      percentage === null ? none : `${percentage}%`, points === null ? none : pointsText(points), outcomes[outcome], time(createdAt)];
  }))}
${pageLinks((number) => `${path}?bookings=${number}`, bookingsPage, bookings.length > pageSize)}
${esims.length === 0 ? "" : html`<h2>Paid eSIMs</h2>${table(["Order", "Paid", "Counted", "Percentage", "Points", "For each eSIM", "Result", "Time"], esims.map(({ reference, paid, counted, percentage, points, shares, outcome, createdAt }) =>
    [reference, paid === null ? none : aud(paid), counted === null ? none : aud(counted), percentage === null ? none : `${percentage}%`, points === null ? none : pointsText(points), points ? shares!.map(pointsText).join(", ") : none, outcomes[outcome], time(createdAt)]))}`}`}
<h2>Membership</h2>
${total > events.length ? html`<p class="meta">Newest ${events.length} of ${total}</p>` : ""}
${events.length === 0 ? html`<p>No changes.</p>` : table(["Change", "Terms", "Time"], events.map(({ action, termsVersion, createdAt }) =>
    [action, termsVersion === null ? none : `Version ${termsVersion}`, time(createdAt)]))}`, status);
}

export const rewardsPages = new Hono<AppEnv>()
  .get("/", showOverview)
  .get("/members", showMembers)
  .post("/members", findMember)
  .get("/members/:id", (c) => showMember(c))
  .use("/members/:id/adjust/*", async (c, next) => {
    if (!(await customerIn(c)).hasJoined) throw requestFailed(404);
    await next();
  })
  .route("/members/:id/adjust", changePages(adjustment))
  .use("/members/:id/redemptions/:redemptionId/settle/*", async (c, next) => {
    await redemptionIn(c);
    await next();
  })
  .route("/members/:id/redemptions/:redemptionId/settle", changePages(settling))
  .get("/settings", showSettings)
  .route("/settings/rule", changePages(ruleChange))
  .route("/settings/earning", changePages(earningChange))
  .route("/settings/value", changePages(valueChange))
  .route("/settings/terms", changePages(termsChange))
  .route("/settings/channel", changePages(channelChange))
  .route("/settings/checkout", changePages(smallestChange))
  .route("/settings/start", changePages(runningChange(true)))
  .route("/settings/pause", changePages(runningChange(false)));
