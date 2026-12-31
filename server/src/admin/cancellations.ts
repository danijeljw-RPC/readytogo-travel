import { Hono } from "hono";
import { html } from "hono/html";
import { declineCancellation, type DeclineRefusal, describeCancellation, markOf } from "../booking/unfinished-cancellations.ts";
import { getBooking } from "../booking/views.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { requestFailed } from "../lib/problem.ts";
import { isUuid } from "../lib/ids.ts";
import { readForm } from "./forms.ts";
import { facts, lines, type Notice, notice, page } from "./layout.ts";

// Where staff record that a supplier turned down a cancellation it had accepted.

export const cancellationNotices: Record<string, Notice> = {
  "cancellation-declined": ["The cancellation is recorded as declined."],
  "cancellation-finished": ["The booking is already cancelled.", true],
  "cancellation-not-waiting": ["This booking has no cancellation to decline.", true],
};
export const declinePath = (checkoutId: string, componentId: string) => `/staff/bookings/${checkoutId}/cancellations/${componentId}`;

const longestReason = 1000;
const title = "Supplier declined to cancel";
const names = ["request", "reason"] as const;
type Form = Record<(typeof names)[number], string>;

/** The booking and its unfinished cancellation, or the page that says why there is none. */
async function find(c: Ctx) {
  const [id, componentId] = [c.req.param("id") ?? "", c.req.param("componentId")?.toLowerCase() ?? ""];
  const booking = isUuid(id) ? await getBooking(c.get("services").db, id.toLowerCase()) : null;
  const component = booking?.components.find((item) => item.componentBookingId === componentId);
  if (!booking || !component) throw requestFailed(404);
  return { checkoutId: booking.checkoutId, currency: booking.currency, component, path: declinePath(booking.checkoutId, componentId), request: component.cancellation };
}
type Found = Awaited<ReturnType<typeof find>>;
const toBooking = (c: Ctx, { checkoutId }: Found, done: DeclineRefusal | "cancellation-declined") => c.redirect(`/staff/bookings/${checkoutId}?done=${done}`, 303);
const nothingToDecline = (c: Ctx, found: Found) => toBooking(c, found, found.component.status === "Cancelled" ? "cancellation-finished" : "cancellation-not-waiting");

const top = ({ checkoutId, component }: Found, heading: string) => html`<p><a href="/staff/bookings/${checkoutId}">Booking</a></p>
<h1>${heading}</h1>
<p>${component.detail}</p>`;

function showForm(c: Ctx, found: Found, reason = "", problem?: string, status: 200 | 400 | 409 = 200) {
  const { request, currency, path } = found;
  if (!request) return nothingToDecline(c, found);
  return page(c, title, html`${top(found, title)}
${problem ? notice([problem, true]) : ""}
<form class="panel" method="post" action="${path}/preview">
${facts(describeCancellation(request, currency))}
<input type="hidden" name="request" value="${markOf(request)}">
<label for="reason">Reason (no personal details)</label><textarea id="reason" name="reason" rows="3" maxlength="${longestReason}" required>${reason}</textarea>
<button class="primary" type="submit">Preview</button>
</form>`, status);
}
const changed = (c: Ctx, found: Found, reason: string) => showForm(c, found, reason, "The cancellation has changed. Check it again.", 409);

/** Runs `next` with a form that is complete and still about the cancellation as it stands. */
const withForm = (next: (c: Ctx, found: Found, form: Form) => Response | Promise<Response>) => async (c: Ctx) => {
  const [found, form] = [await find(c), await readForm(c, names)];
  if (!found.request) return nothingToDecline(c, found);
  if (markOf(found.request) !== form.request) return changed(c, found, form.reason);
  if (!form.reason) return showForm(c, found, "", "Enter the reason.", 400);
  if (form.reason.length > longestReason) return showForm(c, found, form.reason, "Shorten the reason to 1,000 characters.", 400);
  return next(c, found, form);
};

export const cancellationPages = new Hono<AppEnv>()
  .get("/", async (c) => showForm(c, await find(c)))
  .post("/form", async (c) => showForm(c, await find(c), (await readForm(c, names)).reason))
  .post("/preview", withForm((c, found, form) => page(c, "Check the record", html`${top(found, "Check the record")}
<section class="panel">
${facts([...describeCancellation(found.request!, found.currency), ["Reason", lines(form.reason)]])}
<form class="actions" method="post" action="${found.path}">
${names.map((name) => html`<input type="hidden" name="${name}" value="${form[name]}">`)}
<button class="primary" type="submit">Record as declined</button>
<button type="submit" formaction="${found.path}/form">Change</button>
</form>
</section>`)))
  .post("/", withForm(async (c, found, form) => {
    const { checkoutId, component: { componentBookingId: componentId } } = found;
    const { subject } = signedIn(c);
    const refused = await declineCancellation(c.get("services"), checkoutId, componentId, form.request, form.reason, subject);
    if (refused === "cancellation-changed") return changed(c, await find(c), form.reason);
    if (!refused) console.info(JSON.stringify({ message: "cancellation recorded as declined", subject, checkoutId, componentId }));
    return toBooking(c, found, refused ?? "cancellation-declined");
  }));
