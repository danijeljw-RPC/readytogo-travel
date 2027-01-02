import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { formatDate, time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { type AirlineLinkInput, type AirlineLinks, airlineLinksOf, allAirlineLinks, saveAirlineLinks } from "../booking/airline-links.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { type Html, type Notice, notice, noticeIn, page, pill, table, words } from "./layout.ts";
import { none } from "./rewards.ts";

// Where customers check in with each airline.

const area = "/staff/suppliers/airline-links";
const problems: Record<string, string> = {
  airline_invalid: "Enter the two-character code of the airline.", airline_used: "This airline is already here.", name_invalid: "Enter a name of up to 100 characters.",
  website_invalid: "Enter the airline's domain, such as example.com.", url_invalid: "Enter addresses that start with https://, are on the airline's domain, and have no ? or #.", url_missing: "Enter at least one address.",
  evidence_invalid: "Enter where you found them, in up to 500 characters.", verified_invalid: "Enter the day when you opened them, today at the latest.", links_changed: "Somebody else changed it. Check it, then try again.",
};
const notices: Record<string, Notice> = { saved: ["Saved."] };
const fields: [keyof AirlineLinkInput, string, string, boolean][] = [
  ["name", "Name", "text", true], ["website", "Domain of its website", "text", true], ["checkInUrl", "Check-in page", "url", false], ["manageUrl", "Manage booking page", "url", false],
  ["evidence", "Where you found them", "text", true], ["verifiedOn", "Opened on", "date", true],
];
const typedOf = (one: AirlineLinks): AirlineLinkInput => ({ ...one, checkInUrl: one.checkInUrl ?? "", manageUrl: one.manageUrl ?? "" });
const state = ({ isShown }: AirlineLinks): Html => (isShown ? pill("Shown", "good") : pill("Not shown", "plain"));
const address = (url: string | null) => (url ? html`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>` : none);

async function showAll(c: Ctx) {
  const saved = noticeIn(c, notices);
  return page(c, "Airline links", html`<p><a href="/staff/suppliers">Suppliers</a></p>
<div class="title"><h1>Airline links</h1><a class="button" href="${area}/new">Add an airline</a></div>
${saved ? notice(saved) : ""}
${table(["Airline", "Check-in", "Manage booking", "Opened on", ""], (await allAirlineLinks(c.get("services").db)).map((one) => [
    html`<a href="${area}/${one.airline}">${one.name} (${one.airline})</a>`, address(one.checkInUrl), address(one.manageUrl), formatDate(one.verifiedOn), state(one)]))}`);
}

async function showOne(c: Ctx, problem?: string, typed?: AirlineLinkInput, isShown?: boolean) {
  const key = c.req.param("airline")!;
  const isNew = key === "new";
  const past = isNew ? [] : await airlineLinksOf(c.get("services").db, key, 20);
  const [current] = past;
  if (!isNew && !current) throw requestFailed(404);
  const values = typed ?? (current ? typedOf(current) : undefined);
  const title = current ? `${current.name} (${current.airline})` : "Add an airline";
  return page(c, title, html`<p><a href="${area}">Airline links</a></p>
<h1>${title}</h1>
${problem ? notice([problems[problem] ?? words(problem), true]) : ""}
<form class="panel" method="post"><input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="seen" value="${current?.id ?? 0}">
${isNew ? html`<label for="airline">Airline code</label><input id="airline" name="airline" value="${values?.airline ?? ""}" maxlength="2" autocomplete="off" spellcheck="false" required>` : ""}
${fields.map(([name, label, type, isRequired]) => html`<label for="${name}">${label}${isRequired ? "" : " (optional)"}</label><input id="${name}" name="${name}" type="${type}" value="${values?.[name] ?? ""}" maxlength="500" autocomplete="off"${isRequired ? html` required` : ""}>`)}
<label for="to">Show them to customers</label><select id="to" name="to"><option value="hidden">No</option><option value="shown"${isShown ?? current?.isShown ? html` selected` : ""}>Yes</option></select>
<button class="primary" type="submit">Save</button></form>
${past.length === 0 ? "" : html`<h2>Changes</h2>${table(["", "Check-in", "Manage booking", "Evidence", "Opened on", "When", "Who"], past.map((one) =>
    [state(one), one.checkInUrl ?? none, one.manageUrl ?? none, one.evidence, formatDate(one.verifiedOn), time(one.createdAt), one.createdBy]))}`}`,
  problem === "links_changed" ? 409 : problem ? 400 : 200);
}

async function save(c: Ctx) {
  const key = c.req.param("airline")!;
  const isNew = key === "new";
  const { form, seen, to, ...rest } = await readForm(c, ["form", "seen", "to", "airline", ...fields.map(([name]) => name)] as const);
  if (!["shown", "hidden"].includes(to) || !/^\d{1,15}$/.test(seen)) throw requestFailed(400);
  const { db } = c.get("services");
  if (!isNew && !(await airlineLinksOf(db, key, 1)).length) throw requestFailed(404);
  const typed = { ...rest, airline: isNew ? rest.airline.toUpperCase() : key, website: rest.website.toLowerCase() } as AirlineLinkInput;
  const { subject } = signedIn(c);
  const isShown = to === "shown";
  const problem = await saveAirlineLinks(c.get("services"), typed, { isShown, seen: Number(seen), requestId: requestIdFor(form, subject, [seen, to, typed]), subject });
  if (problem) return showOne(c, isNew && problem === "links_changed" ? "airline_used" : problem, typed, isShown);
  console.info(JSON.stringify({ message: "airline links changed", subject, airline: typed.airline, isShown }));
  return c.redirect(`${area}?done=saved`, 303);
}

export const airlineLinkPages = new Hono<AppEnv>().get("/", showAll).get("/:airline", (c) => showOne(c)).post("/:airline", save);
