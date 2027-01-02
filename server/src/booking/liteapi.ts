import { hasSuggestedPrice, hasUsualPrice, isPrivatePrice, savingOf, suggestedPrice } from "../search/distribution.ts";
import { flightCharges, liteApiSegment, timeZones, verifyLiteApiFlight } from "../search/liteapi-flights.ts";
import { readRates } from "../search/liteapi-hotels.ts";
import { bookedPerks, perksOf } from "../search/perks.ts";
import type { AirportCache } from "../search/places.ts";
import { breakdownOf } from "../search/price.ts";
import { readFlightAmounts, readHotelAmounts } from "../margin/amounts.ts";
import type { HotelAddOn } from "../search/facts.ts";
import type { IssuedOffer } from "../search/offers.ts";
import { hotelTerms } from "../search/terms.ts";
import { fromCents, toCents } from "../lib/money.ts";
import { SupplierError } from "../suppliers/http.ts";
import { at, firstItem, instant, items, type Json, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import { customerPayment } from "../suppliers/payment-policy.ts";
import type { RetrievedStatus } from "./checkout.ts";
import { readHotelEvents } from "./hotel-events.ts";
import { liteApiAttached, liteApiBooked, liteApiLater, liteApiOffered, liteApiSale } from "./liteapi-extras.ts";
import { liteApiExperiences } from "./liteapi-experiences.ts";
import { bookedAddOns, isAddOnRefusal, pricedAddOns, readPackages, toRequest } from "./liteapi-addons.ts";
import { airlineReferencesOf } from "./tickets.ts";
import { leadsOf, passengerTypeOn } from "./party.ts";
import type { PersonName } from "./names.ts";
import {
  type BookingRequest, type CancellationQuote, flightPrebook, type Execution, type FinalRefund, executionOf, type HeldPrice, type HeldService, type Hold, type LaterSelection, foundNow, incomplete, logSupplierFailure, notBooked,
  notCancellable, type SupplierCheckout, toBookingSegment, type StayNames } from "./suppliers.ts";

const paymentNotCompleted = "payment not completed";
/** Refusals that Nuitée may give after it has booked. Only the words here, if any, mean that it has made nothing. */
const unclearRefusals: Record<string, string | null> = {
  "2013": "booking not confirmed", "2014": paymentNotCompleted, "4005": null, "5000": null,
};
/** Whether Nuitée has certainly made no booking. */
const isDeclined = ({ kind, supplierCode, supplierDescription }: SupplierError): boolean => {
  const words = unclearRefusals[supplierCode ?? ""];
  return (kind === "Rejected" || kind === "NotFound") && (words === undefined || (words !== null && words === supplierDescription));
};
/** The voucher was off or used up. Nuitée has then cancelled the card payment, which was only authorised. */
const cancelsPayment = new Set(["40033", "40036"]);
const refusedOffer = "4002";
/** Nuitée would not take the voucher. The same code also covers other refusals, so its words decide. */
const isVoucherRefusal = ({ status, supplierCode, supplierDescription }: SupplierError): boolean =>
  status === 400 && supplierCode === refusedOffer && /voucher/i.test(supplierDescription ?? "");
const need = <T>(value: T | null | undefined, operation: string): T => {
  if (value === null || value === undefined) throw incomplete(LITEAPI, operation);
  return value;
};

export function liteApiCheckout(client: LiteApiClient, airports: AirportCache): SupplierCheckout {
  const experiences = liteApiExperiences(client);
  const getHotel = async (reference: string) =>
    need(at(await client.getBooking(`bookings/${encodeURIComponent(reference)}`, "hotel retrieval"), "data"), "hotel retrieval");
  const getFlight = async (reference: string) =>
    flightBooking(await client.getData(`flights/bookings/${encodeURIComponent(reference)}`, "flight retrieval"), "flight retrieval");

  const mapFlight = async (booking: Json): Promise<Execution> => {
    const reference = need(text(booking, "bookingId"), "flight booking");
    const status = statusOf(text(booking, "status"));
    const found = items(booking, "journey", "segments");
    const zones = await timeZones(client, airports, found);
    const segments = found.flatMap((segment) => {
      const read = liteApiSegment(segment, zones);
      return read ? [toBookingSegment(read, text(segment, "carrier", "operatingCode"))] : [];
    });
    const travellers = items(booking, "passengers").map((passenger) => ({
      givenName: [text(passenger, "firstName"), text(passenger, "middleName")].filter(Boolean).join(" "), familyName: text(passenger, "lastName") ?? "",
    }));
    const amounts = readFlightAmounts(booking);
    const services = liteApiBooked(booking);
    const wasCancelled = text(booking, "status")?.startsWith("CANCELLED") === true;
    return { travellers, cancelIntentAt: instant(booking, "cancelIntentAt") ?? null, ...(wasCancelled ? { cancelled: finalRefundOf(at(booking, "cancellation")) } : {}), ...(amounts ? { amounts } : {}), ...(services ? { services } : {}), ...executionOf(reference, isCharged(text(booking, "status")) ? "charged" : status, segments.length === 0 || segments.length !== found.length ? null : {
      product: "Flight", status, customerConfirmation: text(booking, "pnr") ?? text(booking, "bookingRef") ?? reference,
      hotel: null, flightSegments: segments, total: number(booking, "pricing", "totalAmount"),
      currency: text(booking, "pricing", "currency"), supplierObservedAt: null,
      airlineReferences: airlineReferencesOf(booking), ticketedAt: instant(booking, "ticketData", "ticketedAt")?.toISOString() ?? null,
    }) };
  };

  const bookHotel = async ({ prebook, offer, party, reference, remarks }: BookingRequest): Promise<Execution> => {
    const { contact } = party;
    const reply = await client.postBooking("rates/book", {
      prebookId: prebook.supplierPrebookId,
      clientReference: reference,
      holder: {
        firstName: contact.givenName, lastName: contact.familyName, email: contact.email,
        phone: `+${contact.phoneCountryCode}${contact.phoneNumber}`,
      },
      guests: leadsOf(party, offer.party).map(({ givenName, familyName }, room) => ({ occupancyNumber: room + 1, firstName: givenName, lastName: familyName, email: contact.email, ...(remarks?.has(room + 1) ? { remarks: remarks.get(room + 1)! } : {}) })),
      payment: customerPayment(prebook.supplierTransactionId),
    }, "hotel booking");
    return mapHotel(need(at(reply, "data"), "hotel booking"));
  };

  const stayRemarks = async (reference: string) => {
    const booking = await getHotel(reference);
    const nameOf = (person: Json) => [text(person, "firstName"), text(person, "lastName")].join(" ");
    const rooms = items(booking, "bookedRooms").map((room, index) => {
      const [guest] = items(room, "guests");
      return { number: number(room, "occupancy_number") ?? number(guest, "occupancyNumber") ?? index + 1, remarks: text(guest, "remarks") ?? text(room, "remarks"), name: nameOf(guest ?? room) };
    });
    return { rooms: new Map(rooms.map((room) => [room.number, room.remarks])), names: JSON.stringify([nameOf(at(booking, "holder")), ...rooms.map(({ name }) => name)]) };
  };

  const stayNames = async (reference: string): Promise<StayNames> => {
    const booking = await getHotel(reference);
    const personIn = (person: Json): PersonName | null => {
      const [givenName, familyName] = [text(person, "firstName")?.trim(), text(person, "lastName")?.trim()];
      return givenName && familyName ? { givenName, familyName } : null;
    };
    return { holder: personIn(at(booking, "holder")), rooms: new Map(items(booking, "bookedRooms").flatMap((room, index) => {
      const [guest] = items(room, "guests");
      const person = personIn(guest) ?? personIn(room);
      return person ? [[number(room, "occupancy_number") ?? number(guest, "occupancyNumber") ?? index + 1, person] as const] : [];
    })) };
  };

  const findHotel = async (clientReference: string): Promise<Execution | null> => {
    const reply = await client.getBooking(`bookings?clientReference=${encodeURIComponent(clientReference)}`, "hotel lookup");
    const listed = items(reply, "data").map((item) => ({ reference: text(item, "bookingId"), ours: text(item, "clientReference") }));
    const { reference } = listed.find(({ ours }) => ours === clientReference) ?? listed.find(({ ours }) => ours === null) ?? { reference: null };
    const found = reference === null ? null : mapHotel(await getHotel(reference));
    // The booking itself always shows our reference.
    return found?.clientReference === clientReference ? found : null;
  };

  const bookFlight = async ({ prebook }: BookingRequest): Promise<Execution> => {
    const send = () => client.postData("flights/bookings/", {
      prebookId: prebook.supplierPrebookId,
      payment: customerPayment(prebook.supplierTransactionId),
    }, "flight booking");
    // Documented as idempotent per prebook: a repeat returns the existing booking.
    const reply = await send().catch((unanswered: unknown) => {
      if (!(unanswered instanceof SupplierError) || unanswered.kind !== "Unavailable") throw unanswered;
      return send().catch((error: unknown) => {
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(error);
        // The first request may have booked it, so refusing its repeat proves nothing.
        throw unanswered;
      });
    });
    return mapFlight(flightBooking(reply, "flight booking"));
  };

  const holdHotel = async (offer: IssuedOffer, voucherCode: string | null, now: Date, addOns: readonly HotelAddOn[]): Promise<Hold | "voucher_refused" | "add_ons_refused"> => {
    const operation = "hotel prebook";
    const reply = await client.postBooking("rates/prebook",
      { offerId: offer.supplierOfferId, usePaymentSdk: true, ...(voucherCode === null ? {} : { voucherCode }), ...(addOns.length === 0 ? {} : { addons: toRequest(addOns) }) }, operation,
    ).catch((error: unknown) => {
      if (!(error instanceof SupplierError)) throw error;
      const refused = voucherCode !== null && isVoucherRefusal(error) ? "voucher_refused" as const : addOns.length > 0 && isAddOnRefusal(error) ? "add_ons_refused" as const : null;
      if (!refused) throw error;
      logSupplierFailure(error);
      return refused;
    });
    if (reply === "voucher_refused" || reply === "add_ons_refused") return reply;
    const data = need(at(reply, "data"), operation);
    const rates = items(data, "roomTypes").flatMap((room) => items(room, "rates"));
    const currency = text(data, "currency") ?? offer.currency;
    const price = need(number(data, "price"), operation);
    const priced = pricedAddOns(data, addOns);
    const total = priced.reduce((cents, { amount }) => cents - toCents(amount), toCents(price)) / 100;
    const read = readRates(rates, currency, total, now);
    const searched = offer.facts?.product === "Hotel" ? offer.facts.stay : undefined;
    const before = searched?.saving ?? null;
    // Only when the customer was shown perks. One that is not confirmed here is lost.
    const perks = searched?.perks && perksOf(rates);
    // The final price check often says nothing about the usual price. For the same price, the saving is then the same.
    const isSamePrice = toCents(total) === toCents(offer.total) && currency === offer.currency;
    const saving = !before ? null : hasUsualPrice(rates) ? savingOf(undefined, rates, total, currency, now) : isSamePrice ? before : null;
    const suggested = number(data, "suggestedSellingPrice") ?? suggestedPrice(at(data, "suggestedSellingPrice"), rates, currency);
    const isPackage = at(data, "isPackageRate");
    // Until it says that this is no package, a private price stays private. Nobody can tell whether it was private for that reason.
    const isPrivate = isPrivatePrice(total, suggested, isPackage === true) || (isPackage !== false && offer.isPrivate === true);
    return {
      prebookId: need(text(data, "prebookId"), operation), transactionId: need(text(data, "transactionId"), operation),
      paymentSecret: need(text(data, "secretKey"), operation), total, breakdown: breakdownOf(total, read.stated),
      charged: voucherCode === null ? price : need(number(data, "sellingPriceToUser"), operation), currency,
      terms: hotelTerms({ ...read, perks, saved: saving ? fromCents(toCents(saving.usual) - toCents(total)) : 0 }, offer.timeZone ?? null, currency), stay: { ...read.stay, saving, ...(perks ? { perks } : {}) }, ...(addOns.length > 0 ? { addOns: priced } : {}),
      // When it says nothing about the same price, what the search said still holds.
      ...(!hasSuggestedPrice(data, rates) && isPackage !== true && isSamePrice ? {} : { isPrivate }),
    };
  };

  return {
    addOns: {
      packages: async (country) => readPackages(await client.getData(`addons/esimply/packages/${encodeURIComponent(country)}`, "eSIM packages", 8_000)),
      // Nobody is asked to pay for this one. The one that opens payment is made again.
      price: async (offer, addOns, now) => {
        const hold = await holdHotel(offer, null, now, addOns);
        if (hold === "voucher_refused") throw incomplete(LITEAPI, "hotel prebook");
        return hold;
      },
    },
    later: {
      async catalogue(reference, isFresh) {
        const booking = await getFlight(reference);
        // Asking an airline takes long, so only one that sells something is asked.
        if (at(booking, "canAddServicesAfterTicketing") !== true) return null;
        return liteApiLater(booking, need(firstItem(await client.getData(`flights/bookings/${encodeURIComponent(reference)}/services${isFresh ? "?forceRefresh=true" : ""}`, "later services"), "data"), "later services"));
      },
      async select(reference: string, services: HeldService[] | null): Promise<any> {
        const operation = "later services selection";
        const reply = await client.postData(`flights/bookings/${encodeURIComponent(reference)}/services`, { selectedServices: services ?? [] }, operation);
        if (services === null) return null;
        const data = firstItem(reply, "data") ?? at(reply, "data");
        const ways = at(data, "paymentTypes");
        // Any other way would be paid for by us.
        if (!Array.isArray(ways) || ways.join() !== "TRANSACTION_ID") throw new SupplierError(LITEAPI, operation, "Conflict", null, "unsupported_payment_form");
        need(text(data, "transactionId"), operation);
        return {
          batchId: need(text(data, "batchId"), operation), paymentSecret: need(text(data, "secretKey"), operation), total: need(number(data, "pendingTotal"), operation),
          fee: number(data, "platformFee") ?? 0, currency: need(text(data, "currency"), operation),
        } satisfies LaterSelection;
      },
      async confirm(reference, batchId) {
        const reply = await client.postData(`flights/bookings/${encodeURIComponent(reference)}/services/confirm`, { batchId }, "later services sale");
        const data = firstItem(reply, "data") ?? at(reply, "data");
        return need(liteApiSale(at(data, "sale")), "later services sale");
      },
      look: async (reference, batchId) => {
        const sale = items(await getFlight(reference), "ticketedServices").find((each) => text(each, "batchId") === batchId);
        return sale ? liteApiSale(sale) : null;
      },
    },
    changeServices: async (prebookId, services) => heldPrice(
      await client.postData(`flights/prebooks/${encodeURIComponent(prebookId)}/services`, { selectedServices: services }, flightServices).catch((error: unknown) => {
        // A seat that is gone, and an airline that sells none of this. Nuitée answers both like a fault of its own, but has changed nothing.
        if (error instanceof SupplierError && ["54003", "54016"].includes(error.supplierCode ?? "")) throw new SupplierError(LITEAPI, flightServices, "Rejected", error.status, error.supplierCode);
        throw error;
      }), flightServices),
    heldPrice: async (prebookId) => heldPrice(await client.getData(`flights/prebooks/${encodeURIComponent(prebookId)}`, "flight prebook lookup"), "flight prebook lookup"),

    verifyExperience: experiences.verify,
    voucher: experiences.voucher,
    verify: (offer) => verifyLiteApiFlight(client, airports, offer),

    async hold(offer, party, voucherCode, now, addOns) {
      if (offer.product === "Hotel") return holdHotel(offer, voucherCode, now, addOns);
      if (offer.product === "Experience") return voucherCode === null ? experiences.hold(offer, party) : "voucher_refused";
      const operation = flightPrebook;
      const { contact } = party;
      const data = need(firstItem(await client.postData("flights/prebooks", {
        offerId: offer.supplierOfferId,
        usePaymentSdk: true,
        contact: {
          firstName: contact.givenName, lastName: contact.familyName, email: contact.email,
          phoneCountryCode: contact.phoneCountryCode, phoneNumber: contact.phoneNumber,
        },
        passengers: party.passengers.map((passenger) => ({
          passengerType: { adult: 0, child: 1, infant: 2 }[passengerTypeOn(passenger.dateOfBirth, offer.travelDate)],
          firstName: passenger.givenName, lastName: passenger.familyName, birthday: passenger.dateOfBirth,
          gender: passenger.gender, nationality: passenger.nationality,
          ...(passenger.document ? {
            documentType: passenger.document.type, documentNumber: passenger.document.number,
            documentIssueCountry: passenger.document.issuingCountry, documentExpiry: passenger.document.expiresOn,
          } : {}),
          ...(passenger.membership ? { loyaltyPrograms: [{ airlineCode: passenger.membership.code, programNumber: passenger.membership.number }] } : {}),
        })),
      }, operation), "data"), operation);
      const total = need(number(data, "price"), operation);
      const currency = text(data, "currency") ?? offer.currency;
      return {
        prebookId: need(text(data, "prebookId"), operation), transactionId: need(text(data, "transactionId"), operation),
        paymentSecret: need(text(data, "secretKey"), operation), total, breakdown: breakdownOf(total, flightCharges(at(data, "booking", "journey"), currency)), charged: total,
        // The fare's wording is not repeated here. It was checked just before.
        currency, terms: offer.terms,
      };
    },

    async book(request) {
      if (request.offer.product === "Experience") return experiences.book(request);
      const hotel = request.offer.product === "Hotel";
      try {
        return await (hotel ? bookHotel(request) : bookFlight(request));
      } catch (error) {
        if (!(error instanceof SupplierError)) throw error;
        if (isDeclined(error) && error.supplierCode === "2014") return notBooked("Failed", "payment_not_completed");
        logSupplierFailure(error);
        if (isDeclined(error)) return { ...notBooked("Failed", "supplier_declined_booking"), ...(hotel && cancelsPayment.has(error.supplierCode ?? "") ? { isPaymentCancelled: true } : {}) };
        // Ask whether our reference was booked instead of booking again.
        return (hotel ? await foundNow(findHotel(request.reference)) : null) ?? notBooked("Unknown", "booking_outcome_unknown");
      }
    },

    // Flights and experiences are booked without our reference, so they cannot be found by it.
    findOrder: async ({ product, reference }) => (product === "Hotel" ? findHotel(reference) : null),

    stayRemarks,
    changeRemarks: async (reference, remarks) => {
      await client.putBooking(`bookings/${encodeURIComponent(reference)}/amend`, "stay requests", { guests: [...remarks].map(([occupancyNumber, text]) => ({ occupancyNumber, remarks: text })) });
    },

    stayNames,
    changeNames: async (reference, { holder, rooms }) => {
      const written = ({ givenName, familyName }: PersonName) => ({ firstName: givenName, lastName: familyName });
      await client.putBooking(`bookings/${encodeURIComponent(reference)}/amend`, "guest names", {
        ...(holder ? { holder: written(holder) } : {}), ...(rooms.size > 0 ? { guests: [...rooms].map(([occupancyNumber, person]) => ({ occupancyNumber, ...written(person) })) } : {}),
      });
    },

    retrieve: async (product, reference) => product === "Hotel" ? mapHotel(await getHotel(reference)) : product === "Experience" ? experiences.retrieve(reference) : mapFlight(await getFlight(reference)),

    async quote(product, reference, now) {
      if (product === "Hotel") return quoteHotel(await getHotel(reference), now);
      if (product === "Experience") return experiences.quote(reference);
      const operation = "flight cancellation quote";
      try {
        const quote = need(firstItem(await client.getData(
          `flights/bookings/${encodeURIComponent(reference)}/cancellations`, operation), "data"), operation);
        // A voucher of the airline's holds money that we could neither show nor follow, so people handle that.
        if (text(quote, "destination") === "voucher") return notCancellable("refund_as_voucher");
        return {
          // Nuitée calls every quote the most that may come back, and never a promise.
          canCancel: true, isEstimate: true,
          refundAmount: number(quote, "refund", "display", "amount"), cancellationFee: number(quote, "penalty", "display", "amount"),
          currency: text(quote, "refund", "display", "currency") ?? text(quote, "penalty", "display", "currency"), reasonCode: null,
        };
      } catch (error) {
        if (error instanceof SupplierError && error.kind === "Conflict") return notCancellable("booking_not_cancellable_yet");
        throw error;
      }
    },

    async cancel(product, reference) {
      if (product === "Hotel") {
        const reply = await client.putBooking(`bookings/${encodeURIComponent(reference)}`, "hotel cancellation");
        return { isFinished: isCancelled(text(need(at(reply, "data"), "hotel cancellation"), "status")), destination: null };
      }
      if (product === "Experience") return experiences.cancel(reference);
      const reply = await client.postData(`flights/bookings/${encodeURIComponent(reference)}/cancellations`, {}, "flight cancellation");
      // Nuitée has taken it by now, so a read that fails says nothing against it.
      const booking = await getFlight(reference).catch((error: unknown) => {
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(error);
        return undefined;
      });
      return { isFinished: isCancelled(text(booking, "status")), destination: text(firstItem(reply, "data") ?? at(reply, "data"), "destination") };
    },
  };
}

/** While the airline still decides, Nuitée says 0 for both. */
function finalRefundOf(cancellation: Json | undefined): FinalRefund | null {
  const [refundAmount, cancellationFee, currency] = [number(cancellation, "refund_amount"), number(cancellation, "cancellation_fee"), text(cancellation, "currency")];
  if (refundAmount === null || cancellationFee === null || currency === null || refundAmount < 0 || cancellationFee < 0) return null;
  return refundAmount === 0 && cancellationFee === 0 ? null : { refundAmount, cancellationFee, currency };
}

const flightServices = "flight services";
const heldPrice = (reply: Json, operation: string): HeldPrice => {
  const data = need(firstItem(reply, "data"), operation);
  const currency = need(text(data, "currency"), operation);
  const total = need(number(data, "price"), operation);
  const services = liteApiAttached(data, currency);
  return {
    transactionId: need(text(data, "transactionId"), operation), paymentSecret: need(text(data, "secretKey"), operation), total, currency,
    // Nuitée's taxes and fees are those of the flights alone.
    breakdown: services?.length === 0 ? breakdownOf(total, flightCharges(at(data, "booking", "journey"), currency)) : null,
    services, offered: liteApiOffered(data, currency),
  };
};

const flightBooking = (reply: Json, operation: string): Json => {
  const data = need(firstItem(reply, "data"), operation);
  return at(data, "booking") ?? data;
};

/** The refund the hotel's policy gives at this moment. */
export function quoteHotel(data: Json, now: Date): CancellationQuote {
  const price = number(data, "price");
  if (!text(data, "status")?.toUpperCase().startsWith("CONFIRMED") || price === null) return notCancellable("booking_not_cancellable");
  const policies = at(data, "cancellationPolicies");
  const passed = items(policies, "cancelPolicyInfos")
    .flatMap((policy) => {
      const from = instant(policy, "cancelTime");
      return from && from <= now ? [{ from, amount: number(policy, "amount") ?? price }] : [];
    })
    .sort((a, b) => Number(a.from) - Number(b.from));
  const fee = text(policies, "refundableTag") === "RFN" ? passed.at(-1)?.amount ?? 0 : price;
  const charged = Math.min(Math.max(toCents(fee), 0), toCents(price));
  return {
    canCancel: true, isEstimate: false, refundAmount: fromCents(toCents(price) - charged), cancellationFee: fromCents(charged),
    currency: text(data, "currency"), reasonCode: null,
  };
}

function mapHotel(data: Json): Execution {
  const reference = need(text(data, "bookingId"), "hotel booking");
  const status = statusOf(text(data, "status"));
  const rooms = items(data, "bookedRooms");
  const names = (...path: string[]) => [...new Set(rooms.flatMap((room) => text(room, ...path) ?? []))];
  const day = (name: string) => /^\d{4}-\d\d-\d\d/.exec(text(data, name) ?? "")?.[0];
  const [checkIn, checkOut] = [day("checkin"), day("checkout")];
  const clientReference = text(data, "clientReference");
  const confirmation = text(data, "hotelConfirmationCode");
  const amounts = readHotelAmounts(data);
  const addOns = bookedAddOns(data);
  return { ...(addOns ? { addOns, services: addOns.map(({ service }) => service) } : {}), ...(clientReference === null ? {} : { clientReference }), hotel: readHotelEvents(data), ...(amounts ? { amounts } : {}), ...executionOf(reference, isCharged(text(data, "status")) ? "charged" : status, !checkIn || !checkOut ? null : {
    product: "Hotel", status, customerConfirmation: confirmation ?? reference,
    // Nuitée asks the hotel for its number later, and may repeat its own until then.
    hotelConfirmation: confirmation === reference ? null : confirmation,
    hotel: {
      propertyName: text(data, "hotel", "name") ?? text(data, "hotelName") ?? "Accommodation", checkIn, checkOut,
      room: names("roomType", "name").join(" + ") || "Room", inclusions: names("boardName"),
      cancellationPolicy: text(data, "cancellationPolicies", "refundableTag") === "RFN" ? "Refundable under policy" : "Non-refundable", perks: bookedPerks(rooms),
    },
    flightSegments: [], total: number(data, "price") ?? number(data, "sellingPrice"), currency: text(data, "currency"), supplierObservedAt: null,
  }) };
}

/** Nuitée's documentation has both spellings. */
const isCancelled = (status: string | null): boolean => /^CANCELL?ED/i.test(status ?? "");
/** Any cancellation that is not a plain one. The booking was made before, and not all of its price comes back. */
const isCharged = (status: string | null): boolean => isCancelled(status) && !/^CANCELL?ED$/i.test(status!);
const statusOf = (value: string | null): RetrievedStatus => {
  const status = value?.toUpperCase() ?? "";
  if (status === "CONFIRMED") return "Confirmed";
  if (isCancelled(status)) return "Cancelled";
  if (status === "FAILED" || status === "REJECTED") return "Failed";
  // An unfamiliar status must never read as confirmed, or as failed and refundable.
  return "Pending";
};
