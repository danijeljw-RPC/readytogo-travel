import type { Context } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { formatDate, time } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { type Desk, desksOf, type DeskInput, saveDesk } from "../booking/service-desk.ts";
import type { Environment } from "../search/capabilities.ts";
import { readForm, requestIdFor } from "./forms.ts";
import { type Html, notice, page, pill, table, words } from "./layout.ts";

// How customers reach Nuitée's desk about their flights.

const names: Record<Environment, string> = { Sandbox: "Test", Production: "Live" };
const problems: Record<string, string> = {
  desk_email_invalid: "Enter four email addresses.", desk_phone_invalid: "Enter the phone number with its country code, such as +61 2 5550 0100.",
  desk_details_invalid: "Enter the name, hours, languages and who of ours takes over.", desk_fee_invalid: "Enter the fee and its three-letter currency, or leave both empty.",
  desk_evidence_invalid: "Enter where this was agreed, of up to 500 characters.", verified_invalid: "Enter the day it was checked. It cannot be in the future.", switch_changed: "Somebody else changed it. Check it, then try again.",
};
const fields: [keyof DeskInput, string, string, boolean][] = [
  ["name", "Name that customers see", "text", true], ["email", "Email, two days or more before the flight", "email", true], ["soonEmail", "Email, less than two days before", "email", true],
  ["travellingEmail", "Email during the trip", "email", true], ["urgentEmail", "Email for urgent help at the airport", "email", true], ["urgentPhone", "Phone for urgent help at the airport", "tel", false],
  ["hours", "Hours", "text", true], ["languages", "Languages", "text", true], ["feeAmount", "Fee for a change that the customer wants", "text", false], ["feeCurrency", "Currency of the fee", "text", false],
  ["escalation", "Who of ours takes over", "text", true], ["evidence", "Where this was agreed", "text", true], ["verifiedOn", "Checked on", "date", true],
];
const typedOf = (desk: Desk): DeskInput => ({ ...desk, urgentPhone: desk.urgentPhone ?? "", feeAmount: desk.feeAmount === null ? "" : String(desk.feeAmount), feeCurrency: desk.feeCurrency ?? "" });

const environmentIn = (c: Ctx): Environment => {
  const found = (Object.keys(names) as Environment[]).find((one) => one.toLowerCase() === c.req.param("environment"));
  if (!found) throw requestFailed(404);
  return found;
};

export async function showDesk(c: Context<AppEnv>, problem?: string, typed?: DeskInput): Promise<Response> {
  const environment = environmentIn(c);
  const past = await desksOf(c.get("services").db, environment, 20);
  const [desk] = past;
  const values = typed ?? (desk ? typedOf(desk) : undefined);
  const state = (one: Desk | undefined): Html => (one?.isShown ? pill("Shown", "good") : pill("Not shown", "plain"));
  return page(c, "Nuitée's service desk", html`<p><a href="/staff/suppliers">Suppliers</a></p>
<h1>Nuitée's service desk</h1>
<p>${names[environment]} ${state(desk)}</p>
${problem ? notice([problems[problem] ?? words(problem), true]) : ""}
<form class="panel" method="post"><input type="hidden" name="form" value="${crypto.randomUUID()}"><input type="hidden" name="seen" value="${desk?.id ?? 0}">
${fields.map(([name, label, type, isRequired]) => html`<label for="${name}">${label}${isRequired ? "" : " (optional)"}</label><input id="${name}" name="${name}" type="${type}" value="${values?.[name] ?? ""}" maxlength="500" autocomplete="off"${isRequired ? html` required` : ""}>`)}
<label for="to">Show it to customers</label><select id="to" name="to"><option value="hidden">No</option><option value="shown"${desk?.isShown ? html` selected` : ""}>Yes</option></select>
<button class="primary" type="submit">Save</button></form>
${past.length === 0 ? "" : html`<h2>Changes</h2>${table(["", "Email", "Phone", "Evidence", "Checked", "When", "Who"], past.map((one) => [state(one), one.email, one.urgentPhone ?? "", one.evidence, formatDate(one.verifiedOn), time(one.createdAt), one.createdBy]))}`}`,
  problem === "switch_changed" ? 409 : problem ? 400 : 200);
}

export async function saveDeskForm(c: Context<AppEnv>): Promise<Response> {
  const environment = environmentIn(c);
  const { form, seen, to, ...typed } = await readForm(c, ["form", "seen", "to", ...fields.map(([name]) => name)] as const);
  if (!["shown", "hidden"].includes(to) || !/^\d{1,15}$/.test(seen)) throw requestFailed(400);
  const { subject } = signedIn(c);
  const isShown = to === "shown";
  const problem = await saveDesk(c.get("services"), environment, typed as DeskInput, { isShown, seen: Number(seen), requestId: requestIdFor(form, subject, [environment, seen, to, typed]), subject });
  if (problem) return showDesk(c, problem, typed as DeskInput);
  console.info(JSON.stringify({ message: "service desk changed", subject, environment, isShown }));
  return c.redirect("/staff/suppliers?done=saved", 303);
}
