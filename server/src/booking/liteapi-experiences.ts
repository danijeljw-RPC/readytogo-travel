import type { SupplierAmounts } from "../margin/amounts.ts";
import { readExperienceAmounts } from "../margin/amounts.ts";
import { verifyExperience } from "../search/experience-offers.ts";
import { languageOf } from "../search/experiences.ts";
import { paragraphs } from "../search/hotel-content.ts";
import type { IssuedOffer } from "../search/offers.ts";
import { SupplierError, type SupplierFailureKind } from "../suppliers/http.ts";
import { at, flag, instant, items, type Json, localTime, number, text } from "../suppliers/json.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import { customerPayment } from "../suppliers/payment-policy.ts";
import type { RetrievedStatus } from "./checkout.ts";
import type { Party } from "./party.ts";
import { type BookingRequest, type CancellationQuote, type CancelOutcome, type Execution, executionOf, type FinalRefund, type Hold, incomplete, logSupplierFailure, notBooked, notCancellable } from "./suppliers.ts";

// Tours and activities at Nuitée: held, booked, looked at and cancelled. From its documentation alone, as our account may not use them yet.

const need = <T>(value: T | null | undefined, operation: string): T => {
  if (value === null || value === undefined) throw incomplete(LITEAPI, operation);
  return value;
};
const as = (error: SupplierError, kind: SupplierFailureKind): SupplierError => new SupplierError(LITEAPI, error.operation, kind, error.status, error.supplierCode);

/** The price is another one by now, or the chosen time is gone. Nothing is held. */
const isGone = new Set(["72001", "2015", "72005"]);
/** Nuitée has certainly made no booking, or says itself that the provider refused it. Anything else may have been booked. */
const declined = new Set(["73001", "73002", "73004", "73005", "73006", "73007", "73010", "73011", "73013", "73014", "73015", "73016", "73017", "73018", "73019"]);
/** Nuitée has certainly not cancelled. After any other failure it may have. */
const notCancelled = new Set(["75101", "75103", "75104", "75105", "75108", "75109"]);
const alreadyCancelled = "75102";

/** What the traveller gets from the organiser. Whoever has its address or codes may be able to use the tickets, so none of it is ever kept or logged. */
export interface ExperienceVoucher {
  reference: string | null; ticketUrl: string | null; codes: { label: string | null; type: string | null; code: string }[];
  meetingPoint: string[]; instructions: string[]; itemsToBring: string[]; notAllowed: string[];
  phone: string | null; email: string | null;
}
const written = (value: Json, name: string): string[] => items(value, name).flatMap((line) => (typeof line === "string" ? paragraphs(line) : []));
function voucherIn(booking: Json): ExperienceVoucher | null {
  const [voucher, snapshot] = [at(booking, "voucher"), at(booking, "experienceSnapshot")];
  const address = text(voucher, "ticketUrl");
  const ticketUrl = address && /^https:\/\//i.test(address) ? address : null;
  const codes = items(voucher, "supplierBookingCodes").flatMap((one) => {
    const code = text(one, "code");
    return code ? [{ label: text(one, "label"), type: text(one, "type"), code }] : [];
  });
  const reference = text(voucher, "bookingReference");
  if (!reference && !ticketUrl && codes.length === 0) return null;
  const told = at(snapshot, "customerInstructions");
  return {
    reference, ticketUrl, codes, meetingPoint: paragraphs(text(snapshot, "fulfilment", "meetingPoint", "instructions")), instructions: written(told, "additionalInformation"),
    itemsToBring: written(told, "itemsToBring"), notAllowed: written(told, "notAllowed"),
    phone: text(voucher, "supplierEmergencyPhoneNumber") ?? text(snapshot, "supplierEmergencyContact", "phone"), email: text(voucher, "supplierEmergencyEmail") ?? text(snapshot, "supplierEmergencyContact", "email"),
  };
}

const statusOf = (value: string | null): RetrievedStatus | "charged" => {
  const status = value?.toUpperCase() ?? "";
  // It stands until it is cancelled.
  if (status === "CONFIRMED" || status === "CANCELLATION_REQUESTED") return "Confirmed";
  if (status === "FAILED") return "Failed";
  if (/^CANCELL?ED$/.test(status)) return "Cancelled";
  // An unfamiliar status must never read as confirmed, or as failed and refundable.
  return /^CANCELL?ED/.test(status) ? "charged" : "Pending";
};

function refundIn(booking: Json): FinalRefund | null {
  const refund = at(booking, "refund");
  const [refundAmount, cancellationFee, currency] = [number(refund, "refundAmount"), number(refund, "cancellationFee"), text(refund, "currency")];
  return refundAmount === null || refundAmount < 0 || currency === null ? null : { refundAmount, cancellationFee: Math.max(0, cancellationFee ?? 0), currency };
}

function executionIn(booking: Json, operation: string): Execution {
  const reference = need(text(booking, "bookingId"), operation);
  const status = statusOf(text(booking, "status"));
  const voucher = voucherIn(booking);
  const product = at(booking, "experienceSnapshot", "product");
  const amounts: SupplierAmounts | null = readExperienceAmounts(booking);
  const prebookId = text(booking, "prebookId");
  return {
    ...(prebookId ? { prebookId } : {}), cancelIntentAt: instant(booking, "cancellationRequestedAt") ?? null, ...(status === "Cancelled" ? { cancelled: refundIn(booking) } : {}), ...(amounts ? { amounts } : {}),
    ...executionOf(reference, status, {
      product: "Experience", status: status === "charged" ? "Cancelled" : status, customerConfirmation: voucher?.reference ?? text(booking, "providerBookingReference") ?? reference, hotel: null, flightSegments: [],
      experience: {
        title: text(product, "title"), option: text(product, "optionTitle"), said: localTime(booking, "dateTime"),
        meetingPoint: paragraphs(text(booking, "experienceSnapshot", "fulfilment", "meetingPoint", "instructions")).join(" ") || null, hasVoucher: voucher !== null,
      },
      total: number(booking, "price"), currency: text(booking, "currency"), supplierObservedAt: null,
    }),
  };
}

export function liteApiExperiences(client: LiteApiClient) {
  const read = async (reference: string, operation = "experience retrieval"): Promise<Json> =>
    need(at(await client.getData(`experiences/bookings/${encodeURIComponent(reference)}`, operation), "data"), operation);
  return {
    verify: (offer: IssuedOffer, now: Date) => verifyExperience(client, offer, now),

    async hold(offer: IssuedOffer, party: Party): Promise<Hold> {
      const operation = "experience prebook";
      const { facts } = offer;
      if (facts?.product !== "Experience" || !party.experience) throw new SupplierError(LITEAPI, operation, "Rejected", null, "experience_details_missing");
      const { people, answers } = party.experience;
      const given = (person: number | null) => answers.filter((answer) => answer.person === person).map(({ questionId, value }) => ({ fieldId: questionId, value }));
      const personal = people.flatMap((_, participantIndex) => (given(participantIndex).length > 0 ? [{ participantIndex, answers: given(participantIndex) }] : []));
      const { contact } = party;
      const reply = await client.postData(`experiences/tours/${encodeURIComponent(facts.experienceId)}/prebooks`, {
        selection: {
          optionId: Number(facts.optionId), dateTime: facts.startsAt, price: { amount: offer.total, currency: offer.currency },
          participants: facts.participants.map(({ category, count }) => ({ ticketCategory: category, numberOfParticipants: count })), questions: { answers: given(null), participantAnswers: personal },
        },
        language: languageOf(facts.locale), currency: offer.currency, usePaymentSdk: true, booker: { email: contact.email, firstName: contact.givenName, lastName: contact.familyName },
      }, operation).catch((error: unknown) => {
        // Nuitée may repeat what was answered, so only its code goes on.
        throw error instanceof SupplierError ? as(error, isGone.has(error.supplierCode ?? "") ? "Conflict" : error.kind) : error;
      });
      const data = need(at(reply, "data"), operation);
      const total = need(number(data, "price"), operation);
      return {
        prebookId: need(text(data, "prebookId"), operation), transactionId: need(text(data, "transactionId"), operation), paymentSecret: need(text(data, "secretKey"), operation),
        total, breakdown: null, charged: total, currency: text(data, "currency") ?? offer.currency,
        // The conditions are not repeated here. They were read just before.
        terms: offer.terms, expiresAt: need(instant(data, "reservationExpiresAt"), operation),
      };
    },

    async book({ prebook, party: { contact } }: BookingRequest): Promise<Execution> {
      const operation = "experience booking";
      const person = { firstName: contact.givenName, lastName: contact.familyName, email: contact.email, phoneNumber: `+${contact.phoneCountryCode}${contact.phoneNumber}` };
      try {
        const reply = await client.postData("experiences/bookings", { prebookId: prebook.supplierPrebookId, billing: person, traveler: person, payment: customerPayment(prebook.supplierTransactionId) }, operation);
        return executionIn(need(at(reply, "data"), operation), operation);
      } catch (error) {
        if (!(error instanceof SupplierError)) throw error;
        logSupplierFailure(as(error, error.kind));
        // An unpaid attempt has used up what was held too, so it is never sent again.
        return declined.has(error.supplierCode ?? "") || error.supplierCode === "payment_not_allowed" ? notBooked("Failed", "supplier_declined_booking") : notBooked("Unknown", "booking_outcome_unknown");
      }
    },

    retrieve: async (reference: string): Promise<Execution> => executionIn(await read(reference), "experience retrieval"),
    voucher: async (reference: string): Promise<ExperienceVoucher | null> => voucherIn(await read(reference, "experience voucher")),

    async quote(reference: string): Promise<CancellationQuote> {
      const operation = "experience cancellation quote";
      try {
        const data = need(at(await client.getData(`experiences/bookings/${encodeURIComponent(reference)}/cancel-preview`, operation), "data"), operation);
        if (flag(data, "cancellable") !== true) return notCancellable("booking_not_cancellable");
        const policy = at(data, "policy");
        // Nuitée calls each quote an estimate, however sure it is.
        return { canCancel: true, isEstimate: true, refundAmount: number(policy, "refundAmount"), cancellationFee: number(policy, "cancellationFee"), currency: text(policy, "currency"), reasonCode: null };
      } catch (error) {
        if (error instanceof SupplierError && (error.kind === "Conflict" || ["75002", "75003", "75004"].includes(error.supplierCode ?? ""))) return notCancellable("booking_not_cancellable");
        throw error;
      }
    },

    async cancel(reference: string): Promise<CancelOutcome> {
      const operation = "experience cancellation";
      try {
        const reply = await client.postData(`experiences/bookings/${encodeURIComponent(reference)}/cancel`, undefined, operation);
        return { isFinished: statusOf(text(need(at(reply, "data"), operation), "status")) === "Cancelled", destination: null };
      } catch (error) {
        if (!(error instanceof SupplierError)) throw error;
        // An earlier attempt whose answer never arrived.
        if (error.supplierCode === alreadyCancelled) return { isFinished: true, destination: null };
        throw notCancelled.has(error.supplierCode ?? "") ? as(error, "Rejected") : as(error, "Unavailable");
      }
    },
  };
}
