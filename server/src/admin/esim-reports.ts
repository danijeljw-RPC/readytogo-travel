import { Hono } from "hono";
import { html } from "hono/html";
import { type Figure, figureNames, figures, reportEntries, reportMonth, type ReportMonth, reportMonths } from "../esim/report.ts";
import { type AppEnv, type Ctx, signedIn } from "../lib/api.ts";
import { csv } from "../lib/csv.ts";
import { formatDate } from "../lib/dates.ts";
import { requestFailed } from "../lib/problem.ts";
import { cost, download } from "./esim-layout.ts";
import { empty, facts, notice, page, table } from "./layout.ts";
import { aud, none, numberIn, pageLinks, pageSize, pointsText } from "./rewards.ts";

// What eSIMs brought in and cost each month, for the accounts. It names no customer.

const area = "/staff/esims/reports";
const names: Record<Figure, string> = {
  Sale: "Paid with money", Refund: "Refunds", Dispute: "Lost disputes", StripeFee: "Stripe fees", SupplierCost: "eSIM Go cost", SupplierCredit: "eSIM Go credit", Exchange: "Exchange difference",
  PointsUsed: "Points used", PointsReturned: "Points returned", PointsEarned: "Points earned", PointsTakenBack: "Earned points taken back",
};
const monthNames = new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", month: "long", year: "numeric" });
const monthName = (month: string): string => monthNames.format(new Date(`${month}-01`));
const monthIn = (c: Ctx): string => {
  const month = c.req.param("month") ?? "";
  if (!/^2\d{3}-(0[1-9]|1[0-2])$/.test(month)) throw requestFailed(404);
  return month;
};
/** Without a choice, those of the account that is connected. */
const isTest = (c: Ctx): boolean => {
  const asked = c.req.query("orders");
  return asked === "test" || (asked !== "live" && c.get("services").esims.account.environment === "Test");
};
const kindOf = (c: Ctx) => `orders=${isTest(c) ? "test" : "live"}`;
const views = (c: Ctx, path: string) => html`<nav class="views" aria-label="Orders">${([["live", "Orders"], ["test", "Test orders"]] as const).map(([value, name]) =>
  html`<a href="${area}${path}?orders=${value}"${(value === "test") === isTest(c) ? html` aria-current="page"` : ""}>${name}</a>`)}</nav>`;
const save = (c: Ctx, name: string, text: string) => {
  console.info(JSON.stringify({ message: "staff member downloaded eSIM report", subject: signedIn(c).subject, file: name }));
  return download(isTest(c) ? `${name}-test` : name, text);
};
const fixed = (amount: number | null): string => (amount === null ? "" : amount.toFixed(2));
const money = figureNames.filter((kind) => figures[kind] !== 0);
/** As it changes the margin. */
const signed = ({ amounts }: ReportMonth, kind: Figure): number | null => (amounts[kind] === null ? null : amounts[kind]! * (figures[kind] || 1) || 0);

async function showMonths(c: Ctx) {
  const shown = numberIn(c, "page") ?? 1;
  const months = await reportMonths(c.get("services").db, isTest(c), (shown - 1) * pageSize, pageSize + 1);
  return page(c, "eSIM reports", html`<p><a href="/staff/esims">eSIM imports</a></p>
<div class="title"><h1>eSIM reports</h1>${months.length === 0 ? "" : html`<a class="button" href="${area}/download?${kindOf(c)}">Download CSV</a>`}</div>
${views(c, "")}
${months.length === 0 ? empty("No eSIMs sold.") : table(["Month (Sydney)", "Orders", "eSIMs", ...money.map((kind) => names[kind]), "Margin", "Points used"], months.slice(0, pageSize).map((one) => [
    html`<a href="${area}/${one.month}?${kindOf(c)}">${monthName(one.month)}</a>`, String(one.orders), String(one.esims), ...money.map((kind) => aud(signed(one, kind))), aud(one.margin), aud(one.amounts.PointsUsed)]))}
${pageLinks((number) => `${area}?${kindOf(c)}&page=${number}`, shown, months.length > pageSize)}`);
}

async function showMonth(c: Ctx) {
  const { db } = c.get("services");
  const month = monthIn(c);
  const shown = numberIn(c, "page") ?? 1;
  const [{ sum, lines, unknownOrders, withoutCost }, entries] = await Promise.all([reportMonth(db, month, isTest(c)), reportEntries(db, month, isTest(c), (shown - 1) * pageSize, pageSize + 1)]);
  const isPoints = (kind: Figure) => figures[kind] === 0;
  return page(c, `eSIM report, ${monthName(month)}`, html`<p><a href="${area}?${kindOf(c)}">eSIM reports</a></p>
<div class="title"><h1>${monthName(month)}</h1>${entries.length === 0 ? "" : html`<a class="button" href="${area}/${month}/download?${kindOf(c)}">Download CSV</a>`}</div>
${views(c, `/${month}`)}
${withoutCost > 0 ? notice([`eSIM Go did not tell what ${withoutCost} of the eSIMs cost. The margin is too high by that.`, true]) : ""}
<section class="panel">${facts([["Orders", String(sum.orders)], ["eSIMs", String(sum.esims)], ["Margin", aud(sum.margin)]])}</section>
${lines.length === 0 ? empty("Nothing in this month.") : html`<h2>Money</h2>
${table(["", "Currency", "Amount", "AUD"], lines.filter(({ kind }) => !isPoints(kind)).map(({ kind, currency, amount, aud: value }) => [names[kind], currency, cost(currency, amount), aud(value)]))}
${lines.some(({ kind }) => isPoints(kind)) ? html`<h2>Points</h2>${table(["", "Points", "AUD"], lines.filter(({ kind }) => isPoints(kind)).map(({ kind, points, aud: value }) => [names[kind], pointsText(points!), aud(value)]))}` : ""}`}
${unknownOrders.length === 0 ? "" : html`<h2>eSIM Go orders without an order of ours</h2>${table(["Orders", "Cost"], unknownOrders.map(({ count, currency, amount }) => [html`<a href="/staff/esims/attention">${count}</a>`, cost(currency, amount)]))}`}
${entries.length === 0 ? "" : html`<h2>Entries</h2>${table(["Date (Sydney)", "Order", "eSIM", "SKU", "", "Amount", "Points", "AUD"], entries.slice(0, pageSize).map((one) => [
    formatDate(one.date), html`<a href="/staff/esims/orders?order=${one.reference}">${one.reference}</a>`, one.number === null ? none : String(one.number), one.sku ? html`<code>${one.sku}</code>` : none, names[one.kind],
    isPoints(one.kind) ? none : cost(one.currency, one.amount), one.points === null ? none : pointsText(one.points), aud(one.aud)]))}`}
${pageLinks((number) => `${area}/${month}?${kindOf(c)}&page=${number}`, shown, entries.length > pageSize)}`);
}

export const esimReportPages = new Hono<AppEnv>()
  .get("/", showMonths)
  .get("/download", async (c) => save(c, "esims", csv(["Month (Sydney)", "Orders", "eSIMs", ...money.map((kind) => `${names[kind]} (AUD)`), "Margin (AUD)", ...figureNames.filter((kind) => figures[kind] === 0).map((kind) => `${names[kind]} (AUD)`)],
    (await reportMonths(c.get("services").db, isTest(c))).map((one) => [one.month, one.orders, one.esims, ...money.map((kind) => fixed(signed(one, kind))), fixed(one.margin),
      ...figureNames.filter((kind) => figures[kind] === 0).map((kind) => fixed(one.amounts[kind]))]))))
  .get("/:month", showMonth)
  .get("/:month/download", async (c) => {
    const month = monthIn(c);
    return save(c, `esims-${month}`, csv(["Date (Sydney)", "Order", "eSIM", "SKU", "Entry", "Currency", "Amount", "Points", "AUD"],
      (await reportEntries(c.get("services").db, month, isTest(c))).map((one) => [one.date, one.reference, one.number ?? "", one.sku ?? "", names[one.kind], one.currency, String(one.amount), one.points ?? "", fixed(one.aud)])));
  });
