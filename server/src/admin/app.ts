import { Hono, type MiddlewareHandler } from "hono";
import { html } from "hono/html";
import { type CaseChange, type CaseEvent, caseHistory, caseWorkers, changeCase, findProblemCase, listProblemCases, type ProblemCase } from "../booking/cases.ts";
import { currentRevision, isNeverSent, priceOf } from "../booking/checkout.ts";
import { resolveCase } from "../booking/checks.ts";
import { bookedHotel } from "../booking/hotel-details.ts";
import { cannotBeLookedUp, settleOutcome, undecided } from "../booking/outcomes.ts";
import type { CostItem, Sum } from "../booking/costs.ts";
import { failExtra, payExtraRefund, payRefund } from "../booking/refunds.ts";
import { type DeskContact, deskContactsOf, deskTopics } from "../booking/service-desk.ts";
import { answerFlightRequest, finishWithdrawal, flightAnswers, flightNamed, type FlightRequest, flightRequestKinds, flightRequestsOf, type FlightWithdrawal, meals, openWithdrawals } from "../booking/flight-requests.ts";
import { answerName, type GuestNameChange, nameChangesOf } from "../booking/guest-names.ts";
import { answerRequest, answers, requestKinds, type StayRequest, stayRequestsOf } from "../booking/stay-requests.ts";
import { loadCheckout } from "../booking/store.ts";
import { logSupplierFailure } from "../booking/suppliers.ts";
import { describeCancellation } from "../booking/unfinished-cancellations.ts";
import { findBookings, getBooking } from "../booking/views.ts";
import { type AppEnv, type Ctx, limited, pathId, type Services, signedIn } from "../lib/api.ts";
import { english } from "../lib/words.ts";
import { time } from "../lib/dates.ts";
import { isUuid, uuidv7 } from "../lib/ids.ts";
import { displayMoney, formatMoney } from "../lib/money.ts";
import { Problem, requestFailed } from "../lib/problem.ts";
import { holdBody, listHolds, placeHold, releaseBody, releaseHold } from "../retention/holds.ts";
import { policies, type RecordClass, type Subject } from "../retention/policies.ts";
import { listRedemptions } from "../rewards/settlements.ts";
import { type BookedPrice, bookedPrices } from "../rewards/staff.ts";
import { downloadAttachment } from "../support/attachments.ts";
import { revokeGuestLink } from "../support/guest-links.ts";
import { linkParts } from "../support/links.ts";
import { replaceGuestLink, undeliveredEmails } from "../support/notifications.ts";
import { describe } from "../search/facts.ts";
import type { FlightSegment } from "../search/flights.ts";
import { describeOnboard } from "../search/onboard.ts";
import type { HotelContent } from "../search/hotel-content.ts";
import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { checkMessage } from "../support/routes.ts";
import { closeTicket, findTicket, listTickets, lockTicket, reply, ticketResponse } from "../support/tickets.ts";
import { addAccountPages, field, showSignIn, type StaffSignIn } from "./account.ts";
import { cancellationNotices, cancellationPages, declinePath } from "./cancellations.ts";
import { couponPages } from "./coupons.ts";
import { esimDraftPages } from "./esim-drafts.ts";
import { esimFundPages } from "./esim-funds.ts";
import { esimCruisePages } from "./esim-cruises.ts";
import { esimDeliveryPages } from "./esim-deliveries.ts";
import { esimAttentionPages, esimOrderPages } from "./esim-orders.ts";
import { esimPaymentPages } from "./esim-payments.ts";
import { esimPlacePages } from "./esim-places.ts";
import { esimPricePages } from "./esim-prices.ts";
import { esimMarginPages, esimPricingPages } from "./esim-pricing.ts";
import { esimProductPages } from "./esim-products.ts";
import { esimReportPages } from "./esim-reports.ts";
import { esimUnmetPages } from "./esim-unmet.ts";
import { esimPages } from "./esims.ts";
import { areasFor, canIssueCoupons, canSeeEsims, code, empty, facts, type Html, isAgent, isOfficer, isPayoutOfficer, isRewardsManager, isSupplierManager, type Notice, notice, noticeIn, page, pill, pills, table, words } from "./layout.ts";
import { payoutPages } from "./payouts.ts";
import { reportPages } from "./points-report.ts";
import { moneyPages } from "./money.ts";
import { airlineLinkPages } from "./airline-links.ts";
import { programmePages } from "./programmes.ts";
import { choicesOf, recordRefusal, type ShownChoice } from "../loyalty/memberships.ts";
import { supplierPages } from "./suppliers.ts";
import { none, pageSize, pointsText, redemptionTable, rewardsPages } from "./rewards.ts";

// The staff site. Pages are plain HTML and forms, so nothing runs in the browser.

const uuidParam = (c: Ctx): string => {
  const id = c.req.param("id") ?? "";
  if (!isUuid(id)) throw requestFailed(404);
  return id.toLowerCase();
};

const requireAccess = (has: (c: Ctx) => boolean): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (!c.get("principal")) {
    const { pathname, search } = new URL(c.req.url);
    return c.redirect(c.req.method === "GET" ? `/?next=${encodeURIComponent(pathname + search)}` : "/", 303);
  }
  if (c.get("principal")?.needsTwoStep) return c.redirect("/set-up-two-step", 303);
  if (!has(c)) return noAccess(c);
  await next();
};
const noAccess = (c: Ctx) => page(c, "No access", html`<h1>You don't have access to this page</h1>
<p>Ask an administrator to add the role you need, or sign out and use another account.</p>`, 403);

const bookingSearch = (query: string) => html`<form class="lookup" method="get" action="/staff/bookings" role="search">
<label for="query">Supplier reference, checkout ID, booking ID or customer ID</label>
<div><input id="query" name="query" value="${query}" maxlength="200" autocomplete="off" spellcheck="false"><button class="primary" type="submit">Find</button></div>
</form>`;

function home(c: Ctx) {
  if (!c.get("principal")) return showSignIn(c);
  if (c.get("principal")?.needsTwoStep) return c.redirect("/set-up-two-step", 303);
  const areas = areasFor(c);
  if (areas.length === 0) return noAccess(c);
  return page(c, "Admin", html`<h1>Admin</h1>
${isAgent(c) ? bookingSearch("") : ""}
<nav class="tiles" aria-label="Staff areas">${areas.map(([path, name]) => html`<a href="${path}">${name}</a>`)}</nav>`);
}

/** What a problem is about, and where staff find it. */
const aboutCase = (c: Ctx, { checkoutId, esimOrder }: ProblemCase): Html | string => {
  if (checkoutId) return html`<a href="/staff/bookings/${checkoutId}">Open booking</a>`;
  if (!esimOrder) return "Not linked";
  return canSeeEsims(c) ? html`<a href="/staff/esims/payments?order=${esimOrder}">eSIM order ${esimOrder}</a>` : `eSIM order ${esimOrder}`;
};

const problemTable = (c: Ctx, cases: Awaited<ReturnType<typeof listProblemCases>>, withBooking: boolean) => table(
  ["Problem", "Type", "Raised", "Assigned to", ...(withBooking ? ["About"] : [])],
  cases.map((item) => [html`<a href="/staff/problem-cases/${item.id}">${words(item.reason)}</a>`, words(item.category), time(item.createdAt), item.assignedTo ?? "No one",
    ...(withBooking ? [aboutCase(c, item)] : [])]));

async function showBookings(c: Ctx) {
  const query = (c.req.query("query") ?? "").trim().slice(0, 200);
  const bookings = await findBookings(c.get("services").db, query);
  return page(c, "Bookings", html`<h1>Bookings</h1>
${bookingSearch(query)}
${bookings.length === 0 ? empty(query ? "Nothing matches exactly. Check the reference, including capital letters." : "No one has started a booking yet.")
    : html`<h2>${query ? `${bookings.length} found` : "Most recent"}</h2>
${table(["Trip", "Status", "Total", "Supplier reference", "Started"], bookings.map((booking) => [
      html`<a href="/staff/bookings/${booking.checkoutId}">${booking.summary}</a>`,
      pills(booking.status, ...(booking.problemCaseCount > 0 ? ["HasAProblem"] : [])),
      displayMoney(booking.currency, booking.total), code(booking.supplierReferences.join(", ") || "None yet"), time(booking.createdAt),
    ]))}`}`);
}

type StaffBooking = NonNullable<Awaited<ReturnType<typeof getBooking>>>;
type OwedRefund = NonNullable<StaffBooking["components"][number]["refund"]>;
const refundFacts = ({ amount, fee, currency, isEstimate, paidAmount, paidAt }: OwedRefund): [string, string][] => [
  [isEstimate ? "Estimated refund owed" : "Refund owed", amount === null ? "Not known" : displayMoney(currency, amount)],
  ...(fee ? [[isEstimate ? "Estimated cancellation fee" : "Cancellation fee", displayMoney(currency, fee)] as [string, string]] : []),
  ...(paidAmount !== null && paidAt ? [["Refund paid", `${displayMoney(currency, paidAmount)}, ${time(paidAt)}`] as [string, string]] : []),
];
const refundForm = (checkoutId: string, componentId: string, { amount, currency, paidAt }: OwedRefund) => (paidAt || amount === 0 ? ""
  : html`<details><summary>Record the refund as paid</summary><form method="post" action="/staff/bookings/${checkoutId}/refunds/${componentId}">
<label for="refund-${componentId}">Amount paid (${currency})</label><input id="refund-${componentId}" name="amount" value="${amount === null ? "" : formatMoney(amount)}" inputmode="decimal" autocomplete="off" required>
<button class="primary" type="submit">Record as paid</button></form></details>`);
type StaffExtra = StaffBooking["components"][number]["extras"][number];
/** A seat or bag that is not delivered has a refund apart from the booking's. */
const extrasTable = (c: Ctx, { checkoutId, travellers }: StaffBooking, extras: readonly StaffExtra[]) => {
  const canChange = (extra: StaffExtra) => extra.status === "Waiting" || (extra.refund !== null && !extra.refund.paidAt);
  const path = (extra: StaffExtra) => `/staff/bookings/${checkoutId}/extras/${extra.id}`;
  return html`<h3>${extras.some(({ category }) => category === "esim" || category === "ride") ? "eSIM and rides" : "Seats and bags"}</h3>${table(["What", "Flight", "Traveller", "Price", "Status", "Refund"], extras.map((extra) => [
    extra.seat ?? (extra.quantity > 1 ? `${extra.quantity} × ${extra.name}` : extra.name), extra.origin && extra.destination ? `${extra.origin} – ${extra.destination}` : none,
    travellers.find(({ travellerId }) => travellerId === extra.travellerId)?.name ?? none, displayMoney(extra.currency, extra.amount),
    pill(words(extra.status), extra.status === "Confirmed" ? "good" : extra.status === "Failed" ? "bad" : "wait"),
    !extra.refund ? none : extra.refund.paidAt ? `${displayMoney(extra.currency, extra.refund.paidAmount!)} paid, ${time(extra.refund.paidAt)}` : extra.refund.amount === null ? "Owed, amount not known" : `${displayMoney(extra.currency, extra.refund.amount)} owed`,
  ]))}${extras.filter(canChange).map((extra) => {
    const name = [extra.seat ?? extra.name, extra.origin, extra.destination].filter(Boolean).join(" ");
    return extra.status === "Waiting"
      ? html`<details><summary>Record ${name} as not delivered</summary><form method="post" action="${path(extra)}/failure"><button class="primary" type="submit">Record as not delivered</button></form></details>`
      : html`<details><summary>Record the refund for ${name} as paid</summary><form method="post" action="${path(extra)}/refund">
<label for="extra-${extra.id}">Amount paid (${extra.currency})</label><input id="extra-${extra.id}" name="amount" value="${extra.refund!.amount === null ? "" : formatMoney(extra.refund!.amount)}" inputmode="decimal" autocomplete="off" required>
<button class="primary" type="submit">Record as paid</button></form></details>`;
  })}`;
};
const requestsTable = (checkoutId: string, requests: readonly StayRequest[]) => html`<h3>Requests to the hotel</h3>${table(["Room", "Request", "Status", "At the hotel", "On the booking"], requests.map((request) => [
  `${request.roomNumber}`, requestText(request), pill(words(request.status), request.status === "Accepted" ? "good" : request.status === "Declined" ? "bad" : "wait"),
  request.charge === null ? none : displayMoney(request.chargeCurrency!, request.charge), request.sentAt ? time(request.sentAt) : "Not yet",
]))}${requests.map((request) => html`<details><summary>Record the answer to ${requestText(request)}, room ${request.roomNumber}</summary><form method="post" action="/staff/bookings/${checkoutId}/requests/${request.id}">
<label for="answer-${request.id}">Answer</label><select id="answer-${request.id}" name="answer">${answers.map((answer) => html`<option value="${answer}"${answer === request.status ? html` selected` : ""}>${words(answer)}</option>`)}</select>
<label for="charge-${request.id}">Charge at the hotel, if any</label><input id="charge-${request.id}" name="amount" value="${request.charge === null ? "" : formatMoney(request.charge)}" inputmode="decimal" autocomplete="off">
<label for="currency-${request.id}">Currency of the charge</label><input id="currency-${request.id}" name="currency" value="${request.chargeCurrency ?? ""}" maxlength="3" autocomplete="off">
<button class="primary" type="submit">Record the answer</button></form></details>`)}`;
const requestText = ({ kind, arrivalTime, note }: StayRequest) => [requestKinds[kind], ...(arrivalTime ? [arrivalTime] : [])].join(" ") + (note ? `: ${note}` : "");
const namesTable = (checkoutId: string, changes: readonly GuestNameChange[]) => html`<h3>Corrected names</h3>${table(["For", "Before", "After", "Status", "On the booking"], changes.map(({ roomNumber, from, to, status, sentAt }) => [
  roomNumber === null ? "Who booked" : `Room ${roomNumber}`, `${from.givenName} ${from.familyName}`, `${to.givenName} ${to.familyName}`,
  pill(words(status), status === "Accepted" ? "good" : status === "Declined" ? "bad" : "wait"), sentAt ? time(sentAt) : "Not yet",
]))}${changes.filter(({ sentAt }) => sentAt).map(({ id, to }) => html`<form class="row" method="post" action="/staff/bookings/${checkoutId}/names/${id}">
<button type="submit" name="answer" value="Accepted">The hotel has ${to.givenName} ${to.familyName}</button><button type="submit" name="answer" value="Declined">The hotel refused ${to.givenName} ${to.familyName}</button></form>`)}`;
const deskTable = (contacts: readonly DeskContact[]) => html`<h3>Turned to Nuitée's desk</h3>${table(["About", "How", "When"], contacts.map(({ topic, channel, contactedAt }) => [deskTopics[topic], channel, time(contactedAt)]))}`;
const flightText = (flight: string) => { const { number, origin, destination, date } = flightNamed(flight); return `${number}, ${origin} – ${destination}, ${date}`; };
const nameOf = ({ travellers }: StaffBooking, travellerId: string) => travellers.find((traveller) => traveller.travellerId === travellerId)?.name ?? none;
const withdrawalsTable = (booking: StaffBooking, withdrawals: readonly FlightWithdrawal[]) => html`<h3>To cancel with the airline</h3>${table(["Flight", "Traveller", "Airline's answer", "Asked", "Withdrawn", ""], withdrawals.map(
  ({ id, flight, travellerId, status, askedAt, withdrawnAt }) => [flightText(flight), nameOf(booking, travellerId), status === "Requested" ? none : words(status), time(askedAt), time(withdrawnAt),
    html`<form method="post" action="/staff/bookings/${booking.checkoutId}/flight-withdrawals/${id}"><button type="submit">Airline told</button></form>`]))}`;
const flightRequestsTable = (booking: StaffBooking, requests: readonly FlightRequest[]) => {
  const text = ({ kind, meal, note }: FlightRequest) => flightRequestKinds[kind] + (meal ? `, ${meals[meal]}` : "") + (note ? `: ${note}` : "");
  const flight = (request: FlightRequest) => flightText(request.flight);
  const who = ({ travellerId }: FlightRequest) => nameOf(booking, travellerId);
  return html`<h3>Requests to the airline</h3>${table(["Flight", "Traveller", "Request", "Status"], requests.map((request) => [
    flight(request), who(request), text(request), pill(words(request.status), request.status === "Confirmed" ? "good" : request.status === "Declined" ? "bad" : "wait"),
  ]))}${requests.map((request) => html`<details><summary>Record the answer to ${text(request)}, ${who(request)}, ${flight(request)}</summary><form method="post" action="/staff/bookings/${booking.checkoutId}/flight-requests/${request.id}">
<label for="answer-${request.id}">Answer</label><select id="answer-${request.id}" name="answer">${flightAnswers.map((answer) => html`<option value="${answer}"${answer === request.status ? html` selected` : ""}>${words(answer)}</option>`)}</select>
<button class="primary" type="submit">Record the answer</button></form></details>`)}`;
};
const outcomeNames: Record<ShownChoice["outcome"], string> = { SavedOnly: "Not sent to the supplier", Submitted: "Sent to the supplier", Rejected: "Refused by the supplier", Unknown: "Not known" };
const membershipsTable = ({ checkoutId, travellers }: StaffBooking, chosen: readonly ShownChoice[]) => html`<h3>Loyalty programmes</h3>${table(["Traveller", "Programme", "Number", "Status", ""], chosen.map(
  ({ componentId, travellerId, programme, number, outcome }) => [
    travellers.find((traveller) => traveller.travellerId === travellerId)?.name ?? none, programme.name, number, outcomeNames[outcome],
    outcome === "Submitted" || outcome === "Unknown" ? html`<form method="post" action="/staff/bookings/${checkoutId}/memberships/${componentId}/${travellerId}"><button type="submit">Record as refused</button></form>` : ""]))}`;
const bookingNotices: Record<string, Notice> = { "request-answered": ["The answer is recorded."], "withdrawal-done": ["It is recorded that the airline knows."],  "refund-paid": ["The refund is recorded as paid."], "extra-failed": ["It is recorded as not delivered."], ...cancellationNotices };
const refundRefusals: Record<string, string> = {
  refund_amount_invalid: "Enter the amount paid, up to what the customer was charged, without what goes back for seats and bags by itself. It can only be 0 when the amount owed is not known.",
  refund_already_paid: "This refund was already recorded as paid.", refund_not_owed: "No refund is owed for this booking.",
  extra_not_waiting: "The supplier or a colleague has already decided this one.",
};

async function payRefundFromForm(c: Ctx) {
  const id = uuidParam(c);
  const componentId = c.req.param("componentId")?.toLowerCase() ?? "";
  const booking = await getBooking(c.get("services").db, id);
  if (!booking?.components.some((component) => component.componentBookingId === componentId)) throw requestFailed(404);
  const amount = await typedAmount(c);
  const refused = await payRefund(c.get("services"), id, componentId, amount, signedIn(c).subject);
  if (refused) return showBooking(c, [refundRefusals[refused] ?? words(refused), true], refused === "refund_amount_invalid" ? 400 : 409);
  console.info(JSON.stringify({ message: "refund recorded as paid", subject: signedIn(c).subject, checkoutId: id, componentId }));
  return c.redirect(`/staff/bookings/${id}?done=refund-paid`, 303);
}

async function answerFlightFromForm(c: Ctx) {
  const id = uuidParam(c);
  const requestId = c.req.param("requestId")?.toLowerCase() ?? "";
  if (!isUuid(requestId)) throw requestFailed(404);
  const refused = await answerFlightRequest(c.get("services"), id, requestId, await field(c, "answer"), signedIn(c).subject);
  if (refused) throw requestFailed(refused === "flight_request_not_found" ? 404 : 400);
  console.info(JSON.stringify({ message: "answer of an airline recorded", subject: signedIn(c).subject, checkoutId: id, requestId }));
  return c.redirect(`/staff/bookings/${id}?done=request-answered`, 303);
}
async function finishWithdrawalFromForm(c: Ctx) {
  const id = uuidParam(c);
  const requestId = c.req.param("requestId")?.toLowerCase() ?? "";
  if (!isUuid(requestId) || !await finishWithdrawal(c.get("services"), id, requestId, signedIn(c).subject)) throw requestFailed(404);
  console.info(JSON.stringify({ message: "airline told of a withdrawn request", subject: signedIn(c).subject, checkoutId: id, requestId }));
  return c.redirect(`/staff/bookings/${id}?done=withdrawal-done`, 303);
}
async function refuseMembership(c: Ctx) {
  const id = uuidParam(c);
  const [componentId, travellerId] = [pathId(c, "componentId"), pathId(c, "travellerId")];
  await recordRefusal(c.get("services").db, id, componentId, travellerId);
  console.info(JSON.stringify({ message: "refused loyalty number recorded", subject: signedIn(c).subject, checkoutId: id }));
  return c.redirect(`/staff/bookings/${id}?done=request-answered`, 303);
}
async function answerNameFromForm(c: Ctx) {
  const id = uuidParam(c);
  const changeId = c.req.param("changeId")?.toLowerCase() ?? "";
  const answer = await field(c, "answer");
  if (!isUuid(changeId) || !["Accepted", "Declined"].includes(answer) || !await answerName(c.get("services"), id, changeId, answer === "Accepted", signedIn(c).subject)) throw requestFailed(404);
  console.info(JSON.stringify({ message: "answer of a hotel about a name recorded", subject: signedIn(c).subject, checkoutId: id, changeId }));
  return c.redirect(`/staff/bookings/${id}?done=request-answered`, 303);
}
async function answerFromForm(c: Ctx) {
  const id = uuidParam(c);
  const requestId = c.req.param("requestId")?.toLowerCase() ?? "";
  if (!isUuid(requestId)) throw requestFailed(404);
  const [answer, amount, currency] = [await field(c, "answer"), await field(c, "amount"), await field(c, "currency")];
  const charge = amount === "" ? null : { amount: await typedAmount(c), currency: currency.toUpperCase() };
  const refused = await answerRequest(c.get("services"), id, requestId, answer, charge, signedIn(c).subject);
  if (refused === "stay_request_not_found") throw requestFailed(404);
  if (refused) return showBooking(c, ["Choose an answer. A charge needs an amount and a currency such as AUD, and the hotel has to have accepted.", true], 400);
  console.info(JSON.stringify({ message: "answer of a hotel recorded", subject: signedIn(c).subject, checkoutId: id, requestId }));
  return c.redirect(`/staff/bookings/${id}?done=request-answered`, 303);
}

const typedAmount = async (c: Ctx): Promise<number> => {
  const typed = await field(c, "amount");
  return /^\d{1,13}(\.\d{1,2})?$/.test(typed) ? Number(typed) : Number.NaN;
};
async function changeExtraFromForm(c: Ctx, kind: "refund" | "failure") {
  const id = uuidParam(c);
  const saleId = c.req.param("saleId")?.toLowerCase() ?? "";
  const [services, { subject }] = [c.get("services"), signedIn(c)];
  const refused = kind === "refund" ? await payExtraRefund(services, id, saleId, await typedAmount(c), subject) : await failExtra(services, id, saleId, subject);
  if (refused === "extra_not_found") throw requestFailed(404);
  if (refused) return showBooking(c, [refundRefusals[refused] ?? words(refused), true], refused === "refund_amount_invalid" ? 400 : 409);
  console.info(JSON.stringify({ message: kind === "refund" ? "refund of an extra recorded as paid" : "extra recorded as not delivered", subject, checkoutId: id, saleId }));
  return c.redirect(`/staff/bookings/${id}?done=${kind === "refund" ? "refund-paid" : "extra-failed"}`, 303);
}

type StaffComponent = StaffBooking["components"][number];
/** Nuitee's own page for a stay. It asks for a sign-in when there is none. */
const supplierReference = ({ product, supplier, supplierReference: reference }: StaffComponent) => (reference === null ? code("None yet")
  : product === "Hotel" && supplier === LITEAPI
    ? html`<a href="https://connect.nuitee.com/booking/${encodeURIComponent(reference)}/" target="_blank" rel="noopener noreferrer">${code(reference)}</a>` : code(reference));

/** The rest of the page still helps when the supplier does not answer. */
async function hotelFor(c: Ctx, { product, supplier, supplierReference: reference }: StaffComponent): Promise<HotelContent | "unavailable" | null> {
  try {
    return await bookedHotel(c.get("services").suppliers, { product, supplier, reference }, english);
  } catch (error) {
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
    return "unavailable";
  }
}
const hotelSection = (hotel: HotelContent | "unavailable" | null) => {
  if (!hotel) return "";
  if (hotel === "unavailable") return html`<h3>At the hotel</h3><p>The supplier did not answer. Reload the page to try again.</p>`;
  const { address, phone, email, checkInFrom, checkInUntil, checkOutBy, notes, overview, facilities } = hotel;
  const known = ([
    ["Address", address], ["Phone", phone && html`<a href="tel:${phone.replace(/[^+\d]/g, "")}">${phone}</a>`], ["Email", email && html`<a href="mailto:${email}">${email}</a>`],
    ["Check-in", checkInFrom && (checkInUntil ? `${checkInFrom} to ${checkInUntil}` : `From ${checkInFrom}`)], ["Check-out", checkOutBy && `By ${checkOutBy}`],
  ] as [string, Html | string | null][]).flatMap(([name, value]) => (value ? [[name, value] as [string, Html | string]] : []));
  const lines = (title: string, texts: string[]) => (texts.length === 0 ? "" : html`<details><summary>${title}</summary>${texts.map((text) => html`<p>${text}</p>`)}</details>`);
  return html`<h3>At the hotel</h3>${known.length === 0 ? "" : facts(known)}
${notes.map((note) => html`<p>${note}</p>`)}
${lines("Overview", overview)}
${facilities.length === 0 ? "" : html`<details><summary>Facilities</summary><ul>${facilities.map((name) => html`<li>${name}</li>`)}</ul></details>`}`;
};

const itemName = ({ category, name, seat, origin, destination, quantity }: CostItem) => [
  category === "esim" ? `eSIM ${name}` : category === "ride" ? `Uber voucher ${name}` : seat ? `Seat ${seat}` : quantity > 1 ? `${quantity} × ${name}` : name, ...(origin && destination ? [`${origin} – ${destination}`] : []),
].join(", ");

/** What the booking costs, as its customer sees it, and every price it has had. */
async function costsSection(c: Ctx, { checkoutId, costs, prices }: StaffBooking) {
  const { couponId, couponCode, points, transactionCurrency: currency } = currentRevision((await loadCheckout(c.get("services").db, checkoutId))!);
  const money = (amount: number) => displayMoney(currency, amount);
  const stated = (amount: number | null) => (amount === null ? none : money(amount));
  const sums = (each: readonly Sum[]) => each.map((sum) => displayMoney(sum.currency, sum.amount)).join(", ");
  const { base, taxes, fees, price, extras, discount, total, atProperty, later, dueNow, paid, refunded, refundOwed, isRefundUnknown } = costs;
  const listed: [string, Html | string][] = [
    ["Base price", stated(base)], ["Taxes", stated(taxes)], ["Fees", stated(fees)],
    ["Price", money(price)], ...extras.map((item): [string, string] => [itemName(item), money(item.amount)]),
    ...(points !== null ? [["Points used", `${pointsText(points)} (−${money(discount)})`] as [string, string]] : couponId !== null ? [["Discount", `−${money(discount)}`] as [string, string]] : []),
    ["Total", money(total)],
    ...(couponId === null ? [] : [["Coupon", isRewardsManager(c) ? html`<a href="/staff/coupons/${couponId}">${code(couponCode ?? "")}</a>` : code(couponCode ?? "")] as [string, Html]]),
    ...(atProperty > 0 ? [["To pay at the property", money(atProperty)] as [string, string]] : []),
    ...later.map((item): [string, string] => [`Bought later: ${itemName(item)}`, displayMoney(item.currency, item.amount)]),
    ["Paid", paid.length === 0 ? money(0) : sums(paid)], ["Due now", dueNow === null ? "Not known" : money(dueNow)],
    ...(refunded.length === 0 ? [] : [["Refunded", sums(refunded)] as [string, string]]),
    ...(refundOwed.length === 0 && !isRefundUnknown ? [] : [["Still to refund", [sums(refundOwed), isRefundUnknown ? "amount not known" : ""].filter(Boolean).join(", and an ")] as [string, string]]),
  ];
  return html`<section class="panel"><h2>Costs</h2>${facts(listed)}
${prices.length < 2 ? "" : html`<h3>Earlier prices</h3>${table(["Version", "Price", "Discount", "Total", "Quoted", "Accepted"], prices.map((each) => [
    String(each.number), displayMoney(each.currency, each.price), displayMoney(each.currency, each.discount), displayMoney(each.currency, each.total), time(each.quotedAt), each.acceptedAt ? time(each.acceptedAt) : none,
  ]))}`}</section>`;
}
const newCouponLink = (c: Ctx, name: "booking" | "request", id: string) =>
  (canIssueCoupons(c) ? html`<a class="button" href="/staff/coupons/new?${name}=${id}">New coupon</a>` : "");

const pointsFacts = (found: BookedPrice | undefined, currency: string): [string, string][] => (!found || found.points === null ? []
  : [["Counted for points", found.counted === null ? none : displayMoney(currency, found.counted)], ["Points", pointsText(found.points)]]);

const stayFacts = (stay: StaffComponent["stay"]): [string, Html | string][] => {
  if (!stay) return [];
  const { hotelConfirmation, arrivalNotesAt, moves, compensationReason } = stay;
  return [
    ...(hotelConfirmation ? [["Hotel confirmation number", code(hotelConfirmation)] as [string, Html]] : []),
    ...(arrivalNotesAt ? [["Arrival instructions", html`Sent to the customer, ${time(arrivalNotesAt)}`] as [string, Html]] : []),
    ...moves.map(({ kind, fromReference, toReference, hotelName, distanceMetres, foundAt }): [string, Html] => (kind === "BookOut"
      ? ["Moved when booked", html`${hotelName ?? "Another hotel"}${distanceMetres === null ? "" : `, ${distanceMetres} m away`}, ${time(foundAt)}`]
      : ["Replaced by the supplier", html`${code(fromReference ?? "")} → ${code(toReference)}, ${time(foundAt)}`])),
    ...(compensationReason ? [["Compensation, says the supplier", compensationReason] as [string, string]] : []),
  ];
};

/** What the supplier says it has given back already, so that nobody pays it a second time. */
const reportedRefund = (stay: StaffComponent["stay"]): [string, string][] => {
  if (!stay || (stay.refunded === null && !stay.refundedAt && !stay.paymentStatus)) return [];
  const { refunded, currency, refundType, refundedAt, paymentStatus } = stay;
  const amount = refunded === null ? "Amount not stated" : currency ? displayMoney(currency, refunded) : formatMoney(refunded);
  const kind = refundType ?? (paymentStatus ? words(paymentStatus).toLowerCase() : null);
  return [["Already refunded, says the supplier", `${amount}${kind ? ` (${kind})` : ""}${refundedAt ? `, ${time(refundedAt)}` : ""}`]];
};

const ticketFacts = (ticket: { airlineReferences: { airline: string; reference: string }[]; ticketedAt: string | null } | null): [string, string | Html][] => (ticket ? [
  ["Airline references", ticket.airlineReferences.length === 0 ? "None yet" : ticket.airlineReferences.map(({ airline, reference }) => `${airline} ${reference}`).join(", ")],
  ["Ticket issued", ticket.ticketedAt ? time(ticket.ticketedAt) : "Not known"],
] : []);
const flightsTable = (flights: readonly FlightSegment[]) => html`<h3>Flights</h3>${table(["Flight", "Route", "Leaves", "Cabin", "Operated by", "Planned aircraft", "On board"], flights.map((flight) => [
  `${flight.marketingCarrier}${flight.flightNumber}`, `${flight.origin} – ${flight.destination}`, flight.departure.slice(0, 16).replace("T", " "), flight.cabin ? words(flight.cabin) : none, flight.operatedBy ?? none, flight.onboard?.aircraft ?? none,
  flight.onboard ? describeOnboard(flight.onboard) : "Not known"]))}`;

async function showBooking(c: Ctx, shown = noticeIn(c, bookingNotices), status: 200 | 400 | 409 = 200) {
  const booking = await getBooking(c.get("services").db, uuidParam(c));
  if (!booking) throw requestFailed(404);
  console.info(JSON.stringify({ message: "staff member viewed booking", subject: signedIn(c).subject, checkoutId: booking.checkoutId }));
  const corrected = await nameChangesOf(c.get("services").db, c.get("services").payments.dataKeys, booking.components.map(({ componentBookingId }) => componentBookingId));
  const turned = await deskContactsOf(c.get("services").db, booking.components.map(({ componentBookingId }) => componentBookingId));
  const memberships = await choicesOf(c.get("services").db, c.get("services").payments.dataKeys, booking.components.map(({ componentBookingId }) => ({ id: componentBookingId })));
  const [flightRequests, requests, costs, prices, redemptions, hotels] = await Promise.all([flightRequestsOf(c.get("services").db, c.get("services").payments.dataKeys, booking.components.map(({ componentBookingId }) => componentBookingId)), stayRequestsOf(c.get("services").db, c.get("services").payments.dataKeys, booking.components.map(({ componentBookingId }) => componentBookingId)), costsSection(c, booking), bookedPrices(c.get("services").db, booking.checkoutId),
    listRedemptions(c.get("services").db, c.get("services").now(), { checkoutId: booking.checkoutId }, 0, pageSize), Promise.all(booking.components.map((component) => hotelFor(c, component)))]);
  const withdrawals = await openWithdrawals(c.get("services").db, booking.components.map(({ componentBookingId }) => componentBookingId));
  return page(c, "Booking", html`<p><a href="/staff/bookings">All bookings</a></p>
<div class="title"><h1>${displayMoney(booking.currency, booking.total)}</h1>${pill(booking.status)}</div>
${shown ? notice(shown) : ""}
<p>Started ${time(booking.createdAt)}. Last changed ${time(booking.updatedAt)}.</p>
${newCouponLink(c, "booking", booking.checkoutId)}
${booking.problemCases.length === 0 ? "" : html`<section class="panel alert"><h2>Needs attention</h2>${problemTable(c, booking.problemCases, false)}</section>`}
${booking.components.map((component, index) => html`<section class="panel">
<div class="title"><h2>${component.product}</h2>${pill(component.status)}</div>
<p>${component.detail}</p>
${facts([
    ["Supplier", component.supplier], ["Supplier reference", supplierReference(component)],
    ["Booking ID", code(component.componentBookingId)], ...ticketFacts(component.ticket), ...stayFacts(component.stay),
    ...component.organiserMessages.map(({ receivedAt, files }): [string, Html] => ["Message from the organiser", html`Sent to the customer, ${time(receivedAt)}${files === 0 ? "" : `, with ${files === 1 ? "a file" : `${files} files`} to ask Nuitée for`}`]), ...pointsFacts(prices.find(({ componentId }) => componentId === component.componentBookingId), booking.currency),
    ["Last checked with supplier", component.lastCheckedAt ? time(component.lastCheckedAt) : "Not yet"],
    ...(component.failureCode ? [["Reason", words(component.failureCode)] as [string, string]] : []),
    ...(component.refund ? refundFacts(component.refund) : []), ...reportedRefund(component.stay),
  ])}
${component.flights.length === 0 ? "" : flightsTable(component.flights)}
${hotelSection(hotels[index]!)}
${((contacts) => (contacts.length === 0 ? "" : deskTable(contacts)))(turned.filter(({ componentId }) => componentId === component.componentBookingId))}
${((asked) => (asked.length === 0 ? "" : flightRequestsTable(booking, asked)))(flightRequests.filter(({ componentId }) => componentId === component.componentBookingId))}
${((open) => (open.length === 0 ? "" : withdrawalsTable(booking, open)))(withdrawals.filter(({ componentId }) => componentId === component.componentBookingId))}
${((changes) => (changes.length === 0 ? "" : namesTable(booking.checkoutId, changes)))(corrected.filter(({ componentId }) => componentId === component.componentBookingId))}
${((asked) => (asked.length === 0 ? "" : requestsTable(booking.checkoutId, asked)))(requests.filter(({ componentId }) => componentId === component.componentBookingId))}
${((chosen) => (chosen.length === 0 ? "" : membershipsTable(booking, chosen)))(memberships.filter(({ componentId }) => componentId === component.componentBookingId))}
${component.cancellation ? html`<h3>Cancellation</h3>${facts(describeCancellation(component.cancellation, booking.currency))}
<p><a class="button" href="${declinePath(booking.checkoutId, component.componentBookingId)}">Supplier declined to cancel</a></p>` : ""}
${component.refund ? refundForm(booking.checkoutId, component.componentBookingId, component.refund) : ""}
${component.extras.length === 0 ? "" : extrasTable(c, booking, component.extras)}
${component.changes.length === 0 ? "" : html`<h3>Supplier updates</h3><ul>${component.changes.map((change) => html`<li>Version ${change.version}, ${
    time(change.observedAt)}: ${words(change.source).toLowerCase()} check, ${words(change.severity).toLowerCase()}</li>`)}</ul>`}
</section>`)}
${costs}
<section class="panel"><h2>Payments</h2>
${booking.payments.length === 0 ? html`<p>No payment has been started.</p>`
    : table(["Amount", "Status", "Our reference", "Started"], booking.payments.map((payment) => [
      displayMoney(payment.currency, payment.amount), html`${pill(payment.status)} ${words(payment.failureCode)}`,
      code(payment.paymentReference), time(payment.createdAt),
    ]))}
</section>
${redemptions.length === 0 ? "" : html`<section class="panel"><h2 id="redemptions">Points used</h2>
${redemptionTable(c, redemptions)}
</section>`}
<section class="panel"><h2>Travellers</h2>
<ul>${booking.travellers.map((traveller) => html`<li>${traveller.name}${traveller.isMinor ? " (child)" : ""}${traveller.roomNumber === null ? "" : `, room ${traveller.roomNumber}${traveller.isLead ? ", lead guest" : ""}`}</li>`)}</ul>
${facts([["Checkout ID", code(booking.checkoutId)], ["Customer ID", code(booking.customerId)]])}
</section>`, status);
}

async function showProblemCases(c: Ctx) {
  const isResolved = c.req.query("view") === "resolved";
  const cases = await listProblemCases(c.get("services").db, { isResolved });
  const view = (path: string, name: string, isShown: boolean) => html`<a href="${path}"${isShown ? html` aria-current="page"` : ""}>${name}</a>`;
  return page(c, "Problem cases", html`<h1>Problem cases</h1>
<nav class="views" aria-label="Cases">${view("/staff/problem-cases", "Open", !isResolved)}${view("/staff/problem-cases?view=resolved", "Resolved", isResolved)}</nav>
${cases.length === 0 ? empty(isResolved ? "No resolved cases." : "No open cases.") : problemTable(c, cases, true)}`);
}

const caseNotices: Record<string, Notice> = {
  assigned: ["The case is assigned."], unassigned: ["No one is assigned to the case now."], commented: ["Your comment was added."], resolved: ["The case is resolved."],
  "already-resolved": ["The case was already resolved.", true], booked: ["The booking is recorded as made."], "not-booked": ["The booking is recorded as not made."],
};
const outcomeRefusals: Record<string, string> = {
  booking_note_required: "Say how you know, in up to 2,000 characters.", booking_not_in_doubt: "This booking is no longer in doubt.",
  booking_is_your_own: "Someone else has to settle your own booking.", booking_never_sent: "This booking was never sent to the supplier.",
  booking_reference_not_found: "The supplier has no booking with this reference.", booking_reference_used: "This reference belongs to another booking.",
  booking_reference_of_another: "This reference belongs to another booking.", booking_reference_unclear: "What the supplier shows does not tell whether this is the booking.", booking_not_active: "The supplier's booking is cancelled or failed.",
  booking_found: "The supplier has this booking. Record it as booked.", booking_still_pending: "The supplier may still confirm this booking until the trip is over.", supplier_unavailable: "The supplier did not answer. Try again later.",
};
interface OutcomeDraft { componentId?: string; outcome?: string; reference?: string; note?: string }
/** For the bookings that this case is about, also once it is closed. */
async function outcomeForms(c: Ctx, path: string, { checkoutId, componentBookingId }: ProblemCase, draft: OutcomeDraft) {
  const checkout = checkoutId === null ? null : await loadCheckout(c.get("services").db, checkoutId);
  if (!checkout) return "";
  return (await undecided(c.get("services").db, checkout)).filter(({ id }) => componentBookingId === null || componentBookingId === id).map((component) => {
    const { id, product } = component;
    const typed = draft.componentId === id ? draft : {};
    const isSent = !isNeverSent(checkout, component);
    const isReferenceKnown = component.providerBookingReference !== null;
    return html`<form class="panel" method="post" action="${path}/outcome"><h2>${product} booking</h2><input type="hidden" name="component" value="${id}">
<label for="outcome-${id}">Outcome</label><select id="outcome-${id}" name="outcome" required><option value="">Choose</option>${
      isSent ? html`<option value="booked"${typed.outcome === "booked" ? html` selected` : ""}>Booked</option>` : ""}<option value="not-booked"${typed.outcome === "not-booked" ? html` selected` : ""}>Not booked${isSent && cannotBeLookedUp(component) ? " (cannot be checked)" : ""}</option></select>
${isSent && !isReferenceKnown ? html`<label for="reference-${id}">Supplier reference, if booked</label><input id="reference-${id}" name="reference" value="${typed.reference ?? ""}" maxlength="200" autocomplete="off" spellcheck="false">` : ""}
<label for="known-${id}">How you know</label><textarea id="known-${id}" name="note" rows="3" maxlength="2000" required>${typed.note ?? ""}</textarea>
<button class="primary" type="submit">Record outcome</button>
</form>`;
  });
}
async function settleFromForm(c: Ctx) {
  const { db } = c.get("services");
  const id = uuidParam(c);
  const item = await findProblemCase(db, id);
  if (!item?.checkoutId) throw requestFailed(404);
  const [componentId, outcome, typed, note] = [await field(c, "component"), await field(c, "outcome"), await field(c, "reference"), await field(c, "note")];
  const known = (await loadCheckout(db, item.checkoutId))?.components.find((component) => component.id === componentId)?.providerBookingReference;
  const reference = outcome === "booked" ? known ?? typed : typed;
  const again = (text: string, status: 400 | 409) => showProblemCase(c, { outcome: { componentId, outcome, reference, note } }, [text, true], status);
  if (item.componentBookingId !== null && item.componentBookingId !== componentId) throw requestFailed(404);
  if (outcome !== "booked" && outcome !== "not-booked") return again("Choose an outcome.", 400);
  if (outcome === "booked" && !reference) return again("Enter the supplier's reference.", 400);
  if (outcome === "not-booked" && reference) return again("Remove the reference, or choose Booked.", 400);
  const { subject } = signedIn(c);
  const refused = await settleOutcome(c.get("services"), subject, item.checkoutId, componentId, { reference: outcome === "booked" ? reference : null, note });
  if (refused) return again(outcomeRefusals[refused] ?? words(refused), refused === "booking_note_required" ? 400 : 409);
  console.info(JSON.stringify({ message: "booking in doubt settled", subject, checkoutId: item.checkoutId, componentId, outcome }));
  return c.redirect(`/staff/problem-cases/${id}?done=${outcome}`, 303);
}
const eventText = ({ action, assignedTo }: CaseEvent): string => (action === "Assigned" ? `Assigned to ${assignedTo}` : words(action));

async function showProblemCase(c: Ctx, draft: { comment?: string; resolve?: string; outcome?: OutcomeDraft } = {}, shown = noticeIn(c, caseNotices), status: 200 | 400 | 409 = 200) {
  const { db } = c.get("services");
  const item = await findProblemCase(db, uuidParam(c));
  if (!item) throw requestFailed(404);
  const [events, agents] = await Promise.all([caseHistory(db, item.id), caseWorkers(db)]);
  const me = signedIn(c).subject;
  const path = `/staff/problem-cases/${item.id}`;
  return page(c, "Problem case", html`<p><a href="/staff/problem-cases">Problem cases</a></p>
<div class="title"><h1>${words(item.reason)}</h1>${pill(item.resolvedAt ? "Resolved" : "Open")}</div>
${shown ? notice(shown) : ""}
${facts([
    ["Type", words(item.category)], ["Raised", time(item.createdAt)], ["Assigned to", item.assignedTo ?? "No one"],
    ["About", aboutCase(c, item)],
  ])}
${events.length === 0 ? "" : html`<section class="thread"><h2>History</h2>
${events.map((event) => html`<article><p class="meta">${eventText(event)}, ${event.actor}, ${time(event.createdAt)}</p>${event.note ? html`<p class="body">${withLinks(event.note)}</p>` : ""}</article>`)}
</section>`}
${await outcomeForms(c, path, item, draft.outcome ?? {})}
${item.resolvedAt ? "" : html`<form class="panel" method="post" action="${path}/assign">
<label for="to">Assign to</label><select id="to" name="to"><option value="${me}">Me</option>${agents.filter(({ id }) => id !== me).map(({ id, name }) => html`<option value="${id}">${name}</option>`)}<option value="">No one</option></select>
<button type="submit">Assign</button>
</form>`}
<form class="panel" method="post" action="${path}/comment">
<label for="comment">Comment</label><textarea id="comment" name="note" rows="3" maxlength="2000" required>${draft.comment ?? ""}</textarea>
<button type="submit">Add comment</button>
</form>
${item.resolvedAt ? "" : html`<form class="panel" method="post" action="${path}/resolve">
<label for="resolution">How it was resolved</label><textarea id="resolution" name="note" rows="3" maxlength="2000" required>${draft.resolve ?? ""}</textarea>
<button class="primary" type="submit">Resolve case</button>
</form>`}`, status);
}

async function changeProblemCase(c: Ctx) {
  const { db, now } = c.get("services");
  const id = uuidParam(c);
  if (!(await findProblemCase(db, id))) throw requestFailed(404);
  const me = signedIn(c).subject;
  const action = c.req.param("action");
  let change: CaseChange;
  if (action === "assign") {
    const to = await field(c, "to") || null;
    if (to && to !== me && !(await caseWorkers(db)).some((agent) => agent.id === to)) return showProblemCase(c, {}, ["Choose someone from the list.", true], 400);
    change = { action, to };
  } else if (action === "comment" || action === "resolve") {
    const note = await field(c, "note");
    if (!note || note.length > 2000) {
      return showProblemCase(c, { [action]: note }, [note ? "Shorten it to 2,000 characters." : action === "comment" ? "Write a comment first." : "Say how it was resolved.", true], 400);
    }
    change = { action, note };
  } else throw requestFailed(404);
  const isChanged = await (change.action === "resolve" ? resolveCase(db, now(), id, me, change.note) : changeCase(db, now(), id, me, change));
  const done = !isChanged ? "already-resolved" : change.action === "assign" ? (change.to ? "assigned" : "unassigned") : change.action === "comment" ? "commented" : "resolved";
  return c.redirect(`/staff/problem-cases/${id}?done=${done}`, 303);
}

const starCount = (rating: number) => `${rating} star${rating === 1 ? "" : "s"}`;
async function showQueue(c: Ctx) {
  const all = await listTickets(c.get("services").db);
  const isClosedView = c.req.query("view") === "closed";
  const [open, closed] = [all.filter(({ status }) => status !== "Closed"), all.filter(({ status }) => status === "Closed")];
  const ratings = closed.flatMap(({ rating }) => rating ?? []);
  const average = ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length;
  const view = (path: string, name: string, count: number, isShown: boolean) =>
    html`<a href="${path}"${isShown ? html` aria-current="page"` : ""}>${name} (${count})</a>`;
  const shown = isClosedView ? closed : open;
  return page(c, "Support queue", html`<h1>Support queue</h1>
<nav class="views" aria-label="Tickets">${view("/staff/support", "Open", open.length, !isClosedView)}${view("/staff/support?view=closed", "Closed", closed.length, isClosedView)}</nav>
${isClosedView && ratings.length > 0 ? facts([["Average rating", `${average.toFixed(1)} out of 5`], ["Ratings", String(ratings.length)]]) : ""}
${shown.length === 0 ? empty(isClosedView ? "No closed tickets." : "No open tickets.")
    : table(["Ticket", "Latest message", isClosedView ? "Rating" : "Status", "Updated"], shown.map((ticket) => [
      html`<a href="/staff/support/${ticket.id}">${words(ticket.category)}</a>`, ticket.latestMessage,
      isClosedView ? (ticket.rating ? starCount(ticket.rating) : "Not rated") : pills(ticket.status, ...(ticket.isUrgent ? ["Urgent"] : [])),
      time(ticket.updatedAt),
    ]))}`);
}

const withLinks = (message: string) => linkParts(message).map(({ text, isLink }) =>
  (isLink ? html`<a href="${text}" target="_blank" rel="noopener noreferrer nofollow">${text}</a>` : text));

const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const filesOf = ({ id, attachments }: Awaited<ReturnType<typeof ticketResponse>>, messageId: string) => {
  const files = attachments.filter((file) => file.messageId === messageId);
  return files.length === 0 ? "" : html`<ul class="files">${files.map((file) =>
    html`<li><a href="/staff/support/${id}/files/${file.id}">${file.originalFileName}</a> ${fileSize(file.sizeBytes)}</li>`)}</ul>`;
};
async function downloadFile(c: Ctx) {
  const { id } = await staffTicket(c);
  const fileId = c.req.param("fileId") ?? "";
  const file = isUuid(fileId) ? await downloadAttachment(c.get("services"), id, fileId.toLowerCase(), signedIn(c).subject) : null;
  if (!file) throw requestFailed(404);
  return file;
}

/** The booking a ticket is about, if it belongs to the customer who wrote. Anyone can type someone else's reference. */
async function bookingOf(c: Ctx, reference: string | null, subject: string | null) {
  const { db } = c.get("services");
  if (!subject || !reference || !isUuid(reference)) return "";
  const owned = await db.one(
    "select 1 from booking.checkout_sessions s join consumer.customers u on u.id = s.customer_id where s.id = $1 and u.subject = $2", [reference, subject]);
  const checkout = owned ? await loadCheckout(db, reference.toLowerCase()) : null;
  if (!checkout) return "";
  return html`<section class="panel"><div class="title"><h2>Booking</h2>${pill(checkout.status)}</div>
${currentRevision(checkout).components.map((component) => {
    const { title, lines } = describe(english, component.facts, component.productDetail);
    return title ? html`<h3>${title}</h3>${facts(lines.map(({ label, values }) => [label, values.join(", ")]))}` : html`<p>${component.productDetail}</p>`;
  })}
<p><a href="/staff/bookings/${checkout.id}">Open booking</a></p></section>`;
}

const ticketNotices: Record<string, Notice> = {
  replied: ["Your reply was added."],
  closed: ["The ticket is closed."],
  "already-closed": ["The ticket was closed before your reply was sent. Your reply was not added.", true],
  locked: ["The ticket is locked."],
  "not-locked": ["The ticket was opened again, so it was not locked.", true],
  "link-sent": ["A new link was sent to the customer. The old one no longer works."],
  "link-not-sent": ["The old link no longer works, but the new one could not be sent.", true],
  "link-revoked": ["The customer's link no longer works."],
};

const staffTicket = async (c: Ctx) => {
  const ticket = await findTicket(c.get("services").db, uuidParam(c));
  if (!ticket) throw requestFailed(404);
  return ticket;
};
async function showTicket(c: Ctx, draft = "", shown = noticeIn(c, ticketNotices), status: 200 | 400 | 409 = 200) {
  const { id, customerSubject } = await staffTicket(c);
  const { db } = c.get("services");
  const [ticket, undelivered] = await Promise.all([ticketResponse(db, id), undeliveredEmails(db, id)]);
  const notDelivered = (messageId: string) => {
    const reason = undelivered.get(messageId);
    return reason ? html`<p class="undelivered">Email not delivered: ${words(reason.replace(/^email_/, ""))}</p>` : "";
  };
  const path = `/staff/support/${id}`;
  return page(c, "Support ticket", html`<p><a href="/staff/support">Support queue</a></p>
<div class="title"><h1>${words(ticket.category)}</h1>${pills(ticket.status, ...(ticket.lockedAt ? ["Locked"] : []), ...(ticket.isUrgent ? ["Urgent"] : []))}</div>
${shown ? notice(shown) : ""}
${facts([
    ["Name", ticket.contactName], ["Email", ticket.contactEmail],
    ...(ticket.bookingReference ? [["Booking reference",
      html`<a href="/staff/bookings?query=${encodeURIComponent(ticket.bookingReference)}">${ticket.bookingReference}</a>`] as [string, Html]] : []),
    ...(ticket.rating ? [["Customer's rating", starCount(ticket.rating)] as [string, string]] : []),
    ["Ticket ID", code(id)],
  ])}
${newCouponLink(c, "request", id)}
${await bookingOf(c, ticket.bookingReference, customerSubject)}
<section class="thread"><h2>Messages</h2>
${ticket.messages.map((message) => html`<article class="${message.authorType.toLowerCase()}"><p class="meta">${message.authorType}, ${time(message.createdAt)}</p><p class="body">${withLinks(message.body)}</p>${filesOf(ticket, message.id)}${notDelivered(message.id)}</article>`)}
</section>
${ticket.status === "Closed" ? ticket.lockedAt ? "" : html`<form method="post" action="${path}/lock"><button type="submit">Lock ticket</button></form>` : html`<form class="panel" method="post" action="${path}/reply">
<label for="body">Reply</label><textarea id="body" name="body" rows="5" maxlength="4000" required>${draft}</textarea>
<button class="primary" type="submit">Send reply</button>
</form>
<form method="post" action="${path}/close"><button type="submit">Close ticket</button></form>`}
${customerSubject ? "" : html`<section class="panel"><h2>Customer's link</h2><div class="actions">
<form method="post" action="${path}/new-link"><button type="submit">Send a new link</button></form>
<form method="post" action="${path}/revoke-link"><button type="submit">Turn off the link</button></form>
</div></section>`}`, status);
}

async function replyToTicket(c: Ctx) {
  const { id } = await staffTicket(c);
  const body = await field(c, "body");
  const { db, now } = c.get("services");
  try {
    checkMessage(body);
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    return showTicket(c, body, [body ? "Shorten the reply to 4,000 characters." : "Write a reply first.", true], 400);
  }
  const refused = await reply(db, now(), id, "Support", signedIn(c).subject, body);
  return c.redirect(`/staff/support/${id}?done=${refused ? "already-closed" : "replied"}`, 303);
}

const subjectNames: Record<Subject, string> = { supportTicket: "Support ticket ID", componentBooking: "Booking ID", customer: "Customer ID" };
/** The records that something deletes, and so can be held. */
const holdable: Partial<Record<RecordClass, string>> = {
  BookingRelatedSupportTicket: "Support ticket about a booking", GeneralSupportTicket: "General support ticket",
  SupportAttachment: "Support ticket attachments", SecurityAuditRecord: "Support ticket access records",
  WebhookPayloadBody: "Supplier messages about a booking", NotificationRenderedContent: "Customer notifications about a booking",
  OrganiserMessages: "Messages from an organiser", ArrivalNotes: "Arrival instructions for a stay", StayRequests: "Requests to a hotel", GuestNames: "Names on a hotel booking", FlightRequests: "Requests to an airline", AddOnCodes: "eSIM and ride codes", MembershipNumbers: "Loyalty programmes of a booking", AbandonedCheckoutState: "Unfinished checkouts", PayoutRecipient: "Recipients of points payouts", CustomerAccountClosure: "Closed customer account",
};
const holdNotices: Record<string, Notice> = { placed: ["The hold is in place."], released: ["The hold is released."] };
interface HoldForm { matter: string; reason: string; review: string; records: string; subject: string }

async function showHolds(c: Ctx, form?: HoldForm, shown: Notice | undefined = noticeIn(c, holdNotices), status: 200 | 400 = 200) {
  const { db, now } = c.get("services");
  const inSixMonths = now();
  inSixMonths.setUTCMonth(inSixMonths.getUTCMonth() + 6);
  const { matter, reason, review, records, subject } = form
    ?? { matter: "", reason: "", review: inSixMonths.toISOString().slice(0, 10), records: "BookingRelatedSupportTicket", subject: "" };
  const holds = await listHolds(db);
  const options = Object.entries(holdable) as [RecordClass, string][];
  return page(c, "Legal holds", html`<h1>Legal holds</h1>
${shown ? notice(shown) : ""}
<form class="panel grid" method="post" action="/staff/legal-holds">
<h2 class="wide">Place a hold</h2>
<div><label for="matter">Matter reference</label><input id="matter" name="matter" value="${matter}" maxlength="200" required></div>
<div><label for="review">Review by</label><input id="review" name="review" type="date" value="${review}" required></div>
<div><label for="records">Records to keep</label><select id="records" name="records">
${(Object.entries(subjectNames) as [Subject, string][]).map(([kind, name]) => html`<optgroup label="By ${name.charAt(0).toLowerCase()}${name.slice(1)}">
${options.filter(([recordClass]) => policies[recordClass].subject === kind).map(([recordClass, label]) =>
    html`<option value="${recordClass}"${recordClass === records ? html` selected` : ""}>${label}</option>`)}
</optgroup>`)}
</select></div>
<div><label for="subject">ID of the ticket, booking or customer</label><input id="subject" name="subject" value="${subject}" autocomplete="off" spellcheck="false" required></div>
<div class="wide"><label for="reason">Reason</label><textarea id="reason" name="reason" rows="3" maxlength="2000" required>${reason}</textarea></div>
<button class="primary" type="submit">Place hold</button>
</form>
<h2>Holds</h2>
${holds.length === 0 ? html`<p>No holds have been placed.</p>` : holds.map((hold) => html`<section class="panel">
<div class="title"><h3>${hold.matterReference}</h3>${pill(hold.isActive ? "Active" : "Released")}</div>
<p>${hold.reason}</p>
<ul>${hold.scopes.map((scope) => html`<li>${holdable[scope.recordClass] ?? words(scope.recordClass)}: ${
    code(scope.customerId ?? scope.componentBookingId ?? scope.supportTicketId ?? "")}</li>`)}</ul>
<p>Placed ${time(hold.createdAtUtc)}. Review by ${time(hold.reviewByUtc)}.</p>
${hold.releasedAtUtc ? html`<p>Released ${time(hold.releasedAtUtc)}: ${hold.releaseReason}</p>`
    : html`<details><summary>Release this hold</summary><form method="post" action="/staff/legal-holds/${hold.id}/release">
<label for="release-${hold.id}">Reason for release</label><input id="release-${hold.id}" name="reason" maxlength="900" required>
<button class="primary" type="submit">Release hold</button></form></details>`}
</section>`)}`, status);
}

async function placeHoldFromForm(c: Ctx) {
  const form: HoldForm = {
    matter: await field(c, "matter"), reason: await field(c, "reason"), review: await field(c, "review"),
    records: await field(c, "records"), subject: await field(c, "subject"),
  };
  const again = (text: string) => showHolds(c, form, [text, true], 400);
  if (!form.matter || !form.reason) return again("Enter the matter reference and the reason.");
  if (!isUuid(form.subject)) return again("Paste the full ID.");
  const kind = Object.hasOwn(holdable, form.records) ? policies[form.records as RecordClass].subject : null;
  if (!kind) return again("Choose which records to keep.");
  const input = holdBody.safeParse({
    matterReference: form.matter, reason: form.reason, reviewByUtc: `${form.review}T00:00:00Z`,
    scopes: [{ recordClass: form.records, [`${kind}Id`]: form.subject }],
  });
  if (!input.success) return again("Check the review date and the length of each answer.");
  const { db, now } = c.get("services");
  await placeHold(db, now(), signedIn(c).subject, input.data);
  return c.redirect("/staff/legal-holds?done=placed", 303);
}

async function releaseHoldFromForm(c: Ctx) {
  const input = releaseBody.safeParse({ releaseReason: await field(c, "reason") });
  if (!input.success || !input.data.releaseReason) return showHolds(c, undefined, ["Enter the reason for the release.", true], 400);
  const { db, now } = c.get("services");
  await releaseHold(db, now(), signedIn(c).subject, uuidParam(c), input.data.releaseReason);
  return c.redirect("/staff/legal-holds?done=released", 303);
}

export const createAdminApp = (services: Services, staff: StaffSignIn) => {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("correlationId", uuidv7(new Date()));
    c.set("services", services);
    c.set("principal", null);
    // Browsers name the site a form was sent from, so another website cannot act for someone signed in here.
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("origin") !== new URL(c.req.url).origin) throw requestFailed(403);
    c.set("principal", await services.authenticate(c.req.raw.headers));
    await next();
  });
  app.onError((error, c) => {
    const status = error instanceof Problem ? error.status : 500;
    if (status === 404) return notFound(c);
    if (status === 429) return page(c, "Too many requests", html`<h1>Too many requests</h1><p>Wait a minute, then try again.</p>`, 429);
    if (status === 403) return noAccess(c);
    // A form that no page of ours sends.
    if (status === 400) return page(c, "Something went wrong", html`<h1>Something went wrong</h1><p>Go back and try again.</p>`, 400);
    console.error(JSON.stringify({ message: "staff page failed", correlationId: c.get("correlationId"), error: String(error), stack: error.stack }));
    return page(c, "Something went wrong", html`<h1>Something went wrong</h1><p>Go back and try again.</p>`, 500);
  });
  const notFound = (c: Ctx) => page(c, "Page not found", html`<h1>Page not found</h1><p>It may have been removed, or the link is wrong.</p>`, 404);
  app.notFound(notFound);

  app.get("/", home);
  addAccountPages(app, staff);

  const agents = new Hono<AppEnv>()
    .use(requireAccess(isAgent), limited("SUPPORT"))
    .get("/bookings", showBookings)
    .get("/bookings/:id", (c) => showBooking(c))
    .post("/bookings/:id/refunds/:componentId", payRefundFromForm)
    .post("/bookings/:id/extras/:saleId/refund", (c) => changeExtraFromForm(c, "refund"))
    .post("/bookings/:id/extras/:saleId/failure", (c) => changeExtraFromForm(c, "failure"))
    .post("/bookings/:id/names/:changeId", answerNameFromForm)
    .post("/bookings/:id/requests/:requestId", answerFromForm)
    .post("/bookings/:id/flight-requests/:requestId", answerFlightFromForm)
    .post("/bookings/:id/flight-withdrawals/:requestId", finishWithdrawalFromForm)
    .post("/bookings/:id/memberships/:componentId/:travellerId", refuseMembership)
    .route("/bookings/:id/cancellations/:componentId", cancellationPages)
    .get("/problem-cases", showProblemCases)
    .get("/problem-cases/:id", (c) => showProblemCase(c))
    .post("/problem-cases/:id/outcome", settleFromForm)
    .post("/problem-cases/:id/:action", changeProblemCase)
    .get("/support", showQueue)
    .get("/support/:id", (c) => showTicket(c))
    .get("/support/:id/files/:fileId", downloadFile)
    .post("/support/:id/reply", replyToTicket)
    .post("/support/:id/close", async (c) => {
      const { id } = await staffTicket(c);
      await closeTicket(services.db, services.now(), id, signedIn(c).subject);
      return c.redirect(`/staff/support/${id}?done=closed`, 303);
    })
    .post("/support/:id/lock", async (c) => {
      const { id } = await staffTicket(c);
      const isLocked = await lockTicket(services.db, services.now(), id, signedIn(c).subject);
      return c.redirect(`/staff/support/${id}?done=${isLocked ? "locked" : "not-locked"}`, 303);
    })
    .post("/support/:id/new-link", async (c) => {
      const ticket = await staffTicket(c);
      const isSent = await replaceGuestLink(services, ticket, signedIn(c).subject);
      return c.redirect(`/staff/support/${ticket.id}?done=${isSent ? "link-sent" : "link-not-sent"}`, 303);
    })
    .post("/support/:id/revoke-link", async (c) => {
      const { id } = await staffTicket(c);
      await revokeGuestLink(services.db, services.now(), id, signedIn(c).subject);
      return c.redirect(`/staff/support/${id}?done=link-revoked`, 303);
    });
  const officers = new Hono<AppEnv>()
    .use(requireAccess(isOfficer), limited("SUPPORT"))
    .get("/", (c) => showHolds(c))
    .post("/", placeHoldFromForm)
    .post("/:id/release", releaseHoldFromForm);
  const only = (has: (c: Ctx) => boolean, pages: Hono<AppEnv>) => new Hono<AppEnv>().use(requireAccess(has), limited("SUPPORT")).route("/", pages);
  // Before the agents' pages, whose check would otherwise apply to them too.
  app.route("/staff/legal-holds", officers);
  app.route("/staff/coupons", only(isRewardsManager, couponPages));
  app.route("/staff/rewards/report", only(isRewardsManager, reportPages));
  app.route("/staff/rewards", only(isRewardsManager, rewardsPages));
  app.route("/staff/payouts", only(isPayoutOfficer, payoutPages));
  app.route("/staff/esims/attention", only(canSeeEsims, esimAttentionPages));
  app.route("/staff/esims/orders", only(canSeeEsims, esimOrderPages));
  app.route("/staff/esims/cruises", only(canSeeEsims, esimCruisePages));
  app.route("/staff/esims/unmet", only(canSeeEsims, esimUnmetPages));
  app.route("/staff/esims/reports", only(canSeeEsims, esimReportPages));
  app.route("/staff/esims/funds", only(canSeeEsims, esimFundPages));
  app.route("/staff/esims/payments", only(canSeeEsims, esimPaymentPages));
  app.route("/staff/esims/deliveries", only(canSeeEsims, esimDeliveryPages));
  app.route("/staff/esims/places", only(canSeeEsims, esimPlacePages));
  app.route("/staff/esims/products", only(canSeeEsims, esimProductPages));
  app.route("/staff/esims/prices/drafts", only(canSeeEsims, esimDraftPages));
  app.route("/staff/esims/prices", only(canSeeEsims, esimPricePages));
  app.route("/staff/esims/pricing", only(canSeeEsims, esimPricingPages));
  app.route("/staff/esims/margins", only(canSeeEsims, esimMarginPages));
  app.route("/staff/esims", only(canSeeEsims, esimPages));
  app.route("/staff/money", only(isSupplierManager, moneyPages));
  app.route("/staff/suppliers/airline-links", only(isSupplierManager, airlineLinkPages));
  app.route("/staff/suppliers/programmes", only(isSupplierManager, programmePages));
  app.route("/staff/suppliers", only(isSupplierManager, supplierPages));
  app.route("/staff", agents);
  return app;
};
