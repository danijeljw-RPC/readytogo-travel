import type { Words } from "../lib/words.ts";
import { fetchHotel, type HotelContent, hotelContent } from "../search/hotel-content.ts";
import { parseBinding } from "../search/offers.ts";
import { SupplierError } from "../suppliers/http.ts";
import type { Suppliers } from "../suppliers/index.ts";
import { at, items, type Json, text } from "../suppliers/json.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";
import type { Component, Product } from "./checkout.ts";
import { logSupplierFailure } from "./suppliers.ts";

/** Which booking to ask about, and who holds it. */
export interface BookedStay { product: Product; supplier: string; reference: string | null }
export const stayOf = ({ product, providerBinding, providerBookingReference }: Component): BookedStay =>
  ({ product, supplier: parseBinding(providerBinding)?.provider ?? "", reference: providerBookingReference });

/** The two letters of the country that a booked hotel is in. Null when nobody says. */
export async function bookedCountry({ liteApi }: Suppliers, { product, supplier, reference }: BookedStay): Promise<string | null> {
  if (!liteApi || !reference || product !== "Hotel" || supplier !== LITEAPI) return null;
  const booking = at(await liteApi.getBooking(`bookings/${encodeURIComponent(reference)}`, "hotel retrieval", 10_000), "data");
  const hotelId = text(booking, "hotel", "hotelId") ?? text(booking, "hotelId");
  return text(booking, "hotel", "country") ?? (hotelId ? text(await fetchHotel(liteApi, hotelId, "en"), "country") : null);
}

/** The supplier's name for the hotel that is booked now. Null when it does not say. */
export async function bookedHotelId({ liteApi }: Suppliers, { product, supplier, reference }: BookedStay): Promise<string | null> {
  if (!liteApi || !reference || product !== "Hotel" || supplier !== LITEAPI) return null;
  const booking = at(await liteApi.getBooking(`bookings/${encodeURIComponent(reference)}`, "hotel retrieval", 10_000), "data");
  return text(booking, "hotel", "hotelId") ?? text(booking, "hotelId");
}

/** What a guest needs to know about the hotel they booked. Null when there is no such booking. */
export async function bookedHotel({ liteApi }: Suppliers, { product, supplier, reference }: BookedStay, words: Words): Promise<HotelContent | null> {
  if (!liteApi || !reference || product !== "Hotel" || supplier !== LITEAPI) return null;
  const booking = at(await liteApi.getBooking(`bookings/${encodeURIComponent(reference)}`, "hotel retrieval", 10_000), "data");
  const hotelId = text(booking, "hotel", "hotelId") ?? text(booking, "hotelId");
  let hotel: Json;
  try {
    hotel = hotelId ? await fetchHotel(liteApi, hotelId, words.locale) : undefined;
  } catch (error) {
    // The booking alone already says where the hotel is and how to reach it.
    if (!(error instanceof SupplierError)) throw error;
    logSupplierFailure(error);
  }
  return hotelContent(words, [hotel, at(booking, "hotel")], [
    ...["hotelRemarks", "mandatoryFees", "optionalFees", "knowBeforeYouGo", "specialRemarks", "remarks"].map((name) => text(booking, name)),
    ...items(booking, "cancellationPolicies", "hotelRemarks").map((remark) => (typeof remark === "string" ? remark : null)),
  ]);
}
