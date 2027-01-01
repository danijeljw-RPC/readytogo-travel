import { Hono } from "hono";
import { html } from "hono/html";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
import { formatDate } from "../lib/dates.ts";
import { formatMoney } from "../lib/money.ts";
import { requestFailed } from "../lib/problem.ts";
import { reportMonth, type ReportMonth, reportMonths, type UsedVoucher, vouchersUsed } from "../rewards/redemption-report.ts";
import { code, empty, facts, isAgent, page, table } from "./layout.ts";
import { areaViews, aud, none, numberIn, pageLinks, pageSize, pointsText } from "./rewards.ts";

// What the vouchers behind points at checkout cost each month, for the accounts. It names no customer.

const area = "/staff/rewards/report";
const monthHeading = "Month (Sydney)";
const sumHeadings = ["Bookings", "Points", "AUD", "Cancelled in full", "AUD cancelled in full", "Points for eSIMs", "AUD for eSIMs", "eSIM points returned", "AUD of eSIM points returned"];
const sumTexts = (sum: ReportMonth) => [pointsText(sum.bookings), pointsText(sum.points), aud(sum.amount), pointsText(sum.cancelled), aud(sum.cancelledAmount), pointsText(sum.esimPoints), aud(sum.esimAmount), pointsText(sum.esimReturned), aud(sum.esimReturnedAmount)];
const voucherHeadings = ["Date (Sydney)", "Booking ID", "Nuitée booking ID", "Voucher code", "Points", "AUD", "State"];

const monthNames = new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", month: "long", year: "numeric" });
const monthName = (month: string): string => monthNames.format(new Date(`${month}-01`));
const monthIn = (c: Ctx): string => {
  const month = c.req.param("month") ?? "";
  if (!/^2\d{3}-(0[1-9]|1[0-2])$/.test(month)) throw requestFailed(404);
  return month;
};
const downloadLink = (path: string) => html`<a class="button" href="${path}/download">Download CSV</a>`;

async function showMonths(c: Ctx) {
  const { db, now } = c.get("services");
  const shown = numberIn(c, "page") ?? 1;
  const months = await reportMonths(db, now(), (shown - 1) * pageSize, pageSize + 1);
  return page(c, "Points report", html`<div class="title"><h1>Points at checkout</h1>${months.length === 0 ? "" : downloadLink(area)}</div>
${areaViews("/report")}
${months.length === 0 ? empty("No points were used yet.") : table([monthHeading, ...sumHeadings], months.slice(0, pageSize).map((sum) =>
    [html`<a href="${area}/${sum.month}">${monthName(sum.month)}</a>`, ...sumTexts(sum)]))}
${pageLinks((number) => `${area}?page=${number}`, shown, months.length > pageSize)}`);
}

async function showMonth(c: Ctx) {
  const { db } = c.get("services");
  const month = monthIn(c);
  const shown = numberIn(c, "page") ?? 1;
  const [sum, vouchers] = await Promise.all([reportMonth(db, month), vouchersUsed(db, month, (shown - 1) * pageSize, pageSize + 1)]);
  const texts = sumTexts(sum);
  const bookingId = ({ checkoutId, componentId }: UsedVoucher) => (isAgent(c) ? html`<a href="/staff/bookings/${checkoutId}">${code(componentId)}</a>` : code(componentId));
  return page(c, `Points report, ${monthName(month)}`, html`<p><a href="${area}">Report</a></p>
<div class="title"><h1>${monthName(month)}</h1>${sum.bookings === 0 ? "" : downloadLink(`${area}/${month}`)}</div>
<section class="panel">${facts(sumHeadings.map((heading, index) => [heading, texts[index]!]))}</section>
${vouchers.length === 0 ? empty("No points were used in this month.") : table(voucherHeadings, vouchers.slice(0, pageSize).map((voucher) => [
    formatDate(voucher.date), bookingId(voucher), voucher.supplierReference === null ? none : code(voucher.supplierReference), code(voucher.voucherCode), pointsText(voucher.points), aud(voucher.amount), voucher.state,
  ]))}
${pageLinks((number) => `${area}/${month}?page=${number}`, shown, vouchers.length > pageSize)}`);
}

const download = (c: Ctx, name: string, text: string) => {
  console.info(JSON.stringify({ message: "staff member downloaded points report", subject: signedIn(c).subject, file: name }));
  return new Response(text, {
    headers: {
      "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}.csv"`,
      "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff", "cache-control": "private, no-store",
    },
  });
};

export const reportPages = new Hono<AppEnv>()
  .get("/", showMonths)
  .get("/download", async (c) => {
    const { db, now } = c.get("services");
    return download(c, "points-at-checkout", csv([monthHeading, ...sumHeadings], (await reportMonths(db, now())).map((sum) => [
      sum.month, sum.bookings, sum.points, formatMoney(sum.amount), sum.cancelled, formatMoney(sum.cancelledAmount), sum.esimPoints, formatMoney(sum.esimAmount), sum.esimReturned, formatMoney(sum.esimReturnedAmount)])));
  })
  .get("/:month", showMonth)
  .get("/:month/download", async (c) => {
    const month = monthIn(c);
    return download(c, `points-at-checkout-${month}`, csv(voucherHeadings, (await vouchersUsed(c.get("services").db, month)).map(({ date, componentId, supplierReference, voucherCode, points, amount, state }) =>
      [date, componentId, supplierReference ?? "", voucherCode, points, formatMoney(amount), state])));
  });
