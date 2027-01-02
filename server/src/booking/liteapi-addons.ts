import { toCents } from "../lib/money.ts";
import type { HotelAddOn } from "../search/facts.ts";
import { at, items, type Json, number, text } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { ExtraStatus } from "./checkout.ts";
import type { BookedService } from "./extra-sales.ts";

// An eSIM of eSimply and a voucher for rides with Uber, which Nuitée sells with a stay. Both are priced in US dollars and neither is refundable.

/** What Nuitée calls each of them. */
const names = { esim: "esimply", ride: "uber" } as const;
export const rideValues: readonly number[] = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

export interface EsimPackage { id: number; name: string; dataMb: number | null; validityDays: number | null; price: number }
/** The packages for one country. One that is not priced in US dollars cannot be bought. */
export const readPackages = (reply: Json): EsimPackage[] => items(reply, "data").flatMap((each) => {
  const [id, name, price] = [number(each, "package_id"), text(each, "name"), number(each, "calculated_price")];
  if (id === null || !Number.isInteger(id) || !name || price === null || price <= 0 || text(each, "currency") !== "USD") return [];
  const positive = (key: string) => { const value = number(each, key); return value !== null && value > 0 ? value : null; };
  return [{ id, name: name.slice(0, 100), dataMb: positive("data_size_mb"), validityDays: positive("validity_days"), price }];
});

/** As the final price check takes them. */
export const toRequest = (addOns: readonly HotelAddOn[]) => addOns.map(({ kind, value, currency, esim }) => ({
  addon: names[kind], value, currency,
  ...(esim ? { addonDetails: { package_id: esim.packageId, destination_code: esim.country, start_date: esim.startsOn, end_date: esim.endsOn } } : {}),
}));

const differs = (reason: string) => new SupplierError(LITEAPI, "hotel prebook", "Unavailable", 200, reason);

/**
 * What the final price check put into the price, which has to be exactly what was asked for. Nuitée states one sum in the currency of the booking, so it is
 * shared out by what each costs in US dollars.
 */
export function pricedAddOns(data: Json, asked: readonly HotelAddOn[]): HotelAddOn[] {
  const total = number(data, "addonsTotalAmount") ?? 0;
  const listed = items(data, "addonsRequest");
  if (listed.length !== asked.length || (asked.length === 0 ? total !== 0 : total <= 0)) throw differs("addons_not_as_asked");
  const found = asked.map((addOn) => {
    const one = listed.find((each) => text(each, "addon") === names[addOn.kind]);
    const value = number(one, "value");
    const details = at(one, "addonDetails");
    const isSameEsim = !addOn.esim || (number(details, "package_id") === addOn.esim.packageId && text(details, "destination_code") === addOn.esim.country
      && text(details, "start_date") === addOn.esim.startsOn && text(details, "end_date") === addOn.esim.endsOn);
    // An eSIM may cost something else by now. A voucher is worth what it is worth.
    if (value === null || value <= 0 || text(one, "currency") !== addOn.currency || !isSameEsim || (addOn.kind === "ride" && value !== addOn.value)) throw differs("addons_not_as_asked");
    return { ...addOn, value };
  });
  const values = found.reduce((sum, { value }) => sum + toCents(value), 0);
  let left = toCents(total);
  return found.map((addOn, index) => {
    const share = index === found.length - 1 ? left : Math.round((toCents(total) * toCents(addOn.value)) / values);
    left -= share;
    return { ...addOn, amount: share / 100 };
  });
}

/** Nuitée would not add them, and holds nothing. */
export const isAddOnRefusal = ({ status, supplierDescription }: SupplierError): boolean => status === 400 && /addon/i.test(supplierDescription ?? "");

export type AddOnKind = HotelAddOn["kind"];
/** What makes one of them usable. Never logged, emailed or shown to staff. */
export type AddOnCode = { kind: "esim"; iccid: string | null; smdpAddress: string; matchingId: string } | { kind: "ride"; url: string };
export interface BookedAddOn { service: BookedService; code: AddOnCode | null; expiresOn: string | null }

/** An address at Uber and nowhere else, because customers open it. */
const rideUrl = (value: string | null): string | null => {
  if (value === null || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && /^([a-z0-9-]+\.)*uber\.com$/.test(url.hostname) && !url.username && !url.password && !url.port ? url.href : null;
};
function codeOf(kind: AddOnKind, booked: Json): AddOnCode | null {
  const given = text(booked, "addonVoucherCode");
  if (kind === "ride") {
    const url = rideUrl(given);
    return url === null ? null : { kind, url };
  }
  const [purchase] = items(booked, "addonDetails", "esimply", "purchases");
  for (const written of [given, text(purchase, "qrCode")]) {
    const [, smdpAddress, matchingId] = /^LPA:1\$([a-z0-9-]+(?:\.[a-z0-9-]+)+)\$([a-z0-9-]+)$/i.exec(written ?? "") ?? [];
    const iccid = /^\d{18,22}$/.exec(text(purchase, "iccid") ?? "")?.[0] ?? null;
    if (smdpAddress && matchingId) return { kind, iccid, smdpAddress, matchingId };
  }
  return null;
}

/** What a booked stay says of each. Null when it says nothing at all. Nuitée's documentation has both names for the list. */
export function bookedAddOns(booking: Json): BookedAddOn[] | null {
  const list = ["addons", "addon"].map((name) => at(booking, name)).find(Array.isArray) as Json[] | undefined;
  return list?.flatMap((each) => {
    const kind = (Object.keys(names) as AddOnKind[]).find((name) => names[name] === text(each, "addon")?.toLowerCase());
    if (!kind) return [];
    const stated = text(each, "status") ?? "";
    const code = codeOf(kind, each);
    // One without anything to use it with was not delivered yet, whatever it is called.
    const status: ExtraStatus = /^success/i.test(stated) && code ? "Confirmed" : /fail|error|reject|cancel/i.test(stated) ? "Failed" : "Waiting";
    return [{
      service: { extraIds: [], passengerIndex: 0, category: kind, name: "", seat: null, origin: null, destination: null, quantity: 1, status, supplierStatus: stated.slice(0, 50) },
      code: status === "Confirmed" ? code : null, expiresOn: /^\d{4}-\d\d-\d\d/.exec(text(each, "expiryDate") ?? "")?.[0] ?? null,
    }];
  }) ?? null;
}
