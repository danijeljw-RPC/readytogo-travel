import type { Services } from "../lib/api.ts";
import { causeOf, type Db } from "../lib/db.ts";
import { type Fetcher } from "../suppliers/http.ts";

// What currencies are worth, for reports and warnings. Every rate is how much of a currency one euro is, and two of them make any pair.

export interface FxSettings { /** Null while the bank is not read. Staff can enter rates all the same. */ fetch: Fetcher | null }
type FxServices = Pick<Services, "db" | "now" | "fx">;
const address = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
/** A change this big in a day is more likely a mistake. Staff can still enter it. */
const mostChange = 1.3;

export interface BankRates { asOf: string; rates: { currency: string; perEur: string }[] }
/** Null when it is not what the bank has always sent. */
export function readBankRates(xml: string): BankRates | null {
  const days = [...xml.matchAll(/<Cube\s+time=(['"])(\d{4}-\d\d-\d\d)\1\s*>/g)];
  const rates = [...xml.matchAll(/<Cube\s+currency=(['"])([^'"]*)\1\s+rate=(['"])([^'"]*)\3\s*\/>/g)].map(([, , currency, , perEur]) => ({ currency: currency!, perEur: perEur! }));
  const isRight = days.length === 1 && !Number.isNaN(Date.parse(days[0]![2]!)) && new Set(rates.map(({ currency }) => currency)).size === rates.length
    && rates.every(({ currency, perEur }) => /^[A-Z]{3}$/.test(currency) && /^\d{1,9}(\.\d{1,9})?$/.test(perEur) && Number(perEur) > 0)
    // Without these two hardly anything could be worked out.
    && ["AUD", "USD"].every((needed) => rates.some(({ currency }) => currency === needed));
  return isRight ? { asOf: days[0]![2]!, rates } : null;
}

/** Saves the day once. Gives the currencies that moved too far to be believed. */
export async function saveBankRates(db: Db, { asOf, rates }: BankRates, at: Date): Promise<string[]> {
  if (Date.parse(asOf) > at.getTime()) return rates.map(({ currency }) => currency);
  const strange = await db.query<{ currency: string }>(
    `select n.currency from jsonb_to_recordset($1::jsonb) as n (currency text, "perEur" numeric) join fx.rates_at($2) l on l.currency = n.currency
      where greatest(n."perEur" / l.per_eur, l.per_eur / n."perEur") > $3`, [JSON.stringify(rates), at, mostChange]);
  const left = new Set(strange.map(({ currency }) => currency));
  await db.run(
    `insert into fx.rates (currency, per_eur, source, as_of, created_at) select n.currency, n."perEur", 'ECB', $2, $3
       from jsonb_to_recordset($1::jsonb) as n (currency text, "perEur" numeric) join fx.currencies c on c.code = n.currency
     on conflict (currency, as_of) where source = 'ECB' do nothing`, [JSON.stringify(rates.filter(({ currency }) => !left.has(currency))), asOf, at]);
  return [...left];
}

export async function readRates({ db, now, fx }: FxServices): Promise<"not_connected" | "bank_failed" | null> {
  if (!fx.fetch) return "not_connected";
  try {
    const response = await fx.fetch(address, { signal: AbortSignal.timeout(20_000) });
    const rates = response.ok ? readBankRates(await response.text()) : null;
    if (!rates) {
      console.warn(JSON.stringify({ message: "exchange rates could not be read", status: response.status }));
      return "bank_failed";
    }
    const strange = await saveBankRates(db, rates, now());
    if (strange.length > 0) console.warn(JSON.stringify({ message: "exchange rates moved too far and were left out", currencies: strange }));
    return null;
  } catch (error) {
    console.warn(JSON.stringify({ message: "exchange rates could not be read", ...causeOf(error) }));
    return "bank_failed";
  }
}

export interface EnteredRate { /** One of this is… */ base: string; /** …so much, as typed… */ rate: string; /** …of this. */ currency: string; reason: string }
export async function enterRate({ db, now }: FxServices, subject: string, { base, rate, currency, reason }: EnteredRate): Promise<string | null> {
  if (!/^\d{1,9}(\.\d{1,9})?$/.test(rate) || !(Number(rate) > 0)) return "rate_invalid";
  if (currency === "EUR" || base === currency) return "rate_currency_invalid";
  if (!reason.trim() || reason.length > 500) return "reason_invalid";
  const at = now();
  // What is worked out from an old rate is as old, whatever day it is entered on.
  if ((await db.one<{ isStale: boolean }>(`select fx.is_stale(as_of, $2) as "isStale" from fx.rates_at($2) where currency = $1`, [base, at]))?.isStale) return "rates_stale";
  const saved = await db.run(
    `insert into fx.rates (currency, per_eur, source, as_of, stated_base, stated_rate, reason, created_by, created_at)
     select c.code, round(b.per_eur * $3::numeric, 15), 'Staff', $4, b.currency, $3::numeric, $5, $6, $7 from fx.currencies c, fx.rates_at($7) b
      where c.code = $1 and b.currency = $2 and round(b.per_eur * $3::numeric, 15) > 0`, [currency, base, rate, at.toISOString().slice(0, 10), reason.trim(), subject, at]);
  return saved === 1 ? null : "rate_currency_invalid";
}

export interface Rate { currency: string; /** As text, with every decimal. */ perEur: string; asOf: string; source: "ECB" | "Staff"; isStale: boolean }
export const ratesAt = (db: Db, at: Date): Promise<Rate[]> => db.query(
  `select currency, trim_scale(per_eur)::text as "perEur", as_of as "asOf", source, fx.is_stale(as_of, $1) as "isStale" from fx.rates_at($1) where currency <> 'EUR' order by currency`, [at]);
/** How much of the second currency one of the first is. Undefined when that is not known. */
export const rateBetween = (db: Db, from: string, to: string, at: Date): Promise<{ rate: string; asOf: string; isStale: boolean } | undefined> => db.one(
  `select trim_scale(rate)::text as rate, as_of as "asOf", fx.is_stale(as_of, $3) as "isStale" from fx.rate($1, $2, $3)`, [from, to, at]);
