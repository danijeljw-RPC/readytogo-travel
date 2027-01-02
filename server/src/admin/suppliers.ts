import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { formatDate, time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { type Capability, type Environment } from "../search/capabilities.ts";
import { type Answer, approvals, currentAnswers, isQuestion, openQuestions, pastAnswers, type QuestionKey, questions, saveAnswer, type Sold, textOf } from "../search/launch.ts";
import {
  type Block, canBeSwitched, currentBlocks, currentSwitches, environments, type Feature, features, isFeature, markets, pastBlocks, pastSwitches, setBlock, setSwitch, soldAs, type Switch,
} from "../search/selling.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { code, empty, type Html, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";
import { saveDeskForm, showDesk } from "./service-desk.ts";

// What we sell from travel suppliers, and the stop for all of it.

const area = "/staff/suppliers";
const environmentNames: Record<Environment, string> = { Sandbox: "Test", Production: "Live" };
const messages: Record<string, string> = {
  reason_invalid: "Enter a reason of up to 500 characters.", evidence_invalid: "Enter what says that our account may sell it, of up to 500 characters.",
  verified_invalid: "Enter the day it was checked. It cannot be in the future.", switch_changed: "Somebody else changed it. Check it, then try again.", feature_unavailable: "This cannot be switched on.",
  answers_missing: "Nuitée's answers for this product are not complete.", answer_invalid: "Enter the answer, of up to 2,000 characters.",
  block_invalid: "Enter the two-character code of an airline, or the supplier's ID of a hotel.",
};
const notices: Record<string, Notice> = { saved: ["Saved."], stopped: ["Nothing more is sold."], resumed: ["Selling again."] };
const messageFor = (problem: string) => notice([messages[problem] ?? words(problem), true]);
const featureName = (feature: string) => (isFeature(feature) ? features[feature].name : feature === "All" ? "Everything" : words(feature));
const supplierName = (provider: string | null) => (provider === LITEAPI ? "Nuitée" : provider ?? "All");

const [market] = markets;
const environmentIn = (c: Ctx): Environment => {
  const found = environments.find((one) => one.toLowerCase() === c.req.param("environment"));
  if (!found) throw requestFailed(404);
  return found;
};
const switchOf = (switches: readonly Switch[], environment: Environment, provider: string | null, feature: string) =>
  switches.find((one) => one.environment === environment && one.market === market && one.provider === provider && one.feature === feature);
const isStopped = (switches: readonly Switch[], environment: Environment) => switchOf(switches, environment, null, "All")?.isOn === false;
const reasonBox = (id: string) => html`<label for="${id}">Reason</label><input id="${id}" name="reason" maxlength="500" autocomplete="off" required>`;

const isSold = (feature: Feature): feature is Sold => (Object.values(soldAs) as Feature[]).includes(feature);
function environmentPart(environment: Environment, switches: readonly Switch[], connected: readonly Capability[], isCurrent: boolean, open: Awaited<ReturnType<typeof openQuestions>>): Html {
  const stopped = isStopped(switches, environment);
  const key = environment.toLowerCase();
  const stop = switchOf(switches, environment, null, "All");
  const state = (feature: Feature, provider: string, one: Switch | undefined) => {
    if (!features[feature].isBuilt) return pill("Not available", "plain");
    if (!one?.isOn) return pill("Off", "plain");
    if (stopped) return pill("Stopped", "bad");
    if (environment === "Production" && isSold(feature) && open[feature].length > 0) return pill("Waiting for answers", "bad");
    return isCurrent && connected.some((capability) => capability.provider === provider && soldAs[capability.product] === (isSold(feature) ? feature : "Flights") && capability.environment === environment) ? pill("On", "good") : pill("On, not connected", "wait");
  };
  return html`<h2>${environmentNames[environment]}</h2>
${stopped ? notice([`Stopped by ${stop!.createdBy}, ${time(stop!.createdAt)}: ${stop!.reason}`, true]) : ""}
${table(["Product", "Supplier", "State", "Evidence", "Checked", ""], Object.entries(features).flatMap(([feature, { name, providers }]) => providers.map((provider) => {
    const one = switchOf(switches, environment, provider, feature);
    return [name, supplierName(provider), state(feature as Feature, provider, one), one?.isOn ? one.evidence ?? none : none, one?.isOn && one.verifiedOn ? formatDate(one.verifiedOn) : none,
      canBeSwitched(feature as Feature, provider, environment) ? html`<a href="${area}/${key}/${provider.toLowerCase()}/${feature}">Change</a>` : ""];
  })))}
<p><a class="button" href="${area}/${key}/desk">Nuitée's service desk</a></p>
<details><summary>${stopped ? "Sell again" : "Stop selling everything"}</summary><form class="panel" method="post" action="${area}/${key}/${stopped ? "resume" : "stop"}"><input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="seen" value="${stop?.id ?? 0}">
${reasonBox(`stop-${key}`)}<button class="primary" type="submit">${stopped ? "Sell again" : "Stop selling"}</button></form></details>`;
}

const isIn = (group: object, key: string) => Object.hasOwn(group, key);
function answersPart(answers: readonly Answer[], group: typeof questions | typeof approvals, title: string, [good, bad]: [string, string]): Html {
  const rows = (Object.keys(group) as QuestionKey[]).map((key) => {
    const one = answers.find(({ question }) => question === key);
    const sold = isIn(questions, key) ? questions[key as keyof typeof questions].neededFor.map((feature) => featureName(feature)).join(", ") : null;
    return [textOf(key), ...(sold === null ? [] : [sold]), one ? pill(one.isEnough ? good : bad, one.isEnough ? "good" : "bad") : pill("Open", "wait"), one?.answer ?? none, one ? `${one.evidence}, ${formatDate(one.answeredOn)}` : none,
      html`<a href="${area}/answers/${key}">Change</a>`];
  });
  return html`<h2>${title}</h2>${table(["Question", ...(group === questions ? ["Needed for"] : []), "State", "Answer", "Evidence", ""], rows)}`;
}

const blockForm = ({ id, environment, provider, kind, code: name }: Block) => html`<form class="lookup" method="post" action="${area}/${environment.toLowerCase()}/blocks"><input type="hidden" name="form" value="${crypto.randomUUID()}">
<input type="hidden" name="provider" value="${provider!}"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="code" value="${name}"><input type="hidden" name="to" value="sell">
<label for="reason-${id}">Reason</label><div><input id="reason-${id}" name="reason" maxlength="500" autocomplete="off" required><button type="submit">Sell again</button></div></form>`;
const kindNames = { Airline: "Airline", Hotel: "Hotel" } as const;

async function showAll(c: Ctx, problem?: string) {
  const { db, suppliers } = c.get("services");
  const [switches, blocks, past, pastBlocked] = [await currentSwitches(db), await currentBlocks(db), await pastSwitches(db, 50), await pastBlocks(db, 50)];
  const [answers, open] = [await currentAnswers(db), await openQuestions(db)];
  const saved = noticeIn(c, notices);
  const changes = [
    ...past.map((one) => ({ ...one, what: `${featureName(one.feature)}${one.provider ? `, ${supplierName(one.provider)}` : ""}`, to: one.feature === "All" ? (one.isOn ? "Selling again" : "Stopped") : one.isOn ? "On" : "Off" })),
    ...pastBlocked.map((one) => ({ ...one, what: `${kindNames[one.kind]} ${one.code}, ${supplierName(one.provider)}`, to: one.isBlocked ? "Not sold" : "Sold again" })),
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id).slice(0, 50);
  const ordered = [suppliers.environment, ...environments.filter((one) => one !== suppliers.environment)];
  return page(c, "Suppliers", html`<div class="title"><h1>Suppliers</h1><a class="button" href="${area}/programmes">Loyalty programmes</a> <a class="button" href="${area}/airline-links">Airline links</a></div>
${problem ? messageFor(problem) : saved ? notice(saved) : ""}
${ordered.map((environment) => environmentPart(environment, switches, suppliers.capabilities, environment === suppliers.environment, open))}
${answersPart(answers, questions, "Before selling live", ["Answered", "Not enough"])}
${answersPart(answers, approvals, "Approvals", ["Approved", "Refused"])}
<h2>Not sold</h2>
${blocks.length === 0 ? empty("Every airline and hotel is sold.") : table(["", "Airline or hotel", "Supplier", "Where", "Reason", "Since", ""], blocks.map((one) => [
    kindNames[one.kind], code(one.code), supplierName(one.provider), environmentNames[one.environment], one.reason, `${time(one.createdAt)}, ${one.createdBy}`, blockForm(one)]))}
<details><summary>Stop selling an airline or hotel</summary>${environments.map((environment) => html`<form class="panel" method="post" action="${area}/${environment.toLowerCase()}/blocks"><input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="to" value="stop">
<h3>${environmentNames[environment]}</h3>
<label for="provider-${environment}">Supplier</label><select id="provider-${environment}" name="provider">${[LITEAPI, DUFFEL].map((provider) => html`<option value="${provider}">${supplierName(provider)}</option>`)}</select>
<label for="kind-${environment}">What</label><select id="kind-${environment}" name="kind"><option value="Airline">Airline</option><option value="Hotel">Hotel</option></select>
<label for="code-${environment}">Airline code or hotel ID</label><input id="code-${environment}" name="code" maxlength="100" autocomplete="off" spellcheck="false" required>
${reasonBox(`block-${environment}`)}<button class="primary" type="submit">Stop selling</button></form>`)}</details>
<h2>Changes</h2>
${changes.length === 0 ? empty("Nothing was changed yet.") : table(["What", "Where", "Changed to", "Reason", "When", "Who"], changes.map((one) => [one.what, environmentNames[one.environment], one.to, one.reason, time(one.createdAt), one.createdBy]))}`,
  problem === "switch_changed" ? 409 : problem ? 400 : 200);
}

const targetIn = (c: Ctx) => {
  const [environment, name] = [environmentIn(c), c.req.param("feature") ?? ""];
  const provider = [LITEAPI, DUFFEL].find((one) => one.toLowerCase() === c.req.param("provider"));
  if (!provider || !isFeature(name) || !canBeSwitched(name, provider, environment)) throw requestFailed(404);
  return { environment, provider, feature: name };
};

async function showSwitch(c: Ctx, problem?: string, typed: { evidence?: string; verifiedOn?: string; reason?: string } = {}) {
  const { environment, provider, feature } = targetIn(c);
  const one = switchOf(await currentSwitches(c.get("services").db), environment, provider, feature);
  const title = `${features[feature].name}, ${supplierName(provider)}`;
  return page(c, title, html`<p><a href="${area}">Suppliers</a></p>
<h1>${title}</h1>
<p>${environmentNames[environment]} ${one?.isOn ? pill("On", "good") : pill("Off", "plain")}</p>
${problem ? messageFor(problem) : ""}
<form class="panel" method="post"><input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="seen" value="${one?.id ?? 0}"><input type="hidden" name="to" value="${one?.isOn ? "off" : "on"}">
${one?.isOn ? "" : html`<label for="evidence">What says that our account may sell it</label><input id="evidence" name="evidence" value="${typed.evidence ?? one?.evidence ?? ""}" maxlength="500" autocomplete="off" required>
<label for="verifiedOn">Checked on</label><input id="verifiedOn" name="verifiedOn" type="date" value="${typed.verifiedOn ?? ""}" required>`}
<label for="reason">Reason</label><input id="reason" name="reason" value="${typed.reason ?? ""}" maxlength="500" autocomplete="off" required>
<button class="primary" type="submit">${one?.isOn ? "Switch off" : "Switch on"}</button></form>`, problem === "switch_changed" ? 409 : problem ? 400 : 200);
}

async function showAnswer(c: Ctx, problem?: string, typed: { answer?: string; evidence?: string; answeredOn?: string; isEnough?: string } = {}) {
  const key = c.req.param("question") ?? "";
  if (!isQuestion(key)) throw requestFailed(404);
  const past = await pastAnswers(c.get("services").db, key, 20);
  const [good, bad] = isIn(approvals, key) ? ["Approved", "Refused"] : ["Yes", "No"];
  const option = (value: string, name: string) => html`<option value="${value}"${typed.isEnough === value ? html` selected` : ""}>${name}</option>`;
  return page(c, "Answer", html`<p><a href="${area}">Suppliers</a></p>
<h1>${textOf(key)}</h1>
${problem ? messageFor(problem) : ""}
<form class="panel" method="post"><input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="seen" value="${past[0]?.id ?? 0}">
<label for="answer">Answer</label><textarea id="answer" name="answer" rows="5" maxlength="2000" required>${typed.answer ?? ""}</textarea>
<label for="evidence">Where it is written</label><input id="evidence" name="evidence" value="${typed.evidence ?? ""}" maxlength="500" autocomplete="off" required>
<label for="answeredOn">Answered on</label><input id="answeredOn" name="answeredOn" type="date" value="${typed.answeredOn ?? ""}" required>
<label for="isEnough">${isIn(approvals, key) ? "Decision" : "Can we sell with this answer?"}</label><select id="isEnough" name="isEnough" required><option value=""></option>${option("yes", good!)}${option("no", bad!)}</select>
<button class="primary" type="submit">Save</button></form>
${past.length === 0 ? "" : html`<h2>Answers so far</h2>${table(["Answer", "", "Evidence", "Answered", "When", "Who"], past.map((one) => [one.answer, one.isEnough ? good! : bad!, one.evidence, formatDate(one.answeredOn), time(one.createdAt), one.createdBy]))}`}`,
  problem === "switch_changed" ? 409 : problem ? 400 : 200);
}
async function saveAnswerForm(c: Ctx) {
  const question = c.req.param("question") ?? "";
  if (!isQuestion(question)) throw requestFailed(404);
  const form = await readForm(c, ["form", "seen", "answer", "evidence", "answeredOn", "isEnough"] as const);
  if (!["yes", "no"].includes(form.isEnough)) throw requestFailed(400);
  const { subject } = signedIn(c);
  const problem = await saveAnswer(c.get("services"), { ...form, question, isEnough: form.isEnough === "yes", seen: seenIn(form.seen) }, requestIdFor(form.form, subject, [question, form]), subject);
  if (problem) return showAnswer(c, problem, form);
  logChange(c, { question, isEnough: form.isEnough === "yes" });
  return c.redirect(`${area}?done=saved`, 303);
}

const seenIn = (typed: string): number => {
  if (!/^\d{1,15}$/.test(typed)) throw requestFailed(400);
  return Number(typed);
};
const logChange = (c: Ctx, change: object) => console.info(JSON.stringify({ message: "supplier selling changed", subject: signedIn(c).subject, ...change }));

async function saveSwitch(c: Ctx) {
  const { environment, provider, feature } = targetIn(c);
  const form = await readForm(c, ["form", "seen", "to", "evidence", "verifiedOn", "reason"] as const);
  if (!["on", "off"].includes(form.to)) throw requestFailed(400);
  const { subject } = signedIn(c);
  const problem = await setSwitch(c.get("services"), {
    environment, market, target: { provider, feature }, isOn: form.to === "on", evidence: form.evidence, verifiedOn: form.verifiedOn, seen: seenIn(form.seen),
  }, { requestId: requestIdFor(form.form, subject, [environment, provider, feature, form]), subject, reason: form.reason });
  if (problem) return showSwitch(c, problem, form);
  logChange(c, { environment, provider, feature, isOn: form.to === "on" });
  return c.redirect(`${area}?done=saved`, 303);
}

const stopOrResume = (isOn: boolean) => async (c: Ctx) => {
  const environment = environmentIn(c);
  const form = await readForm(c, ["form", "seen", "reason"] as const);
  const { subject } = signedIn(c);
  const problem = await setSwitch(c.get("services"), { environment, market, target: null, isOn, evidence: "", verifiedOn: "", seen: seenIn(form.seen) },
    { requestId: requestIdFor(form.form, subject, [environment, isOn, form]), subject, reason: form.reason });
  if (problem) return showAll(c, problem);
  logChange(c, { environment, feature: "All", isOn });
  return c.redirect(`${area}?done=${isOn ? "resumed" : "stopped"}`, 303);
};

async function saveBlock(c: Ctx) {
  const environment = environmentIn(c);
  const form = await readForm(c, ["form", "provider", "kind", "code", "to", "reason"] as const);
  if (!["stop", "sell"].includes(form.to)) throw requestFailed(400);
  const { subject } = signedIn(c);
  const block = { environment, provider: form.provider, kind: form.kind, code: form.kind === "Airline" ? form.code.toUpperCase() : form.code, isBlocked: form.to === "stop" };
  const problem = await setBlock(c.get("services"), block, { requestId: requestIdFor(form.form, subject, [environment, form]), subject, reason: form.reason });
  if (problem) return showAll(c, problem);
  logChange(c, block);
  return c.redirect(`${area}?done=saved`, 303);
}

export const supplierPages = new Hono<AppEnv>()
  .get("/", (c) => showAll(c))
  .get("/answers/:question", (c: Context<AppEnv>) => showAnswer(c))
  .post("/answers/:question", (c: Context<AppEnv>) => saveAnswerForm(c))
  .post("/:environment/stop", (c: Context<AppEnv>) => stopOrResume(false)(c))
  .post("/:environment/resume", (c: Context<AppEnv>) => stopOrResume(true)(c))
  .post("/:environment/blocks", (c: Context<AppEnv>) => saveBlock(c))
  .get("/:environment/desk", (c: Context<AppEnv>) => showDesk(c))
  .post("/:environment/desk", (c: Context<AppEnv>) => saveDeskForm(c))
  .get("/:environment/:provider/:feature", (c: Context<AppEnv>) => showSwitch(c))
  .post("/:environment/:provider/:feature", (c: Context<AppEnv>) => saveSwitch(c));
