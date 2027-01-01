import type { Db } from "../lib/db.ts";
import { localTime } from "../lib/dates.ts";
import { sha256Hex } from "../lib/ids.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { Problem } from "../lib/problem.ts";
import { at, flag, items, type Json, number, text } from "../suppliers/json.ts";
import type { LiteApiClient } from "../suppliers/liteapi.ts";
import type { SearchContext } from "./flights.ts";
import { type AirportCache, getAirport } from "./places.ts";
import type { FlightSearch } from "./requests.ts";

// The lowest price for each day around the ones that somebody searched for. Only a hint: nothing here can be booked, and choosing a day searches again.

const flexDays = 3;
const lifeMs = 20 * 60_000;
const cabinCodes = { Economy: "ECONOMY", PremiumEconomy: "PREMIUM_ECONOMY", Business: "BUSINESS", First: "FIRST" };

/** Null where the supplier has no price for those days, or one in another currency. */
export interface DatePrice { departureDate: string; returnDate: string | null; total: number | null }

const shifted = (date: string, days: number): string => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const offsets = Array.from({ length: 2 * flexDays + 1 }, (_, index) => index - flexDays);

/** Every pair of days that can be flown. `today` is the day at the airport that the trip starts from. */
export function daysAround({ legs: [out, back] }: FlightSearch, today: string): Omit<DatePrice, "total">[] {
  const latest = new Date(`${today}T00:00:00Z`);
  latest.setUTCMonth(latest.getUTCMonth() + 11);
  const last = latest.toISOString().slice(0, 10);
  const around = (date: string) => offsets.map((days) => shifted(date, days)).filter((day) => day >= today && day <= last);
  return around(out!.departureDate).flatMap((departureDate) => {
    const returns: (string | null)[] = back ? around(back.departureDate).filter((day) => day >= departureDate) : [null];
    return returns.map((returnDate) => ({ departureDate, returnDate }));
  });
}

/** There and back, or only there. The supplier compares nothing else. */
export function checkDateSearch(search: FlightSearch): FlightSearch {
  const [out, back] = search.legs;
  if (search.legs.length > 2 || (back && (back.origin !== out!.destination || back.destination !== out!.origin || back.departureDate < out!.departureDate))) {
    throw new Problem(400, "invalid_flight_legs", "The search request is invalid.");
  }
  return search;
}

function pricesFrom(reply: Json, { requestedCurrency }: FlightSearch): Map<string, number> {
  const prices = new Map<string, number>();
  for (const cell of items(reply, "data").flatMap((grid) => items(grid, "cells"))) {
    const price = number(cell, "price");
    if (flag(cell, "success") === false || price === null || !(price > 0) || text(cell, "currency") !== requestedCurrency) continue;
    const key = `${text(cell, "outboundDate")} ${text(cell, "returnDate") ?? ""}`;
    prices.set(key, Math.min(prices.get(key) ?? Infinity, fromCents(toCents(price))));
  }
  return prices;
}

/** `ask` makes the supplier's search, which is as many searches as there are pairs of days. It is not called while an earlier answer is fresh. */
export async function findDatePrices(
  { db, client, airports }: { db: Db; client: LiteApiClient; airports: AirportCache }, search: FlightSearch, { environment, searchedAt, margins }: SearchContext,
  ask: (searches: number, work: () => Promise<Json>) => Promise<Json>,
): Promise<DatePrice[]> {
  const origin = await getAirport(client, airports, search.legs[0]!.origin);
  const today = (localTime(searchedAt, origin?.timeZoneId ?? null) ?? searchedAt.toISOString()).slice(0, 10);
  const days = daysAround(search, today);
  if (days.length === 0) return [];
  const isReturn = search.legs.length === 2;
  const body = {
    legs: search.legs.map((leg, index) => ({ origin: leg.origin, destination: leg.destination, date: leg.departureDate, direction: index === 1 ? "INBOUND" : "OUTBOUND" })),
    adults: search.adults, children: search.children, infants: search.infants, flexDays,
    filters: { cabinClass: cabinCodes[search.cabinClass], cabinClassMatch: "at_least" }, currency: search.requestedCurrency, country: search.pointOfSale,
    ...(margins?.Fares === undefined ? {} : { margin: { rateSearch: margins.Fares } }),
  };
  const key = sha256Hex(JSON.stringify([environment, body]));
  const kept = await db.one<{ prices: [string, number][] }>("select prices from booking.flight_date_prices where request_hash = $1 and expires_at > $2", [key, searchedAt]);
  const prices = kept ? new Map(kept.prices) : pricesFrom(await ask(days.length, () => client.postData("flights/rates/matrix", body, "flight date prices")), search);
  if (!kept) {
    await db.run(
      `insert into booking.flight_date_prices (request_hash, prices, expires_at) values ($1, $2, $3)
       on conflict (request_hash) do update set prices = excluded.prices, expires_at = excluded.expires_at`, [key, JSON.stringify([...prices]), new Date(searchedAt.getTime() + lifeMs)]);
  }
  return days.map((day) => ({ ...day, total: prices.get(`${day.departureDate} ${isReturn ? day.returnDate : ""}`) ?? null }));
}
