import type { CancellationRequest } from "../booking/cancellations.ts";
import type { Product } from "../booking/checkout.ts";
import type { SendCustomerMessage, Template } from "../booking/customer-messages.ts";
import type { BookingSegment } from "../booking/suppliers.ts";
import type { Difference, Trip } from "../booking/versions.ts";
import { formatDate, formatDateTime } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";
import { displayMoney } from "../lib/money.ts";
import type { Email, Fact } from "./layout.ts";
import type { SendAnEmail } from "./send.ts";

/** A booking as its emails describe it. */
export interface Booked {
  product: Product;
  /** What the customer chose at checkout, ending with its conditions. */
  detail: string;
  amount: number;
  currency: string;
  paymentStatus: string;
  travellers: string[];
  /** As the supplier last described it. */
  trip: Trip | null;
}
export interface SupplierChange { flags: string[]; diff: Difference[]; before?: Trip | null; after?: Trip | null }

const supplierOf = (product: Product) => (product === "Hotel" ? "hotel" : "airline");
const help = "Reply to this email if you need help.";
const localTimes = "Flight times are local to each airport.";
const seeBooking = "Sign in to Ready To Go Travel to see your booking, or reply to this email if you need help.";

const flightLine = ({ marketingCarrier, flightNumber, origin, destination, scheduledDeparture, scheduledArrival }: BookingSegment): string => {
  const isSameDay = scheduledDeparture.slice(0, 10) === scheduledArrival.slice(0, 10);
  return `${marketingCarrier}${flightNumber}, ${origin} to ${destination}, ${formatDateTime(scheduledDeparture)} to `
    + (isSameDay ? scheduledArrival.slice(11, 16) : formatDateTime(scheduledArrival));
};
const hotelFacts = ({ propertyName, checkIn, checkOut, room, inclusions }: NonNullable<Trip["hotel"]>): Fact[] => [
  { label: "Hotel", value: propertyName }, { label: "Check-in", value: formatDate(checkIn) }, { label: "Check-out", value: formatDate(checkOut) },
  { label: "Room", value: room }, ...(inclusions.length > 0 ? [{ label: "Included", value: inclusions.join(", ") }] : []),
];
const tripFacts = ({ confirmation, hotel, flights }: Trip): Fact[] => [
  ...(confirmation ? [{ label: "Booking reference", value: confirmation }] : []),
  ...(hotel ? hotelFacts(hotel) : []),
  ...(flights.length > 0 ? [{ label: flights.length > 1 ? "Flights" : "Flight", value: flights.map(flightLine) }] : []),
];
const money = ({ currency, amount }: Booked) => displayMoney(currency, amount);
const referenceOf = ({ trip }: Booked): Fact[] => (trip?.confirmation ? [{ label: "Booking reference", value: trip.confirmation }] : []);
/** The conditions follow the date, or the date and time, in what the customer chose. */
const splitDetail = (detail: string): { trip: string; conditions: string | null } => {
  const [, trip, conditions] = /^(.*? \d{4}(?: \d\d:\d\d)?)\. (.+)$/s.exec(detail) ?? [];
  return { trip: trip ?? detail, conditions: conditions ?? null };
};
/** Without what the hotel's own list already says is included. */
const conditionsOf = ({ detail, trip }: Booked): string | null => {
  const { conditions } = splitDetail(detail);
  const repeated = trip?.hotel?.inclusions.find((item) => conditions?.toLowerCase().startsWith(`${item.toLowerCase()}. `));
  return conditions && repeated ? conditions.slice(repeated.length + 2) : conditions;
};
/** The trip in a line or two, as it stands now. */
const chosen = ({ trip, detail }: Booked, label = "You booked"): Fact => {
  if (trip?.hotel) return { label, value: [trip.hotel.propertyName, trip.hotel.room, `${formatDate(trip.hotel.checkIn)} to ${formatDate(trip.hotel.checkOut)}`] };
  return { label, value: trip && trip.flights.length > 0 ? trip.flights.map(flightLine) : [splitDetail(detail).trip] };
};

export function bookingConfirmedEmail(to: string, booked: Booked): Email {
  const { product, trip, travellers } = booked;
  const conditions = trip && conditionsOf(booked);
  return {
    to, subject: "Your booking is confirmed",
    paragraphs: [`The ${supplierOf(product)} has confirmed your booking.`],
    facts: [
      ...(trip ? tripFacts(trip) : [chosen(booked)]),
      { label: product === "Hotel" ? "Guests" : "Travellers", value: travellers },
      { label: "Total paid", value: money(booked) },
      ...(conditions ? [{ label: "Conditions", value: conditions }] : []),
    ],
    closing: ["Check that these details are right.", ...(product === "Flight" ? [localTimes] : []), seeBooking],
  };
}

export function bookingPendingEmail(to: string, booked: Booked): Email {
  const isUnknown = booked.paymentStatus === "OutcomeUnknown";
  return {
    to, subject: "We are still confirming your booking",
    paragraphs: [
      isUnknown ? "We are still checking your payment, so your booking is not confirmed yet."
        : `We have your payment, but the ${supplierOf(booked.product)} has not confirmed your booking yet.`,
      "Please do not pay or book again. We will email you when we have an answer.",
    ],
    facts: [chosen(booked), { label: isUnknown ? "Total" : "Total paid", value: money(booked) }],
    closing: [help],
  };
}

export const bookingFailedEmail = (to: string, booked: Booked): Email => ({
  to, subject: "Your booking was not made",
  paragraphs: [`We could not complete your booking with the ${supplierOf(booked.product)}. You do not have a booking for this trip.`,
    "You are owed a refund of the full amount."],
  facts: [chosen(booked), { label: "Refund owed", value: money(booked) }],
  closing: [help],
});

const refundOf = ({ refundAmount, cancellationFee, currency, isEstimate }: CancellationRequest, booked: Booked) => {
  const show = (amount: number) => displayMoney(currency ?? booked.currency, amount);
  const fee: Fact[] = cancellationFee ? [{ label: isEstimate ? "Estimated cancellation fee" : "Cancellation fee", value: show(cancellationFee) }] : [];
  if (refundAmount === null) return { facts: fee, text: `The ${supplierOf(booked.product)} has not told us the refund amount yet.` };
  if (refundAmount === 0) return { facts: fee, text: "You agreed to cancel without a refund." };
  return {
    facts: [{ label: isEstimate ? "Estimated refund requested" : "Refund requested", value: show(refundAmount) }, ...fee],
    text: "Your refund has been requested. It has not been paid yet.",
  };
};

export function bookingCancelledEmail(to: string, booked: Booked, request: CancellationRequest): Email {
  const { facts, text } = refundOf(request, booked);
  return {
    to, subject: "Your booking is cancelled",
    paragraphs: ["We have cancelled this booking, as you asked.", text],
    facts: [...referenceOf(booked), chosen(booked, "Cancelled"), { label: "Total paid", value: money(booked) }, ...facts], closing: [help],
  };
}

export function cancellationRequestedEmail(to: string, booked: Booked, request: CancellationRequest): Email {
  const supplier = supplierOf(booked.product);
  const { facts } = refundOf(request, booked);
  return {
    to, subject: "We are cancelling your booking",
    paragraphs: [`We have asked the ${supplier} to cancel this booking. It is not cancelled yet.`, `We will email you when the ${supplier} confirms it.`],
    facts: [...referenceOf(booked), chosen(booked), ...facts], closing: [help],
  };
}

const supplierCancelledEmail = (to: string, booked: Booked): Email => ({
  to, subject: `The ${supplierOf(booked.product)} has cancelled your booking`,
  paragraphs: ["You did not ask for this, and you do not need to cancel anything yourself.", "We are checking what you are owed."],
  facts: [...referenceOf(booked), chosen(booked, "Cancelled"), { label: "Total paid", value: money(booked) }],
  closing: ["Reply to this email if you need help with other travel plans."],
});

const changes: Record<string, string> = {
  schedule: "The flight times have changed.", itinerary: "The flights in your booking have changed.", airport: "An airport has changed.",
  "flight-number": "A flight number has changed.", room: "The room has changed.", inclusion: "What is included in your stay has changed.",
  policy: "The cancellation terms have changed.", relocation: "The hotel has changed.", status: "The status of your booking has changed.",
};
const linesOf = (trip: Trip): string[] => [
  ...trip.flights.map(flightLine),
  ...(trip.hotel ? [...hotelFacts(trip.hotel), { label: "Cancellation terms", value: trip.hotel.cancellationPolicy }] : [])
    .map(({ label, value }) => `${label}: ${value}`),
];

export function bookingChangeEmail(to: string, booked: Booked, { flags, diff, before, after }: SupplierChange): Email {
  if (diff.some(({ path, newValue }) => path === "status" && (newValue === "Cancelled" || newValue === "Failed"))) {
    return supplierCancelledEmail(to, booked);
  }
  const what = flags.flatMap((flag) => changes[flag] ?? []);
  const [old, current] = [before ? linesOf(before) : [], after ? linesOf(after) : []];
  const [gone, added] = [old.filter((line) => !current.includes(line)), current.filter((line) => !old.includes(line))];
  return {
    to, subject: `Your ${booked.product === "Hotel" ? "stay" : "flight"} has changed`,
    paragraphs: what.length > 0 ? what : ["Some details of your booking have changed."],
    facts: [
      ...referenceOf(booked), ...(added.length > 0 ? [] : [chosen(booked)]),
      ...(gone.length > 0 ? [{ label: "Before", value: gone }] : []), ...(added.length > 0 ? [{ label: "Now", value: added }] : []),
    ],
    closing: [...(booked.product === "Flight" && added.length > 0 ? [localTimes] : []), seeBooking],
  };
}

export function bookingReminderEmail(to: string, booked: Booked & { trip: Trip }): Email {
  const { trip, travellers, product } = booked;
  const [first] = trip.flights.toSorted((a, b) => Date.parse(a.scheduledDeparture) - Date.parse(b.scheduledDeparture));
  const starts = trip.hotel ? `Your stay at ${trip.hotel.propertyName} starts on ${formatDate(trip.hotel.checkIn)}.`
    : `Your flight leaves on ${formatDate(first!.scheduledDeparture)} at ${first!.scheduledDeparture.slice(11, 16)}.`;
  return {
    to, subject: `Your ${product === "Hotel" ? "stay" : "flight"} is coming up`, paragraphs: [starts],
    facts: [...tripFacts(trip), { label: product === "Hotel" ? "Guests" : "Travellers", value: travellers }],
    closing: [...(product === "Flight" ? [localTimes] : []), seeBooking],
  };
}

export interface PaidRefund { amount: number; currency: string }
export const refundPaidEmail = (to: string, booked: Booked, { amount, currency }: PaidRefund): Email => ({
  to, subject: "Your refund has been paid",
  paragraphs: ["We have paid your refund. Your bank may take a few days to show it."],
  facts: [...referenceOf(booked), chosen(booked), { label: "Total paid", value: money(booked) }, { label: "Refund paid", value: displayMoney(currency, amount) }],
  closing: [help],
});

export const accountClosedEmail = (to: string): Email => ({
  to, subject: "Your account is closed",
  paragraphs: ["Your Ready To Go Travel account is closed, as you asked.", "Closing it did not cancel any bookings."],
  closing: ["If this was not you, or you need help with a booking, reply to this email."],
});

async function findBooked(db: Db, componentId: string): Promise<Booked | undefined> {
  const found = await db.one<Omit<Booked, "trip"> & { metadata: string | null }>(
    `select c.product, r.product_detail as detail, r.minimum_total as amount, v.transaction_currency as currency,
            coalesce((select p.status from booking.payment_attempts p where p.checkout_session_id = c.checkout_session_id
                       order by p.created_at desc, p.id desc limit 1), '') as "paymentStatus",
            array(select t.given_name || ' ' || t.family_name from booking.traveller_snapshots t
                   where t.checkout_session_id = c.checkout_session_id and t.offer_id = c.offer_id order by t.id) as travellers,
            (select b.metadata_json from booking.booking_versions b where b.component_booking_id = c.id
              order by b.version_number desc limit 1) as metadata
       from booking.component_bookings c
       join booking.checkout_revisions v on v.checkout_session_id = c.checkout_session_id
       join booking.checkout_revision_components r on r.checkout_revision_id = v.id and r.offer_id = c.offer_id
      where c.id = $1 order by v.number desc limit 1`, [componentId]);
  if (!found) return undefined;
  const { metadata, ...booked } = found;
  return { ...booked, trip: metadata ? (JSON.parse(metadata) as { trip?: Trip }).trip ?? null : null };
}

function bookingEmail(to: string, template: Exclude<Template, "account-closed-v1">, payload: unknown, booked: Booked): Email {
  switch (template) {
    case "booking-confirmed-v1": return bookingConfirmedEmail(to, booked);
    case "booking-pending-v1": return bookingPendingEmail(to, booked);
    case "booking-failed-v1": return bookingFailedEmail(to, booked);
    case "booking-cancelled-v1": return bookingCancelledEmail(to, booked, payload as CancellationRequest);
    case "cancellation-requested-v1": return cancellationRequestedEmail(to, booked, payload as CancellationRequest);
    case "booking-reminder-v1": return bookingReminderEmail(to, { ...booked, trip: booked.trip! });
    case "refund-paid-v1": return refundPaidEmail(to, booked, payload as PaidRefund);
    case "booking-change-v1": return bookingChangeEmail(to, booked, payload as SupplierChange);
  }
}

/** Customers are written to at the address they signed up with. */
export const customerMessageSender = (send: SendAnEmail, db: Db): SendCustomerMessage => async (message) => {
  const account = await db.one<{ email: string }>(
    `select u.email from consumer.customers c join auth."user" u on u.id = c.subject where c.id = $1`, [message.customerId]);
  if (!account) return { sent: false, retryable: false, errorCode: "customer_email_unavailable" };
  if (message.template === "account-closed-v1") return send(accountClosedEmail(account.email));
  const booked = message.componentBookingId ? await findBooked(db, message.componentBookingId) : undefined;
  if (!booked) return { sent: false, retryable: false, errorCode: "booking_unavailable" };
  return send(bookingEmail(account.email, message.template, message.payload, booked));
};
