import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { html, raw } from "hono/html";
import type { CancellationRequest } from "../src/booking/cancellations.ts";
import {
  accountClosedEmail, bookingCancelledEmail, bookingChangeEmail, bookingConfirmedEmail, bookingFailedEmail, bookingPendingEmail,
  extrasFailedEmail, bookingReminderEmail, cancellationDeclinedEmail, cancellationRequestedEmail, deadlineEmail, itineraryEmail, paymentCheckedEmail, refundKnownEmail, refundNoneEmail, refundPaidEmail, ticketNewsEmail, stayNewsEmail, voucherNewsEmail, organiserMessageEmail, type Booked,
} from "../src/email/bookings.ts";
import { type Email, renderHtml, renderText } from "../src/email/layout.ts";
import {
  accountExistsEmail, addressCodeEmail, backupCodeUsedEmail, esimClaimEmail, esimEndingEmail, esimLowDataEmail, passwordChangedEmail, passwordCodeEmail, payoutCodeEmail, payoutFailedEmail, payoutPaidEmail, payoutRejectedEmail, payoutRequestedEmail, pointsTermsEmail, staffAlertEmail, supportEmail, twoStepOnEmail,
} from "../src/email/messages.ts";
import { languages } from "../src/lib/translations.ts";
import { wordsIn } from "../src/lib/words.ts";
import type { SupportTemplate } from "../src/support/notifications.ts";

// Usage: npm run emails
// Writes docs/emails/index.html, which shows every email with made-up details.

const to = "marlowe@example.com";
const out = {
  identity: "1", marketingCarrier: "ZZ", flightNumber: "437", origin: "SYD", destination: "MEL",
  scheduledDeparture: "2027-02-11T14:00:00+11:00", scheduledArrival: "2027-02-11T15:35:00+11:00",
};
const back = {
  ...out, identity: "2", flightNumber: "488", origin: "MEL", destination: "SYD",
  scheduledDeparture: "2027-02-13T22:50:00+11:00", scheduledArrival: "2027-02-14T00:15:00+11:00",
};
const flight: Booked = {
  product: "Flight", detail: "ZZ437 SYD to MEL, 11 Feb 2027 14:00. Economy Saver fare. 1 checked bag. Refundable, fees may apply. Changes allowed, fees may apply.",
  amount: 1284.6, currency: "AUD", paymentStatus: "Captured", isCollected: true, travellers: ["Marlowe Pemberton", "Robin Pemberton"], refundPaid: null, hasArrivalNotes: false,
  trip: { confirmation: "RZPNX8", hotel: null, flights: [out, back] },
  costs: {
    currency: "AUD", price: 1214.6, base: 1002.35, taxes: 187.25, fees: 25, discount: 0, points: null, total: 1284.6, atProperty: 0, later: [], dueNow: 0, paid: [{ currency: "AUD", amount: 1284.6 }], refunded: [], refundOwed: [], isRefundUnknown: false,
    extras: [
      { category: "seat", name: "Seat 12A", seat: "12A", origin: "SYD", destination: "MEL", quantity: 1, amount: 25 },
      { category: "bag", name: "Checked bag 23 kg", seat: null, origin: "MEL", destination: "SYD", quantity: 1, amount: 45 },
    ],
  },
};
const hotel = {
  propertyName: "Harbour View Hotel Melbourne", checkIn: "2027-02-11", checkOut: "2027-02-13", room: "Queen Room", inclusions: ["Breakfast included"],
  cancellationPolicy: "Refundable under policy",
};
const stay: Booked = {
  ...flight, product: "Hotel", amount: 734.81,
  costs: { ...flight.costs!, price: 754.81, base: 689.32, taxes: 65.49, fees: 0, extras: [], discount: 20, total: 734.81, atProperty: 12.5, paid: [{ currency: "AUD", amount: 734.81 }] },
  trip: { confirmation: "HV-204518", hotel, flights: [] },
  detail: "Harbour View Hotel Melbourne, Queen Room, 11 Feb 2027 to 13 Feb 2027. Breakfast included. Free cancellation until 10 Feb 2027 00:00 local time at the hotel.",
};
const tour: Booked = {
  ...flight, product: "Experience", amount: 101.25, costs: { ...flight.costs!, price: 101.25, base: null, taxes: null, fees: null, extras: [], total: 101.25, paid: [{ currency: "AUD", amount: 101.25 }] },
  trip: { confirmation: "TOUR-204518", hotel: null, flights: [], experience: {
    title: "Morning tour of the old town", option: "In English", startsAt: "2027-02-12T09:30:00", startsAtZoned: "2027-02-12T09:30:00+01:00", country: "FR", duration: 120, meetingPoint: "At the main entrance.", hasVoucher: true, said: null, saidMeetingPoint: null, isElsewhere: false } },
  detail: "Morning tour of the old town, In English, 12 Feb 2027 09:30. Free cancellation up to 24 hours before the experience starts.",
};
const request: CancellationRequest = {
  requestedAt: "2026-12-28T08:00:00Z", acceptedAt: null, refundAmount: 634.81, cancellationFee: 100, currency: "AUD", isEstimate: false,
};
const flightRequest = { ...request, refundAmount: 1084.6, cancellationFee: 200 };
const cancelled = { flags: ["status"], diff: [{ path: "status", changeType: "replaced" as const, oldValue: "Confirmed", newValue: "Cancelled" }] };
const support = (template: SupportTemplate, change: object = {}): Email => supportEmail({
  dedupeKey: "k", recipientEmail: to, template,
  payload: { contactName: "Marlowe", ticketId: "t", category: "General", isGuest: false, isFromSupport: false, ...change },
} as Parameters<typeof supportEmail>[0], "https://api.readytogo.travel");
const payout = { channel: "PayPal" as const, points: 1234, fee: 1, amount: 11.34, recipient: { name: "M••• P•••", account: "m•••@example.com" } };
const usage = { esimId: "1", plan: "Japan 5 GB, 30 days", remainingBytes: 900e6, initialBytes: 5e9, isUnlimited: false, endsAt: new Date("2027-02-12T04:30:00Z") };
const guest = { isGuest: true, guestToken: "example" };

interface Sample { id: string; group: string; name: string; email: Email }
const group = (name: string, emails: Record<string, Email>): Sample[] => Object.entries(emails).map(([title, email]) =>
  ({ id: `${name} ${title}`.toLowerCase().replace(/[^a-z0-9]+/g, "-"), group: name, name: title, email }));

export const samples: Sample[] = [
  ...group("Bookings", {
    "Flight confirmed": bookingConfirmedEmail(to, flight),
    "Hotel confirmed": bookingConfirmedEmail(to, stay),
    "Confirmed, no reference yet": bookingConfirmedEmail(to, { ...flight, trip: null }),
    "Activity confirmed": bookingConfirmedEmail(to, tour),
    "Activity tickets": voucherNewsEmail(to, tour),
    "Activity message": organiserMessageEmail(to, tour),
    "Activity reminder": bookingReminderEmail(to, { ...tour, trip: tour.trip! }),
    "Still being confirmed": bookingPendingEmail(to, flight),
    "Payment being checked": bookingPendingEmail(to, { ...stay, paymentStatus: "OutcomeUnknown" }),
    "Booking failed": bookingFailedEmail(to, { ...flight, trip: null }),
    "Payment checked, not taken": paymentCheckedEmail(to, stay, { isTaken: false }),
    "Payment checked, refund owed": paymentCheckedEmail(to, stay, { isTaken: true }),
    "Flight reminder": bookingReminderEmail(to, { ...flight, trip: flight.trip! }),
    "Hotel reminder": bookingReminderEmail(to, { ...stay, trip: stay.trip! }),
    "Hotel details": stayNewsEmail(to, { ...stay, trip: { ...stay.trip!, hotelConfirmation: "48213077" } }, { hasNumber: true, hasNotes: true }),
    "Flight confirmed, with the supplier's desk": bookingConfirmedEmail(to, { ...flight, desk: { name: "Nuitée flight support", email: "flights@example.com", urgentPhone: "+61255500100" } }),
    "Stay confirmed, with an earlier one still booked": bookingConfirmedEmail(to, { ...stay, hasOldStay: true }),
    "Airline reference": ticketNewsEmail(to, flight, { isNew: true }),
    "Airline reference changed": ticketNewsEmail(to, flight, { isNew: false }),
    "Itinerary": itineraryEmail(to, { ...flight, extras: [{ category: "seat", name: "Seat", seat: "12A", origin: "SYD", destination: "MEL", quantity: 1 }] }),
    "Free cancellation ending": deadlineEmail(to, { ...stay, detail: `${stay.detail} Cancelling after 10 Feb 2027 00:00 local time at the hotel costs up to AUD 734.81.` }),
  }),
  ...group("Other languages", Object.fromEntries(languages.map((language) => [language, bookingConfirmedEmail(to, language === "ar" ? stay : flight, wordsIn(language))]))),
  ...group("Cancellations", {
    "Cancellation requested": cancellationRequestedEmail(to, flight, flightRequest),
    "Declined by the airline": cancellationDeclinedEmail(to, flight),
    "Declined by the hotel": cancellationDeclinedEmail(to, stay),
    "Cancelled, with refund": bookingCancelledEmail(to, stay, request),
    "Cancelled, estimated refund": bookingCancelledEmail(to, flight, { ...flightRequest, isEstimate: true }),
    "Cancelled, refund not known": bookingCancelledEmail(to, flight, { ...flightRequest, refundAmount: null, cancellationFee: null }),
    "Cancelled, no refund": bookingCancelledEmail(to, stay, { ...request, refundAmount: 0, cancellationFee: 734.81 }),
    "Refund paid": refundPaidEmail(to, stay, { amount: 634.81, currency: "AUD" }),
    "Extras not added": extrasFailedEmail(to, flight, { currency: "AUD", extras: [{ name: "12A", flight: "SYD – MEL", refund: 30 }, { name: "1st additional bag prepaid", flight: "SYD – MEL", refund: 81.44 }] }),
    "Refund decided": refundKnownEmail(to, flight, { amount: 62.4, fee: 56.96, currency: "AUD" }),
    "Nothing refunded": refundNoneEmail(to, flight, { arePointsKept: false }),
    "Nothing refunded, points kept": refundNoneEmail(to, stay, { arePointsKept: true }),
    "Cancelled by the airline": bookingChangeEmail(to, flight, cancelled),
    "Cancelled by the hotel": bookingChangeEmail(to, stay, cancelled),
  }),
  ...group("Changes", {
    "Flight times": bookingChangeEmail(to, flight, {
      flags: ["schedule"], diff: [], after: flight.trip,
      before: { ...flight.trip!, flights: [{ ...out, scheduledDeparture: "2027-02-11T13:00:00+11:00", scheduledArrival: "2027-02-11T14:35:00+11:00" }, back] },
    }),
    "Hotel room": bookingChangeEmail(to, stay, {
      flags: ["room"], diff: [], after: stay.trip, before: { ...stay.trip!, hotel: { ...hotel, room: "Twin Room" } },
    }),
  }),
  ...group("Account", {
    "Confirm email address": addressCodeEmail(to, "48213907"),
    "Already has an account": accountExistsEmail(to),
    "Reset password": passwordCodeEmail(to, "48213907"),
    "Password changed": passwordChangedEmail(to),
    "Account closed": accountClosedEmail(to, {}),
    "Account closed, with points": accountClosedEmail(to, { pointsLost: 807 }),
  }),
  ...group("eSIMs", {
    "Link for a traveller": esimClaimEmail(to, { kind: "Link", plan: "Japan 5 GB, 30 days", url: "https://my.readytogo.example/esims/claim#token" }),
    "Low on data": esimLowDataEmail(to, usage, "https://my.readytogo.example/esims/mine/1"),
    "No data left": esimLowDataEmail(to, { ...usage, remainingBytes: 0 }, "https://my.readytogo.example/esims/mine/1"),
    "Plan ends soon": esimEndingEmail(to, usage, "https://my.readytogo.example/esims/mine/1"),
    "Code for a traveller": esimClaimEmail(to, { kind: "Code", code: "48213907" }),
  }),
  ...group("Payouts", {
    "Confirm a payout": payoutCodeEmail(to, "48213907", payout),
    "Payout requested": payoutRequestedEmail(to, payout),
    "Payout paid": payoutPaidEmail(to, payout),
    "Payout not approved": payoutRejectedEmail(to, payout),
    "Payout failed": payoutFailedEmail(to, payout),
    "Payout failed, account closed": payoutFailedEmail(to, payout, undefined, { isLost: true }),
  }),
  ...group("Points", { "Terms changed": pointsTermsEmail(to) }),
  ...group("Staff", { "Two-step sign-in on": twoStepOnEmail(to), "Backup code used": backupCodeUsedEmail(to),
    "New for support": staffAlertEmail({
      requests: [{ category: "TravelWithin24Hours", isUrgent: true, count: 1 }, { category: "General", isUrgent: false, count: 2 }],
      problems: [{ reason: "refund_required", count: 1 }],
      payouts: 2,
      waitingPayouts: 1, isEsimBalanceLow: true,
    }, "https://admin.readytogo.travel"),
  }),
  ...group("Support", {
    "Guest request received": support("SupportTicketAcknowledgementGuest", guest),
    "Customer request received": support("SupportTicketAcknowledgementCustomer"),
    "Our reply, guest": support("SupportTicketMessageAdded", { isGuest: true, isFromSupport: true }),
    "Our reply, customer": support("SupportTicketMessageAdded", { isFromSupport: true }),
    "Message received": support("SupportTicketMessageAdded"),
    "Request closed": support("SupportTicketClosed"),
    "New guest link": support("SupportGuestLinkRotated", guest),
  }),
];

const style = `*{box-sizing:border-box}body{margin:0;display:grid;grid-template-columns:260px 1fr;height:100vh;font:16px/1.5 system-ui,sans-serif;color:#071a35;background:#fff}
nav{overflow:auto;padding:20px 12px;border-right:1px solid #c5d8e6}nav h1{margin:0 8px 8px;font-size:18px}nav h2{margin:16px 8px 4px;font-size:14px;color:#4a5f78}
nav a{display:block;padding:5px 8px;border-radius:6px;color:inherit;text-decoration:none}nav a:hover{background:#eef9ff}nav a[aria-current]{background:#0f62c4;color:#fff}
main{overflow:auto;padding:20px 24px}section{display:none}section.open{display:block}section>h2{margin:0 0 16px;font-size:20px}
.views{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start}figure{margin:0}figcaption{margin-bottom:6px;font-size:14px;color:#4a5f78}
iframe,pre{border:1px solid #c5d8e6;border-radius:8px;background:#fff}iframe{display:block;height:900px;max-width:100%}.desktop{width:640px}.phone{width:375px}
pre{margin:0;padding:16px;width:640px;max-width:100%;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
@media(max-width:800px){body{display:block;height:auto}nav{border:0;border-bottom:1px solid #c5d8e6}}`;
const script = `const show=()=>{const all=[...document.querySelectorAll("section")];const open=document.getElementById(location.hash.slice(1))||all[0];
for(const item of all)item.classList.toggle("open",item===open);
for(const link of document.querySelectorAll("nav a"))link.hash==="#"+open.id?link.setAttribute("aria-current","page"):link.removeAttribute("aria-current");
for(const frame of open.querySelectorAll("iframe"))fit(frame);document.querySelector("main").scrollTop=0};
const fit=(frame)=>{const root=frame.contentDocument?.documentElement;if(root&&frame.offsetWidth){frame.style.height="0";frame.style.height=root.scrollHeight+2+"px"}};
for(const frame of document.querySelectorAll("iframe"))frame.addEventListener("load",()=>fit(frame));addEventListener("hashchange",show);show();`;

const frame = (kind: string, name: string, email: string) =>
  html`<figure><figcaption>${name}</figcaption><iframe class="${kind}" title="${name}" sandbox="allow-same-origin" srcdoc="${email}"></iframe></figure>`;
export const page = (): string => `${html`<!DOCTYPE html>
<html lang="en-AU">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Emails</title><style>${raw(style)}</style></head>
<body>
<nav><h1>Emails</h1>
${[...Map.groupBy(samples, (sample) => sample.group)].map(([name, items]) => html`<h2>${name}</h2>
${items.map(({ id, name }) => html`<a href="#${id}">${name}</a>`)}`)}
</nav>
<main>
${samples.map(({ id, name, email }) => html`<section id="${id}"><h2>${name}</h2><div class="views">
${frame("desktop", "Desktop", renderHtml(email))}
${frame("phone", "Phone", renderHtml(email))}
<figure><figcaption>Plain text</figcaption><pre>${renderText(email)}</pre></figure>
</div></section>
`)}
</main>
<script>${raw(script)}</script>
</body>
</html>`}
`;

export const pagePath = join(import.meta.dirname, "../../docs/emails/index.html");
if (import.meta.main) {
  mkdirSync(dirname(pagePath), { recursive: true });
  writeFileSync(pagePath, page());
  console.log(`Wrote ${samples.length} emails to ${pagePath}`);
}
