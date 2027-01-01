import { html } from "hono/html";
import type { Item } from "../esim/items.ts";
import { digitsOf } from "../lib/currencies.ts";
import { words } from "./layout.ts";
import { none } from "./rewards.ts";

/** A price that a customer pays, from the smallest unit of its currency. */
export const minor = (currency: string | null, amount: number | null) => (amount === null || currency === null ? none : html`<span class="nowrap">${currency} ${(amount / 10 ** digitsOf(currency)).toFixed(digitsOf(currency))}</span>`);
export const amounts = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
/** What the supplier asks, which can have more decimals. */
export const cost = (currency: string | null, amount: number | null) => (amount === null ? none : html`<span class="nowrap">${currency} ${amounts.format(amount)}</span>`);
export const percent = (value: number | null) => (value === null ? none : `${value.toFixed(2)}%`);

export const download = (name: string, text: string) => new Response(text, {
  headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}.csv"`, "cache-control": "no-store", "x-content-type-options": "nosniff" },
});

const yesNo = (value: boolean | null) => (value === null ? "Not known" : value ? "Yes" : "No");
const known = (value: string | number | null) => (value === null ? "Not known" : String(value));
const many = (values: string[] | null) => (values === null ? "Not known" : values.join(", ") || "None");
/** An item in words, one line for each thing that can differ. */
export const describeItem = (item: Item): [name: string, value: string][] => [
  ["Name", item.name], ["Description", known(item.description)], ["Groups", many(item.groups)], ["Family", known(item.family)], ["Tier", known(item.tier)], ["Profile", known(item.profile)], ["Days", known(item.validityDays)],
  ["Activation", item.activation ? words(item.activation) : "Not known"],
  ["Allowances", many(item.allowances.map(({ service, usedIn, amount, isUnlimited }) =>
    `${service}: ${isUnlimited ? "unlimited" : amount === null ? "not known" : `${amount}${service === "Data" ? " MB" : service === "Voice" ? " minutes" : ""}`}${usedIn ? ` (${usedIn.toLowerCase()})` : ""}`))],
  ["High speed", item.highSpeed ? `${item.highSpeed.megabytes} MB per ${item.highSpeed.per.toLowerCase()}` : "Not known"], ["Speed after that", item.throttleKbps === null ? "Not known" : `${item.throttleKbps} kbps`],
  ["Hotspot", yesNo(item.hotspot)], ["Technologies", many(item.technologies)],
  ["Countries", many(item.countries.filter(({ kind }) => kind === "Base").map(({ name, code: iso }) => `${name} (${iso})`))],
  ["Roaming", item.hasRoaming ? many(item.countries.filter(({ kind }) => kind === "Roaming").map(({ name, code: iso }) => `${name} (${iso})`)) : "Not known"],
  ["Networks", many(item.countries.flatMap(({ code: iso, networks }) => (networks ?? [{ name: "not known", tadig: null, mccMnc: [], technologies: null, certainty: "Confirmed" }]).map(({ name, tadig, mccMnc, technologies, certainty }) =>
    `${iso}: ${[name, tadig, ...mccMnc, ...technologies ?? []].filter(Boolean).join(" ")}${certainty === "Possible" ? " (possible)" : ""}`)))],
  ["Languages", many(item.translations.map(({ locale }) => locale))],
];
