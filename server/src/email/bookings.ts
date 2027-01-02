import type { CancellationRequest } from "../booking/cancellations.ts";
import type { Product } from "../booking/checkout.ts";
import { type CostItem, type Costs, costsOf } from "../booking/costs.ts";
import type { BookedExperience } from "../booking/experience-trip.ts";
import { hasOldStay } from "../booking/stay-changes.ts";
import { deskEmail, shownDesk } from "../booking/service-desk.ts";
import { loadCheckout } from "../booking/store.ts";
import { type AccountClosedPayload, type CheckedPayment, type Deadline, type FailedExtras, isUsage, type KnownRefund, type NoRefund, type PayoutPayload, type PayoutTemplate, type SendCustomerMessage, type StayNews, type Template, type TicketNews, type UsagePayload } from "../booking/customer-messages.ts";
import { type UsageTemplate, usageNews } from "../esim/usage-news.ts";
import type { BookingSegment } from "../booking/suppliers.ts";
import type { Difference, Trip } from "../booking/versions.ts";
import type { Db } from "../lib/db.ts";
import { fromCents, toCents } from "../lib/money.ts";
import type { Environment } from "../search/capabilities.ts";
import { english, localDetail, type Words, wordsIn } from "../lib/words.ts";
import type { Email, Fact } from "./layout.ts";
import { isForfeited, payoutOf } from "../rewards/payouts.ts";
import { esimEndingEmail, esimLowDataEmail, payoutFailedEmail, payoutPaidEmail, payoutRejectedEmail, payoutRequestedEmail, pointsTermsEmail } from "./messages.ts";
import type { SendAnEmail } from "./send.ts";

/** A booking as its emails describe it. */
export interface Booked {
  product: Product;
  /** What the customer chose at checkout, ending with its conditions. */
  detail: string;
  amount: number;
  currency: string;
  paymentStatus: string;
  /** False when the supplier had no payment form, so the customer was not charged. */
  isCollected: boolean;
  travellers: string[];
  /** What staff have recorded as refunded, or null when nothing yet. */
  refundPaid: number | null;
  /** What the supplier decided on for a cancelled flight. Missing while that is only a quote. */
  finalRefund?: Pick<CancellationRequest, "refundAmount" | "cancellationFee" | "currency"> | null;
  /** As the supplier last described it. */
  trip: Trip | null;
  isNuitees?: boolean;
  /** The hotel has written to its guest. What it wrote is only shown after signing in. */
  hasArrivalNotes: boolean;
  /** Seats and bags that the airline has confirmed. */
  extras?: Omit<CostItem, "amount">[];
  /** The stay that this one should take the place of is still booked. */
  hasOldStay?: boolean;
  /** Nuitée's own desk, which changes flights. Missing where it is not there for a booking. */
  desk?: { name: string; email: string; urgentPhone: string | null } | null;
  /** What the amount is made of. Only needed where it is listed. */
  costs?: Costs;
}
export interface SupplierChange { flags: string[]; diff: Difference[]; before?: Trip | null; after?: Trip | null }

const choose = <T>(product: Product, hotel: T, airline: T, organiser: T): T => ({ Hotel: hotel, Flight: airline, Experience: organiser })[product];
const noRefund = ({ t }: Words, { product }: Booked) => (product === "Experience" ? t`The organiser does not refund anything for this booking.` : t`The airline does not refund anything for this booking.`);
const help = ({ t }: Words) => t`Reply to this email if you need help.`;
const localTimes = ({ t }: Words) => t`Flight times are local to each airport.`;
const seeBooking = ({ t }: Words) => t`Sign in to Ready To Go Travel to see your booking, or reply to this email if you need help.`;

const flightLine = ({ t, dateTime }: Words) => ({ marketingCarrier, flightNumber, origin, destination, scheduledDeparture, scheduledArrival }: BookingSegment): string => {
  const isSameDay = scheduledDeparture.slice(0, 10) === scheduledArrival.slice(0, 10);
  const arrives = isSameDay ? scheduledArrival.slice(11, 16) : dateTime(scheduledArrival);
  return t`${marketingCarrier + flightNumber}, ${origin} to ${destination}, ${dateTime(scheduledDeparture)} to ${arrives}`;
};
const hotelFacts = ({ t, date }: Words, { propertyName, checkIn, checkOut, room, inclusions, perks }: NonNullable<Trip["hotel"]>): Fact[] => [
  { label: t`Hotel`, value: propertyName }, { label: t`Check-in`, value: date(checkIn) }, { label: t`Check-out`, value: date(checkOut) },
  { label: t`Room`, value: room }, ...(inclusions.length > 0 ? [{ label: t`Included`, value: inclusions.join(", ") }] : []), ...(perks?.length ? [{ label: t`Perks from the hotel`, value: perks.map(({ name, rooms }) => [name, ...rooms.map((number) => t`Room ${number}`)].join(" · ")) }] : []),
];
const airlineNumbers = ({ t }: Words, { airlineReferences = [] }: Trip): Fact[] => airlineReferences.map(({ airline, reference }) => ({ label: t`Airline reference, ${airline}`, value: reference }));
const numberOf = (words: Words, trip: Trip): Fact[] => [...airlineNumbers(words, trip), ...ourNumber(words, trip)];
const ourNumber = ({ t }: Words, { confirmation, hotelConfirmation }: Trip): Fact[] => (hotelConfirmation ? [{ label: t`Hotel confirmation number`, value: hotelConfirmation }]
  : confirmation ? [{ label: t`Booking reference`, value: confirmation }] : []);
const deskFacts = ({ t }: Words, { desk }: Booked): Fact[] => (desk ? [{ label: t`Changes to your flights`, value: `${desk.name}, ${desk.email}` }, ...(desk.urgentPhone ? [{ label: t`Urgent help at the airport`, value: desk.urgentPhone }] : [])] : []);
const arrivalLine = ({ t }: Words, { hasArrivalNotes }: Booked): string[] => (hasArrivalNotes ? [t`The hotel has sent arrival instructions. Sign in to read them.`] : []);
const experienceFacts = ({ t, dateTime }: Words, { title, option, startsAt, meetingPoint }: BookedExperience): Fact[] => [
  { label: t`Activity`, value: title }, ...(option && option !== title ? [{ label: t`Option`, value: option }] : []), { label: t`Starts`, value: dateTime(startsAt) },
  ...(meetingPoint ? [{ label: t`Meeting point`, value: meetingPoint }] : []),
];
const ticketsReady = ({ t }: Words) => t`Your tickets are ready. Sign in to Ready To Go Travel to see them.`;
const tripFacts = (words: Words, { hotel, flights, ...trip }: Trip): Fact[] => [
  ...(trip.experience ? experienceFacts(words, trip.experience) : []),
  ...numberOf(words, { ...trip, hotel, flights }),
  ...(hotel ? hotelFacts(words, hotel) : []),
  ...(flights.length > 0 ? [{ label: flights.length > 1 ? words.t`Flights` : words.t`Flight`, value: flights.map(flightLine(words)) }] : []),
];
const paid = ({ t, money }: Words, { currency, amount, isCollected }: Booked): Fact => ({ label: isCollected ? t`Total paid` : t`Total`, value: money(currency, amount) });
const itemLabel = ({ t }: Words, { category, name, seat, origin, destination, quantity }: Omit<CostItem, "amount">): string => [
  category === "esim" ? t`eSIM` : category === "ride" ? t`Uber voucher` : seat ? t`Seat ${seat}` : quantity > 1 ? `${quantity} × ${name}` : name, ...(origin && destination ? [`${origin} – ${destination}`] : []),
].join(", ");
/** What the total is made of, as on the booking's page, and the total. */
const costFacts = (words: Words, booked: Booked): Fact[] => {
  const { t, money, number } = words;
  if (!booked.costs) return [paid(words, booked)];
  const { currency, price, base, taxes, fees, extras, discount, points, atProperty } = booked.costs;
  const fact = (label: string, amount: number): Fact => ({ label, value: money(currency, amount) });
  const isListed = extras.length > 0 || discount > 0;
  return [
    ...(base === null ? isListed ? [fact(t`Price`, price)] : [] : [fact(t`Base price`, base), fact(t`Taxes`, taxes!), ...(fees! > 0 ? [fact(t`Fees`, fees!)] : [])]),
    ...extras.map((item) => fact(itemLabel(words, item), item.amount)),
    ...(discount === 0 ? [] : [points === null ? { label: t`Discount`, value: `−${money(currency, discount)}` } : { label: t`Points used`, value: `${number(points)} (−${money(currency, discount)})` }]),
    paid(words, booked), ...(atProperty > 0 ? [fact(t`To pay at the property`, atProperty)] : []),
  ];
};
const referenceOf = (words: Words, { trip }: Booked): Fact[] => (trip ? numberOf(words, trip) : []);
const people = ({ t }: Words, { product, travellers }: Booked): Fact => ({ label: choose(product, t`Guests`, t`Travellers`, t`Travellers`), value: travellers });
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
const chosen = (words: Words, { trip, detail }: Booked, label = words.t`You booked`): Fact => {
  const { t, date } = words;
  if (trip?.hotel) return { label, value: [trip.hotel.propertyName, trip.hotel.room, t`${date(trip.hotel.checkIn)} to ${date(trip.hotel.checkOut)}`] };
  if (trip?.experience) return { label, value: [...new Set([trip.experience.title, trip.experience.option, words.dateTime(trip.experience.startsAt)])].filter(Boolean) };
  return { label, value: trip && trip.flights.length > 0 ? trip.flights.map(flightLine(words)) : [localDetail(words, splitDetail(detail).trip)] };
};

export function bookingConfirmedEmail(to: string, booked: Booked, words = english): Email {
  const { t } = words;
  const { product, trip } = booked;
  const conditions = trip && conditionsOf(booked);
  return {
    to, words, subject: t`Your booking is confirmed`,
    paragraphs: [choose(product, t`The hotel has confirmed your booking.`, t`The airline has confirmed your booking.`, t`The organiser has confirmed your booking.`)],
    facts: [
      ...(trip ? tripFacts(words, trip) : [chosen(words, booked)]), people(words, booked), ...costFacts(words, booked), ...deskFacts(words, booked), ...(booked.hasOldStay ? [{ label: words.t`Your earlier stay`, value: words.t`Still booked. Cancel it in Ready To Go Travel if you no longer need it.` }] : []),
      ...(conditions ? [{ label: t`Conditions`, value: localDetail(words, conditions) }] : []),
    ],
    closing: [t`Check that these details are right.`, ...(trip?.experience?.hasVoucher ? [ticketsReady(words)] : []), ...arrivalLine(words, booked), ...(product === "Flight" ? [localTimes(words)] : []), seeBooking(words)],
  };
}

export function bookingPendingEmail(to: string, booked: Booked, words = english): Email {
  const { t, money } = words;
  const isUnknown = booked.paymentStatus === "OutcomeUnknown";
  return {
    to, words, subject: t`We are still confirming your booking`,
    paragraphs: [
      !booked.isCollected ? t`Your booking is not confirmed yet.` : isUnknown ? t`We are still checking your payment, so your booking is not confirmed yet.`
        : choose(booked.product, t`We have your payment, but the hotel has not confirmed your booking yet.`,
          t`We have your payment, but the airline has not confirmed your booking yet.`, t`We have your payment, but the organiser has not confirmed your booking yet.`),
      t`Please do not pay or book again. We will email you when we have an answer.`,
    ],
    facts: [chosen(words, booked), isUnknown ? { label: t`Total`, value: money(booked.currency, booked.amount) } : paid(words, booked)],
    closing: [help(words)],
  };
}

export function bookingFailedEmail(to: string, booked: Booked, words = english): Email {
  const { t, money } = words;
  const { refundPaid } = booked;
  const isOwed = booked.isCollected && !["Failed", "ActionRequired", "Processing"].includes(booked.paymentStatus) && refundPaid !== 0;
  const isUnknown = isOwed && booked.paymentStatus === "OutcomeUnknown";
  return {
    to, words, subject: t`Your booking was not made`,
    paragraphs: [
      choose(booked.product, t`We could not complete your booking with the hotel. You do not have a booking for this trip.`,
        t`We could not complete your booking with the airline. You do not have a booking for this trip.`,
        t`We could not complete your booking with the organiser. You do not have a booking for this trip.`),
      !isOwed ? t`You have not been charged.` : refundPaid !== null ? t`We have paid your refund. Your bank may take a few days to show it.` : isUnknown ? t`We are checking your payment. If it was taken, you will get a refund of the full amount.` : t`You are owed a refund of the full amount.`,
    ],
    facts: [chosen(words, booked), ...(refundPaid ? [{ label: t`Refund paid`, value: money(booked.currency, refundPaid) }] : isOwed && !isUnknown ? [{ label: t`Refund owed`, value: money(booked.currency, booked.amount) }] : [])],
    closing: [help(words)],
  };
}

export function paymentCheckedEmail(to: string, booked: Booked, { isTaken }: CheckedPayment, words = english): Email {
  const { t, money } = words;
  return {
    to, words, subject: t`We have checked your payment`,
    paragraphs: [isTaken ? t`You are owed a refund of the full amount.` : t`You have not been charged.`],
    facts: [chosen(words, booked), ...(isTaken ? [{ label: t`Refund owed`, value: money(booked.currency, booked.amount) }] : [])],
    closing: [help(words)],
  };
}

const refundOf = ({ t, money }: Words, { refundAmount, cancellationFee, currency, isEstimate }: CancellationRequest, booked: Booked) => {
  const show = (amount: number) => money(currency ?? booked.currency, amount);
  const fee: Fact[] = cancellationFee ? [{ label: isEstimate ? t`Estimated cancellation fee` : t`Cancellation fee`, value: show(cancellationFee) }] : [];
  if (refundAmount === null) {
    return { facts: fee, text: choose(booked.product, t`The hotel has not told us the refund amount yet.`, t`The airline has not told us the refund amount yet.`, t`The organiser has not told us the refund amount yet.`) };
  }
  if (refundAmount === 0) return { facts: fee, text: t`You agreed to cancel without a refund.` };
  return {
    facts: [{ label: isEstimate ? t`Estimated refund requested` : t`Refund requested`, value: show(refundAmount) }, ...fee],
    text: t`Your refund has been requested. It has not been paid yet.`,
  };
};

export function bookingCancelledEmail(to: string, booked: Booked, request: CancellationRequest, words = english): Email {
  const { t } = words;
  const { finalRefund } = booked;
  const { facts, text } = refundOf(words, finalRefund ? { ...request, ...finalRefund, isEstimate: false } : request, booked);
  const isLost = finalRefund?.refundAmount === 0 && request.refundAmount !== 0;
  return {
    to, words, subject: t`Your booking is cancelled`,
    paragraphs: [t`We have cancelled this booking, as you asked.`, isLost ? noRefund(words, booked) : text],
    facts: [...referenceOf(words, booked), chosen(words, booked, t`Cancelled`), paid(words, booked), ...facts], closing: [help(words)],
  };
}

export function cancellationRequestedEmail(to: string, booked: Booked, request: CancellationRequest, words = english): Email {
  const { t } = words;
  const { facts } = refundOf(words, request, booked);
  return {
    to, words, subject: t`We are cancelling your booking`,
    paragraphs: choose(booked.product,
      [t`We have asked the hotel to cancel this booking. It is not cancelled yet.`, t`We will email you when the hotel confirms it.`],
      [t`We have asked the airline to cancel this booking. It is not cancelled yet.`, t`We will email you when the airline confirms it.`],
      [t`We have asked the organiser to cancel this booking. It is not cancelled yet.`, t`We will email you when the organiser confirms it.`]),
    facts: [...referenceOf(words, booked), chosen(words, booked), ...facts], closing: [help(words)],
  };
}

export function cancellationDeclinedEmail(to: string, booked: Booked, words = english): Email {
  const { t } = words;
  return {
    to, words, subject: t`Your booking was not cancelled`,
    paragraphs: [
      choose(booked.product, t`The hotel did not accept your request to cancel.`, t`The airline did not accept your request to cancel.`, t`The organiser did not accept your request to cancel.`), t`Your booking still stands.`,
    ],
    facts: [...referenceOf(words, booked), chosen(words, booked), paid(words, booked)], closing: [seeBooking(words)],
  };
}

const supplierCancelledEmail = (to: string, booked: Booked, words: Words): Email => {
  const { t } = words;
  return {
    to, words, subject: choose(booked.product, t`The hotel has cancelled your booking`, t`The airline has cancelled your booking`, t`The organiser has cancelled your booking`),
    paragraphs: [t`You did not ask for this, and you do not need to cancel anything yourself.`, t`We are checking what you are owed.`],
    facts: [...referenceOf(words, booked), chosen(words, booked, t`Cancelled`), paid(words, booked)],
    closing: [t`Reply to this email if you need help with other travel plans.`],
  };
};

const changesIn = ({ t }: Words): Record<string, string> => ({
  schedule: t`The flight times have changed.`, itinerary: t`The flights in your booking have changed.`, airport: t`An airport has changed.`,
  "flight-number": t`A flight number has changed.`, room: t`The room has changed.`, inclusion: t`What is included in your stay has changed.`,
  policy: t`The cancellation terms have changed.`, relocation: t`The hotel has changed.`, "start-time": t`The start time has changed.`, "meeting-point": t`The meeting point has changed.`, status: t`The status of your booking has changed.`,
});
const linesOf = (words: Words, trip: Trip): string[] => [
  ...(trip.experience ? [`${words.t`Starts`}: ${words.dateTime(trip.experience.startsAt)}`, ...(trip.experience.meetingPoint ? [`${words.t`Meeting point`}: ${trip.experience.meetingPoint}`] : [])] : []),
  ...trip.flights.map(flightLine(words)),
  ...(trip.hotel ? [...hotelFacts(words, trip.hotel), { label: words.t`Cancellation terms`, value: trip.hotel.cancellationPolicy }] : [])
    .map(({ label, value }) => `${label}: ${value}`),
];

export function bookingChangeEmail(to: string, booked: Booked, { flags, diff, before, after }: SupplierChange, words = english): Email {
  if (diff.some(({ path, newValue }) => path === "status" && (newValue === "Cancelled" || newValue === "Failed"))) {
    return supplierCancelledEmail(to, booked, words);
  }
  const { t } = words;
  const what = flags.flatMap((flag) => changesIn(words)[flag] ?? []);
  const [old, current] = [before ? linesOf(words, before) : [], after ? linesOf(words, after) : []];
  const [gone, added] = [old.filter((line) => !current.includes(line)), current.filter((line) => !old.includes(line))];
  return {
    to, words, subject: choose(booked.product, t`Your stay has changed`, t`Your flight has changed`, t`Your booking has changed`),
    paragraphs: what.length > 0 ? what : [t`Some details of your booking have changed.`],
    facts: [
      ...referenceOf(words, booked), ...(added.length > 0 ? [] : [chosen(words, booked)]),
      ...(gone.length > 0 ? [{ label: t`Before`, value: gone }] : []), ...(added.length > 0 ? [{ label: t`Now`, value: added }] : []),
    ],
    closing: [
      ...(booked.product === "Flight" && added.length > 0 ? [localTimes(words)] : []),
      ...(flags.includes("relocation") ? [t`Reply to this email if you need help now, or if the new hotel does not suit you.`, t`Sign in to Ready To Go Travel to see your booking.`] : [seeBooking(words)]),
    ],
  };
}

export function bookingReminderEmail(to: string, booked: Booked & { trip: Trip }, words = english): Email {
  const { t, date } = words;
  const { trip, product } = booked;
  const [first] = trip.flights.toSorted((a, b) => Date.parse(a.scheduledDeparture) - Date.parse(b.scheduledDeparture));
  const starts = trip.experience ? t`${trip.experience.title} starts on ${date(trip.experience.startsAt)} at ${trip.experience.startsAt.slice(11, 16)}.`
    : trip.hotel ? t`Your stay at ${trip.hotel.propertyName} starts on ${date(trip.hotel.checkIn)}.`
    : t`Your flight leaves on ${date(first!.scheduledDeparture)} at ${first!.scheduledDeparture.slice(11, 16)}.`;
  return {
    to, words, subject: choose(product, t`Your stay is coming up`, t`Your flight is coming up`, t`Your activity is coming up`), paragraphs: [starts],
    facts: [...tripFacts(words, trip), people(words, booked)],
    closing: [...(trip.experience?.hasVoucher ? [ticketsReady(words)] : []), ...arrivalLine(words, booked), ...(product === "Flight" ? [localTimes(words)] : []), seeBooking(words)],
  };
}

export function voucherNewsEmail(to: string, booked: Booked, words = english): Email {
  return { to, words, subject: words.t`Your tickets are ready`, paragraphs: [ticketsReady(words)], facts: [...referenceOf(words, booked), chosen(words, booked)], closing: [help(words)] };
}

export function organiserMessageEmail(to: string, booked: Booked, words = english): Email {
  const { t } = words;
  return { to, words, subject: t`A message about your activity`, paragraphs: [t`The organiser has sent you a message. Sign in to Ready To Go Travel to read it.`], facts: [...referenceOf(words, booked), chosen(words, booked)], closing: [help(words)] };
}

export function stayNewsEmail(to: string, booked: Booked, { hasNumber, hasNotes }: StayNews, words = english): Email {
  const { t } = words;
  return {
    to, words, subject: t`Details for your stay`,
    paragraphs: [...(hasNumber ? [booked.trip?.hotelConfirmation ? t`The hotel has sent its confirmation number.` : t`Your booking reference has changed.`] : []), ...(hasNotes ? arrivalLine(words, { ...booked, hasArrivalNotes: true }) : [])],
    facts: [...referenceOf(words, booked), chosen(words, booked)], closing: [seeBooking(words)],
  };
}

export function ticketNewsEmail(to: string, booked: Booked, { isNew }: TicketNews, words = english): Email {
  const { t } = words;
  return {
    to, words, subject: isNew ? t`Your airline reference` : t`Your airline reference has changed`,
    paragraphs: [isNew ? t`Use this reference to check in with the airline.` : t`Use the new reference to check in with the airline.`],
    facts: [...referenceOf(words, booked), chosen(words, booked)], closing: [localTimes(words), seeBooking(words)],
  };
}

/** What the customer asks us to send. It must not pass for the airline's own ticket. */
export function itineraryEmail(to: string, booked: Booked, words = english): Email {
  const { t, date } = words;
  const { trip, extras = [] } = booked;
  const conditions = conditionsOf(booked);
  return {
    to, words, subject: t`Your itinerary`, paragraphs: [t`This is your itinerary from Ready To Go Travel. It is not an airline ticket.`],
    facts: [
      ...(trip ? tripFacts(words, trip) : [chosen(words, booked)]), ...(trip?.ticketedAt ? [{ label: t`Ticket issued`, value: date(trip.ticketedAt) }] : []), people(words, booked),
      ...(extras.length > 0 ? [{ label: t`Seats and bags`, value: extras.map((item) => itemLabel(words, item)) }] : []), ...(conditions ? [{ label: t`Conditions`, value: localDetail(words, conditions) }] : []),
    ],
    closing: [localTimes(words), seeBooking(words)],
  };
}

export function deadlineEmail(to: string, booked: Booked, words = english): Email {
  const { t } = words;
  const conditions = localDetail(words, conditionsOf(booked) ?? "");
  return {
    to, words, subject: t`Free cancellation ends soon`, paragraphs: [t`You can still cancel your stay for free.`, conditions],
    facts: [...referenceOf(words, booked), chosen(words, booked)],
    closing: [t`You asked us for this reminder.`, seeBooking(words)],
  };
}

export interface PaidRefund { amount: number; currency: string }
export function refundPaidEmail(to: string, booked: Booked, { amount, currency }: PaidRefund, words = english): Email {
  const { t, money } = words;
  return {
    to, words, subject: t`Your refund has been paid`,
    paragraphs: [t`We have paid your refund. Your bank may take a few days to show it.`],
    facts: [...referenceOf(words, booked), chosen(words, booked), paid(words, booked), { label: t`Refund paid`, value: money(currency, amount) }],
    closing: [help(words)],
  };
}

export function extrasFailedEmail(to: string, booked: Booked, { extras, currency, isCharged = true }: FailedExtras, words = english): Email {
  const { t, money } = words;
  const refunds = extras.map(({ refund }) => refund);
  const isKnown = refunds.every((refund) => refund !== null);
  const sum = refunds.reduce<number>((total, refund) => total + toCents(refund ?? 0), 0);
  return {
    to, words, subject: booked.product === "Hotel" ? t`Your extras could not be added` : t`The airline could not add your extras`,
    paragraphs: [booked.product === "Hotel" ? t`Your stay is booked, but these extras were not added.` : t`Your flight is booked, but the airline did not add these extras.`, ...(!isKnown ? [t`We are checking what you get back for them.`] : sum > 0 ? [t`We will refund what you paid for them.`] : []), ...(isCharged ? [] : [t`You were not charged for them.`])],
    facts: [...referenceOf(words, booked), chosen(words, booked), { label: t`Not added`, value: extras.map(({ name, flight }) => [name, flight].filter(Boolean).join(" · ")) },
      ...(isKnown && sum > 0 ? [{ label: t`Refund`, value: money(currency, fromCents(sum)) }] : [])],
    closing: [seeBooking(words)],
  };
}

export function refundKnownEmail(to: string, booked: Booked, { amount, fee, currency }: KnownRefund, words = english): Email {
  const { t, money } = words;
  return {
    to, words, subject: t`Your refund amount is known`,
    paragraphs: [amount === 0 ? noRefund(words, booked) : booked.product === "Experience" ? t`The organiser has told us your refund. It has not been paid yet.` : t`The airline has told us your refund. It has not been paid yet.`],
    facts: [{ label: t`Refund`, value: money(currency, amount) }, ...(fee ? [{ label: t`Cancellation fee`, value: money(currency, fee) }] : []), ...referenceOf(words, booked), chosen(words, booked, t`Cancelled`), paid(words, booked)],
    closing: [help(words)],
  };
}

export function refundNoneEmail(to: string, booked: Booked, { arePointsKept }: NoRefund, words = english): Email {
  const { t } = words;
  return {
    to, words, subject: t`You will not get a refund`,
    paragraphs: [t`We have checked what you are owed for this booking. Nothing is refunded.`, ...(arePointsKept ? [t`The points you used are not returned either.`] : [])],
    facts: [...referenceOf(words, booked), chosen(words, booked), paid(words, booked)], closing: [help(words)],
  };
}

export const accountClosedEmail = (to: string, { pointsLost }: AccountClosedPayload, words = english): Email => {
  const { t } = words;
  return {
    to, words, subject: t`Your account is closed`,
    paragraphs: [t`Your Ready To Go Travel account is closed, as you asked.`, t`Closing it did not cancel any bookings.`],
    ...(pointsLost ? { facts: [{ label: t`Points lost`, value: words.number(pointsLost) }] } : {}),
    closing: [t`If this was not you, or you need help with a booking, reply to this email.`],
  };
};

async function findBooked(db: Db, componentId: string): Promise<Booked | undefined> {
  const found = await db.one<Omit<Booked, "trip" | "costs"> & { metadata: string | null; checkoutId: string }>(
    `select c.checkout_session_id as "checkoutId", c.product, starts_with(c.provider_binding, 'LiteAPI:') as "isNuitees", r.product_detail as detail, r.minimum_total - v.discount as amount, v.transaction_currency as currency,
            coalesce((select p.status from booking.payment_attempts p where p.checkout_session_id = c.checkout_session_id
                       order by p.created_at desc, p.id desc limit 1), '') as "paymentStatus",
            coalesce((select p.is_collected from booking.payment_attempts p where p.checkout_session_id = c.checkout_session_id
                       order by p.created_at desc, p.id desc limit 1), true) as "isCollected",
            (select f.paid_amount from booking.refunds f where f.component_booking_id = c.id) as "refundPaid",
            (select json_build_object('refundAmount', f.amount, 'cancellationFee', f.fee, 'currency', f.currency) from booking.refunds f
              where f.component_booking_id = c.id and c.product in ('Flight', 'Experience') and not f.is_estimate and f.amount is not null) as "finalRefund",
            array(select t.given_name || ' ' || t.family_name from booking.traveller_snapshots t
                   where t.checkout_session_id = c.checkout_session_id and t.offer_id = c.offer_id order by t.id) as travellers,
            (select b.metadata_json from booking.booking_versions b where b.component_booking_id = c.id
              order by b.version_number desc limit 1) as metadata,
            exists (select 1 from booking.arrival_notes n where n.component_booking_id = c.id) as "hasArrivalNotes"
       from booking.component_bookings c
       join booking.checkout_revisions v on v.checkout_session_id = c.checkout_session_id
       join booking.checkout_revision_components r on r.checkout_revision_id = v.id and r.offer_id = c.offer_id
      where c.id = $1 order by v.number desc limit 1`, [componentId]);
  if (!found) return undefined;
  const { metadata, checkoutId, ...booked } = found;
  const checkout = await loadCheckout(db, checkoutId);
  const extras = checkout?.extraSales.filter((sale) => sale.componentBookingId === componentId && sale.status === "Confirmed") ?? [];
  return { ...booked, extras, hasOldStay: await hasOldStay(db, checkoutId), ...(checkout ? { costs: costsOf(checkout) } : {}), trip: metadata ? (JSON.parse(metadata) as { trip?: Trip }).trip ?? null : null };
}

function bookingEmail(to: string, template: Exclude<Template, "account-closed-v1" | "points-terms-v1" | PayoutTemplate | UsageTemplate>, payload: unknown, booked: Booked, words: Words): Email {
  switch (template) {
    case "booking-confirmed-v1": return bookingConfirmedEmail(to, booked, words);
    case "booking-pending-v1": return bookingPendingEmail(to, booked, words);
    case "booking-failed-v1": return bookingFailedEmail(to, booked, words);
    case "booking-cancelled-v1": return bookingCancelledEmail(to, booked, payload as CancellationRequest, words);
    case "cancellation-requested-v1": return cancellationRequestedEmail(to, booked, payload as CancellationRequest, words);
    case "cancellation-declined-v1": return cancellationDeclinedEmail(to, booked, words);
    case "booking-reminder-v1": return bookingReminderEmail(to, { ...booked, trip: booked.trip! }, words);
    case "cancellation-deadline-v1": return deadlineEmail(to, booked, words);
    case "payment-checked-v1": return paymentCheckedEmail(to, booked, payload as CheckedPayment, words);
    case "refund-paid-v1": return refundPaidEmail(to, booked, payload as PaidRefund, words);
    case "extras-failed-v1": return extrasFailedEmail(to, booked, payload as FailedExtras, words);
    case "refund-known-v1": return refundKnownEmail(to, booked, payload as KnownRefund, words);
    case "refund-none-v1": return refundNoneEmail(to, booked, payload as NoRefund, words);
    case "stay-news-v1": return stayNewsEmail(to, booked, payload as StayNews, words);
    case "ticket-news-v1": return ticketNewsEmail(to, booked, payload as TicketNews, words);
    case "voucher-news-v1": return voucherNewsEmail(to, booked, words);
    case "organiser-message-v1": return organiserMessageEmail(to, booked, words);
    case "itinerary-v1": return itineraryEmail(to, booked, words);
    case "booking-change-v1": return bookingChangeEmail(to, booked, payload as SupplierChange, words);
  }
}

const payoutEmails = {
  "payout-requested-v1": payoutRequestedEmail, "payout-paid-v1": payoutPaidEmail, "payout-rejected-v1": payoutRejectedEmail, "payout-failed-v1": payoutFailedEmail,
} satisfies Record<PayoutTemplate, unknown>;
const isPayouts = (template: Template): template is PayoutTemplate => Object.hasOwn(payoutEmails, template);

const usageEmails = { "esim-low-data-v1": esimLowDataEmail, "esim-ending-v1": esimEndingEmail } satisfies Record<UsageTemplate, unknown>;

/** Customers are written to at the address they signed up with. `esimsUrl` is where the app lists their eSIMs. */
export const customerMessageSender = (send: SendAnEmail, db: Db, esimsUrl: string, selling?: { environment: Environment; now: () => Date }): SendCustomerMessage => async (message) => {
  const account = await db.one<{ email: string; isClosed: boolean }>(
    `select u.email, c.status = 'Closed' as "isClosed" from consumer.customers c join auth."user" u on u.id = c.subject where c.id = $1`, [message.customerId]);
  if (!account) return { sent: false, retryable: false, errorCode: "customer_email_unavailable" };
  const words = wordsIn(message.locale);
  const { template } = message;
  if (template === "account-closed-v1") return send(accountClosedEmail(account.email, message.payload as AccountClosedPayload, words));
  if (template === "points-terms-v1") return send(pointsTermsEmail(account.email, words));
  if (isUsage(template)) {
    const { unitId } = message.payload as UsagePayload;
    const news = await usageNews(db, unitId);
    return news ? send(usageEmails[template](account.email, news, `${esimsUrl}/${news.esimId}`, words)) : { sent: false, retryable: false, errorCode: "esim_unavailable" };
  }
  if (isPayouts(template)) {
    const payout = await payoutOf(db, message.customerId, (message.payload as PayoutPayload).payoutId);
    if (!payout) return { sent: false, retryable: false, errorCode: "payout_unavailable" };
    const closed = account.isClosed ? { isLost: await isForfeited(db, payout.id) } : null;
    return send(payoutEmails[template](account.email, payout, words, closed));
  }
  const booked = message.componentBookingId ? await findBooked(db, message.componentBookingId) : undefined;
  if (!booked) return { sent: false, retryable: false, errorCode: "booking_unavailable" };
  const flights = selling && booked.isNuitees && booked.trip?.flights.length ? booked.trip.flights : null;
  const desk = flights && await shownDesk(db, selling!.environment);
  return send(bookingEmail(account.email, template, message.payload, { ...booked, desk: desk ? { name: desk.name, email: deskEmail(desk, flights, selling!.now()), urgentPhone: desk.urgentPhone } : null }, words));
};
