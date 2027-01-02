import { locales } from "../consumer/rules.ts";
import { formatDate, formatDateTime } from "./dates.ts";
import { displayMoney } from "./money.ts";
import { languages, translations } from "./translations.ts";

/** How to write to one customer: sentences, dates and amounts in their language. */
export interface Words {
  locale: string;
  direction: "ltr" | "rtl";
  /** A template tag. The English sentence is the key, with {0}, {1} and so on for its values. */
  t: (parts: TemplateStringsArray, ...values: (string | number)[]) => string;
  date: (isoDate: string) => string;
  dateTime: (iso: string) => string;
  money: (currency: string, amount: number) => string;
  /** A whole number. */
  number: (value: number) => string;
}

export const keyOf = (parts: readonly string[]): string => parts.reduce((key, part, index) => `${key}{${index - 1}}${part}`);
const fill = (text: string, values: readonly (string | number)[]) => text.replace(/\{(\d)\}/g, (_, index: string) => String(values[Number(index)]));

export function wordsIn(locale: string): Words {
  const column = languages.indexOf(locale);
  if (column < 0) {
    return { locale: "en-AU", direction: "ltr", t: (parts, ...values) => fill(keyOf(parts), values), date: formatDate, dateTime: formatDateTime, money: displayMoney, number: (value) => value.toLocaleString("en-AU") };
  }
  const days = new Intl.DateTimeFormat(`${locale}-u-nu-latn`, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const amounts = new Intl.NumberFormat(`${locale}-u-nu-latn`, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const isRtl = locale === "ar";
  // Marks that keep a day next to its month when Latin letters come before it.
  const apart = (text: string) => (isRtl ? `\u2068${text}\u2069` : text);
  const plainDate = (isoDate: string) => days.format(new Date(`${isoDate.slice(0, 10)}T00:00:00Z`));
  return {
    locale, direction: isRtl ? "rtl" : "ltr", date: (isoDate) => apart(plainDate(isoDate)),
    t: (parts, ...values) => fill(translations[keyOf(parts)]?.[column] ?? keyOf(parts), values),
    dateTime: (iso) => apart(`${plainDate(iso)} ${iso.slice(11, 16)}`),
    money: (currency, amount) => `${currency} ${amounts.format(amount)}`, number: (value) => value.toLocaleString(`${locale}-u-nu-latn`),
  };
}
export const english = wordsIn("en-AU");

/** The first language a request asks for that we write in, or the other one. */
export function wordsFor(headers: Headers | null | undefined, otherwise = english.locale): Words {
  for (const wanted of (headers?.get("accept-language") ?? "").split(",").map((part) => part.split(";")[0]!.trim().toLowerCase())) {
    // Our Chinese is Simplified, so readers of Traditional get their next choice.
    if (/^zh-(hant|tw|hk|mo)/.test(wanted)) continue;
    const found = locales.find(({ code }) => code.toLowerCase().split("-")[0] === wanted.split("-")[0]);
    if (found) return wordsIn(found.code);
  }
  return wordsIn(otherwise);
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const day = String.raw`\d{1,2} (?:${months.join("|")}) \d{4}`;
export const isoOf = (text: string) => {
  const [number, month, year] = text.split(" ");
  return `${year}-${String(months.indexOf(month!) + 1).padStart(2, "0")}-${number!.padStart(2, "0")}`;
};

/**
 * What was chosen and its conditions, for reading. They are stored in English, because customers accept them by their hash.
 * Names given by hotels and airlines stay as they are.
 */
export function localDetail({ t, locale, date, money }: Words, detail: string): string {
  if (locale === english.locale) return detail;
  const rules: [RegExp, (...found: string[]) => string][] = [
    [/Free cancellation until (.+? \d\d:\d\d) local time at the hotel\./, (until) => t`Free cancellation until ${until!} local time at the hotel.`],
    [/Free cancellation until (.+? \d\d:\d\d) UTC\./, (until) => t`Free cancellation until ${until!} UTC.`],
    [/Cancelling after (.+? \d\d:\d\d) local time at the hotel costs up to ([A-Z]{3}) ([\d.]+)(?=\.)\./g, (from, currency, amount) => t`Cancelling after ${from!} local time at the hotel costs up to ${money(currency!, Number(amount))}.`],
    [/Cancelling after (.+? \d\d:\d\d) UTC costs up to ([A-Z]{3}) ([\d.]+)(?=\.)\./g, (from, currency, amount) => t`Cancelling after ${from!} UTC costs up to ${money(currency!, Number(amount))}.`],
    [/([A-Z]{3}) ([\d.]+) less than the hotel's usual price\./, (currency, amount) => t`${money(currency!, Number(amount))} less than the hotel's usual price.`],
    [/Hotel perks: (.+)\.$/, (perks) => t`Hotel perks: ${perks!}.`],
    [/A deposit of ([A-Z]{3}) ([\d.]+) is payable at the property\./, (currency, amount) => t`A deposit of ${money(currency!, Number(amount))} is payable at the property.`],
    [/Refundable under the property's cancellation policy\./, () => t`Refundable under the property's cancellation policy.`],
    [/([A-Z]{3}) ([\d.]+) is payable at the property\./, (currency, amount) => t`${money(currency!, Number(amount))} is payable at the property.`],
    [/Refund rules set by the airline\./, () => t`Refund rules set by the airline.`],
    [/Refundable, the airline sets any fee\./, () => t`Refundable, the airline sets any fee.`],
    [/Refundable with no fee\./, () => t`Refundable with no fee.`],
    [/Refundable, fee up to ([A-Z]{3}) ([\d.]+)(?=\.)\./, (currency, amount) => t`Refundable, fee up to ${money(currency!, Number(amount))}.`],
    [/Changes allowed, the airline sets any fee\./, () => t`Changes allowed, the airline sets any fee.`],
    [/Changes allowed with no fee\./, () => t`Changes allowed with no fee.`],
    [/Changes allowed, fee up to ([A-Z]{3}) ([\d.]+)(?=\.)\./, (currency, amount) => t`Changes allowed, fee up to ${money(currency!, Number(amount))}.`],
    [/Refundable, fees may apply\./, () => t`Refundable, fees may apply.`],
    [/Non-refundable\./, () => t`Non-refundable.`],
    [/Change rules set by the airline\./, () => t`Change rules set by the airline.`],
    [/Changes allowed, fees may apply\./, () => t`Changes allowed, fees may apply.`],
    [/No changes\./, () => t`No changes.`],
    [/No baggage included\./, () => t`No baggage included.`],
    [/Includes (\d+ x [^.]+(?:\.\d+ kg\)[^.]*)*)\./, (bags) => t`Includes ${bags!}.`],
    [/(\d+) x checked bag/g, (count) => t`${count!} x checked bag`],
    [/(\d+) x (?:cabin|carry[- ]on) bag/g, (count) => t`${count!} x cabin bag`],
    [/(\d+) x personal item/g, (count) => t`${count!} x personal item`],
    [/(\d+) x bag/g, (count) => t`${count!} x bag`],
    [/(?<=^|\. )Room only\./i, () => t`Room only.`],
    [/(?<=^|\. )Breakfast included\./i, () => t`Breakfast included.`],
    [/(?<=^|\d\d:\d\d\. )([^.]+) fare\./, (name) => t`${name!} fare.`],
    [/\b([A-Z]{3}) to ([A-Z]{3})\b/g, (from, to) => t`${from!} to ${to!}`],
    [new RegExp(`(${day}) to (${day})`, "g"), (from, to) => t`${from!} to ${to!}`],
    [new RegExp(`(${day})`, "g"), (found) => date(isoOf(found!))],
  ];
  return rules.reduce((text, [pattern, say]) => text.replace(pattern, (_, ...found: string[]) => say(...found)), detail);
}
