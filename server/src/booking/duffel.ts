import { formatMoney, toCents } from "../lib/money.ts";
import { duffelCharges, duffelSegment } from "../search/duffel-flights.ts";
import { breakdownOf } from "../search/price.ts";
import { DUFFEL, type DuffelClient } from "../suppliers/duffel.ts";
import { SupplierError } from "../suppliers/http.ts";
import { flag, instant, items, type Json, number, text } from "../suppliers/json.ts";
import { type PassengerType, passengerTypeOn } from "./party.ts";
import {
  type BookingRequest, type Execution, executionOf, foundNow, incomplete, logSupplierFailure, type LostOrder, notBooked, notCancellable,
  type SupplierCheckout, toBookingSegment,
} from "./suppliers.ts";

const creditRefunds = new Set(["airline_credits", "voucher"]);

/** Duffel orders are paid from our Duffel balance, so there is no supplier payment form to show. */
export function duffelCheckout(client: DuffelClient): SupplierCheckout {
  const getOffer = (id: string) => client.get(`air/offers/${id}`, "offer check");
  const createCancellation = (reference: string) => client.post("air/order_cancellations", { order_id: reference }, "order cancellation quote");
  /** Finds the order we made for this booking. Another booking's order for the same offer is not ours. */
  const findOrder = async ({ offer, reference }: Pick<LostOrder, "offer" | "reference">): Promise<Execution | null> => {
    if (!offer) return null;
    const orders = await client.get(`air/orders?offer_id=${encodeURIComponent(offer.supplierOfferId)}`, "order lookup");
    const order = (Array.isArray(orders) ? orders : []).find((item: Json) => text(item, "metadata", "reference") === reference);
    return order ? mapOrder(order) : null;
  };
  return {
    async hold(offer) {
      // Duffel has no prebook. Reading the offer again is its documented final price check.
      const current = await getOffer(offer.supplierOfferId);
      const total = number(current, "total_amount");
      if (total === null) throw incomplete(DUFFEL, "offer check");
      return {
        prebookId: null, transactionId: null, paymentSecret: null, total, breakdown: breakdownOf(total, duffelCharges(current)), charged: total,
        currency: text(current, "total_currency") ?? offer.currency, terms: offer.terms,
      };
    },

    async book(request) {
      const isUnknown = notBooked("Unknown", "booking_outcome_unknown");
      let offer: Json;
      try {
        offer = await getOffer(request.offer.supplierOfferId);
      } catch (error) {
        // Nothing has been ordered yet.
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(error);
        return notBooked("Failed", error.kind === "Rejected" || error.kind === "NotFound" ? "supplier_declined_booking" : "supplier_busy");
      }
      if (toCents(number(offer, "total_amount") ?? 0) !== toCents(request.prebook.amount)) return notBooked("Failed", "supplier_price_changed");
      const passengers = assignPassengers(offer, request);
      if (!passengers) return notBooked("Failed", "passenger_mismatch");
      try {
        return mapOrder(await client.post("air/orders", {
          type: "instant",
          selected_offers: [request.offer.supplierOfferId],
          payments: [{ type: "balance", currency: request.prebook.currency, amount: formatMoney(request.prebook.amount) }],
          passengers,
          metadata: { reference: request.reference },
        }, "order creation"));
      } catch (error) {
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(error);
        const found = await foundNow(findOrder(request));
        if (found) return found;
        // Duffel turned these away before asking the airline.
        if (error.status === 429 || error.status === 503) return notBooked("Failed", "supplier_busy");
        // Duffel says not to retry after a 500, 502 or timeout: the airline may have booked it.
        return error.kind === "Rejected" || error.kind === "NotFound" ? notBooked("Failed", "supplier_declined_booking") : isUnknown;
      }
    },

    findOrder,

    retrieve: async (_, reference) => mapOrder(await client.get(`air/orders/${encodeURIComponent(reference)}`, "order retrieval")),

    async quote(_, reference) {
      try {
        const cancellation = await createCancellation(reference);
        // Flight credit is not the customer's money back, so staff arrange those cancellations.
        if (creditRefunds.has(text(cancellation, "refund_to") ?? "")) return notCancellable("refund_is_flight_credit");
        const refundAmount = number(cancellation, "refund_amount");
        return {
          canCancel: true, isEstimate: refundAmount === null, refundAmount, cancellationFee: null,
          currency: text(cancellation, "refund_currency"), reasonCode: null,
        };
      } catch (error) {
        if (error instanceof SupplierError && error.kind === "Rejected") return notCancellable("booking_not_cancellable");
        throw error;
      }
    },

    async cancel(_, reference) {
      const id = text(await createCancellation(reference), "id");
      if (!id) throw incomplete(DUFFEL, "order cancellation");
      const confirmed = await client.post(`air/order_cancellations/${encodeURIComponent(id)}/actions/confirm`, undefined, "order cancellation");
      return { isFinished: text(confirmed, "confirmed_at") !== null, destination: null };
    },
  };
}

const typeCodes: Record<PassengerType, string> = { adult: "adult", child: "child", infant: "infant_without_seat" };

/** Matches our passengers to the offer's own passenger slots, or returns null when they do not fit. */
function assignPassengers(offer: Json, { party, offer: { travelDate } }: BookingRequest): object[] | null {
  const slots = items(offer, "passengers").map((passenger) => ({ id: text(passenger, "id"), type: text(passenger, "type") }));
  const assigned = [];
  for (const passenger of party.passengers) {
    const type = passengerTypeOn(passenger.dateOfBirth, travelDate);
    const index = slots.findIndex((slot) => slot.id && slot.type === typeCodes[type]);
    if (index < 0) return null;
    assigned.push({ id: slots.splice(index, 1)[0]!.id!, passenger, type });
  }
  if (slots.length > 0) return null;
  const infants = assigned.filter((item) => item.type === "infant").map((item) => item.id);
  const { contact } = party;
  return assigned.map(({ id, passenger, type }) => {
    const infant = type === "adult" ? infants.shift() : undefined;
    return {
      id, given_name: passenger.givenName, family_name: passenger.familyName, born_on: passenger.dateOfBirth,
      gender: passenger.gender.toLowerCase(), title: passenger.title ?? (passenger.gender === "F" ? "ms" : "mr"),
      email: contact.email, phone_number: `+${contact.phoneCountryCode}${contact.phoneNumber}`,
      ...(infant ? { infant_passenger_id: infant } : {}),
    };
  });
}

function mapOrder(order: Json): Execution {
  const reference = text(order, "id");
  if (!reference) throw incomplete(DUFFEL, "order");
  const status = text(order, "cancelled_at") ? "Cancelled" : flag(order, "payment_status", "awaiting_payment") ? "Pending" : "Confirmed";
  const found = items(order, "slices").flatMap((slice) => items(slice, "segments"));
  const segments = found.flatMap((segment) => {
    const read = duffelSegment(segment);
    return read ? [toBookingSegment(read, text(segment, "operating_carrier", "iata_code"))] : [];
  });
  const clientReference = text(order, "metadata", "reference");
  return { ...(clientReference === null ? {} : { clientReference }), ...executionOf(reference, status, segments.length === 0 || segments.length !== found.length ? null : {
    product: "Flight", status, customerConfirmation: text(order, "booking_reference"), hotel: null,
    flightSegments: segments, total: number(order, "total_amount"), currency: text(order, "total_currency"),
    supplierObservedAt: instant(order, "synced_at"),
  }) };
}
