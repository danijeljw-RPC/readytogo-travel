import { html } from "hono/html";
import type { Ctx } from "../lib/api.ts";

export type Html = ReturnType<typeof html>;

export const isAgent = (c: Ctx): boolean => c.get("principal")?.roles.includes("support-agent") ?? false;
export const isOfficer = (c: Ctx): boolean => c.get("principal")?.roles.includes("legal-hold-officer") ?? false;
export const isRewardsManager = (c: Ctx): boolean => c.get("principal")?.roles.includes("rewards-manager") ?? false;
export const isPayoutOfficer = (c: Ctx): boolean => c.get("principal")?.roles.includes("payout-officer") ?? false;
/** Says what we sell from hotel and flight suppliers, and stops it. */
export const isSupplierManager = (c: Ctx): boolean => hasRole(c, "supplier-manager");
const hasRole = (c: Ctx, role: string): boolean => c.get("principal")?.roles.includes(role) ?? false;
/** Reads what we pay for eSIMs, changes what is not published yet, and publishes. Each is a role of its own, and the last two can read too. */
export const canEditEsims = (c: Ctx): boolean => hasRole(c, "esim-editor");
export const canPublishEsims = (c: Ctx): boolean => hasRole(c, "esim-publisher");
export const canSeeEsims = (c: Ctx): boolean => hasRole(c, "esim-viewer") || canEditEsims(c) || canPublishEsims(c);
/** Coupons already given out can be looked after even while no new ones are. */
export const canIssueCoupons = (c: Ctx): boolean => isRewardsManager(c) && c.get("services").couponsEnabled;

/** The areas this person may open. */
export const areasFor = (c: Ctx): (readonly [path: string, name: string])[] => [
  ...(isAgent(c) ? [["/staff/support", "Support queue"], ["/staff/bookings", "Bookings"], ["/staff/problem-cases", "Problem cases"]] as const : []),
  ...(isRewardsManager(c) ? [["/staff/rewards", "Points"], ["/staff/coupons", "Coupons"]] as const : []),
  ...(isPayoutOfficer(c) ? [["/staff/payouts", "Payouts"]] as const : []),
  ...(canSeeEsims(c) ? [["/staff/esims", "eSIMs"]] as const : []),
  ...(isSupplierManager(c) ? [["/staff/suppliers", "Suppliers"], ["/staff/money", "Commission"]] as const : []),
  ...(isOfficer(c) ? [["/staff/legal-holds", "Legal holds"]] as const : []),
];

const contentSecurityPolicy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "img-src 'self'", "font-src 'self'", "style-src 'self'",
].join("; ");

export const page = (c: Ctx, title: string, main: Html, status: 200 | 400 | 401 | 403 | 404 | 409 | 429 | 500 = 200) => c.html(html`<!DOCTYPE html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Ready To Go Travel admin</title>
<link rel="icon" href="/pay/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/pay/assets/tokens.css">
<link rel="stylesheet" href="/admin/assets/admin.css">
</head>
<body>
<header>
<a class="wordmark" href="/"><img src="/pay/assets/brand-mark.svg" alt="" width="44" height="44"><span>Ready To Go Travel <small>Admin</small></span></a>
${c.get("principal") ? html`<nav aria-label="Main">
${areasFor(c).map(([path, name]) => html`<a href="${path}"${c.req.path.startsWith(path) ? html` aria-current="page"` : ""}>${name}</a>`)}
<form method="post" action="/sign-out"><button class="link" type="submit">Sign out</button></form>
</nav>` : ""}
</header>
<main>
${main}
</main>
</body>
</html>`, status, {
  "cache-control": "no-store",
  "content-security-policy": contentSecurityPolicy,
  // The address is needed when a form is sent, to check that it came from here.
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex",
});

/** "BookingPending" and "supplier_declined_booking" both become plain words. */
export function words(code: string | null): string {
  const text = (code ?? "").replace(/[_-]+/g, " ").replace(/(?<=[^ ])(?=[A-Z])/g, " ").replace(/([a-z])(\d)/g, "$1 $2").trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const tones: Record<string, string> = {
  Completed: "good", Confirmed: "good", Captured: "good", Closed: "good", Refunded: "good", PartlyRefunded: "good",
  Failed: "bad", RequiresSupport: "bad", OutcomeUnknown: "bad", Urgent: "bad", HasAProblem: "bad",
  BookingPending: "wait", PaymentPending: "wait", RefundRequired: "wait", Authorised: "wait", Processing: "wait", WaitingOnSupport: "wait", Active: "wait",
};
export const pill = (status: string, tone = tones[status] ?? "plain") => html`<span class="pill ${tone}">${words(status)}</span>`;

export type Notice = [text: string, isError?: boolean];
export const notice = ([text, isError]: Notice) =>
  html`<p class="notice ${isError ? "error" : "success"}" role="${isError ? "alert" : "status"}">${text}</p>`;
/** What a page says after a change, by the name in its address. Anybody can type one that does not exist. */
export const noticeIn = (c: Ctx, notices: Record<string, Notice>): Notice | undefined => {
  const done = c.req.query("done") ?? "";
  return Object.hasOwn(notices, done) ? notices[done] : undefined;
};

/** Tags side by side, with a gap that stays when they wrap onto two lines. */
export const pills = (...statuses: string[]) => html`<div class="pills">${statuses.map((status) => pill(status))}</div>`;

/** A table that turns into labelled rows on a phone. */
export const table = (headings: string[], rows: (Html | string)[][]) => html`<div class="table"><table>
<thead><tr>${headings.map((heading) => html`<th>${heading}</th>`)}</tr></thead>
<tbody>${rows.map((cells) => html`<tr>${cells.map((cell, index) => html`<td data-label="${headings[index]}"><div>${cell}</div></td>`)}</tr>`)}</tbody>
</table></div>`;

export const facts = (items: [name: string, value: Html | string][]) =>
  html`<dl>${items.map(([name, value]) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>`;

export const empty = (text: string) => html`<div class="empty"><img src="/admin/assets/empty.svg" alt="" width="352" height="264"><p>${text}</p></div>`;
export const code = (value: string) => html`<code>${value}</code>`;
/** Text as it was typed, line by line. */
export const lines = (text: string) => html`<span class="body">${text}</span>`;
