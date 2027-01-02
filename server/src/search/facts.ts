import type { Saving } from "./distribution.ts";
import { day, isoOf, localDetail, type Words } from "../lib/words.ts";
import type { FlightSegment } from "./flights.ts";
import type { BookingQuestion } from "./experiences.ts";
import { isPerksSentence, type Perk } from "./perks.ts";

/** What was chosen, as separate details. The conditions are the same English ones the customer accepts. */
export type OfferFacts =
  | { product: "Hotel"; property: string; room: string; checkIn: string; checkOut: string; terms: string; timeZone?: string | null; /** Missing on what was chosen before these were kept. */ stay?: StayDetails; /** What the supplier sells with the stay, apart from its own conditions and price. */ addOns?: HotelAddOn[] }
  | { product: "Flight"; carrier: string; ways: FlightSegment[][]; terms: string; /** Missing until the supplier has been asked, and for one that is not. */ passengers?: PassengerRules; /** Seats and bags that the price includes. */ services?: SelectedService[] }
  | ExperienceFacts;

/** A time slot of a tour or activity, in the supplier's words and in the language of whoever chose it. */
export interface ExperienceFacts {
  product: "Experience"; experienceId: string; optionId: string; title: string; option: string;
  /** On a clock there, and the same with the offset from UTC where the country tells. */
  startsAt: string; startsAtZoned: string | null; country: string | null;
  /** In minutes. */
  duration: number | null; meetingPoint: string | null;
  participants: { category: string; name: string; count: number; minAge: number | null; maxAge: number | null }[];
  questions: BookingQuestion[]; terms: string; locale: string;
}

/** What a price for a stay is for, and what the hotel itself asks for. Its names and notes stay as the hotel wrote them. */
export interface StayDetails {
  /** When cancelling stops being free. Null when it is not free, or not clear. */
  freeUntil: string | null;
  rooms: { name: string; board: string; adults: number; childAges: number[] }[];
  currency: string;
  /** Charges that are part of the price, those paid on arrival, and deposits, which are paid on arrival too and are no part of any total. */
  included: Charge[];
  atProperty: Charge[];
  deposits: Charge[];
  /** Missing when nothing was said about one. */
  saving?: Saving | null;
  /** Missing while perks are not shown. */
  perks?: Perk[];
  /** House rules, such as the lowest age at check-in. Suppliers may give them only with the final price check. */
  notes: string[];
}
/** An eSIM or a voucher for rides that is sold with a stay. Neither is ever refundable once delivered. */
export interface HotelAddOn {
  kind: "esim" | "ride";
  /** What the supplier asks, and for rides what the voucher is worth. */
  value: number;
  currency: "USD";
  /** Its part of the price, in the currency of the booking. Nothing until the supplier has converted it. */
  amount: number;
  esim: { packageId: number; name: string; dataMb: number | null; validityDays: number | null; country: string; /** When it can be activated. */ startsOn: string; endsOn: string } | null;
}
export const addOnsOf = (facts: OfferFacts | null | undefined): readonly HotelAddOn[] => (facts?.product === "Hotel" ? facts.addOns : undefined) ?? [];

/** The same for the same ones, whatever became of the order of their details in between. */
export const addOnsKey = (addOns: readonly HotelAddOn[]): string => JSON.stringify(addOns.map(({ kind, value, currency, amount, esim }) =>
  [kind, value, currency, amount, esim && [esim.packageId, esim.name, esim.country, esim.startsOn, esim.endsOn, esim.validityDays, esim.dataMb]]));

/** The name is null when nobody says what it is. */
export interface Charge { name: string | null; amount: number }

/** A seat or bag for one traveller. Customers never see the supplier's own ID. */
export interface SelectedService {
  travellerId: string;
  /** Where the supplier has this traveller, counted from 0. Known once it is part of a price. */
  passengerIndex?: number;
  extraId: string;
  serviceId: string;
  quantity: number;
  category: string;
  name: string;
  /** Such as 12A. Null for what is not a seat. */
  seat: string | null;
  /** For one, in the currency of the price. */
  amount: number;
  origin: string | null;
  destination: string | null;
}

/** What the airline needs to know about the people who fly. */
export interface PassengerRules {
  /** "Optional" when the supplier does not know, so that the airline may still refuse a booking without one. */
  document: "Required" | "Optional" | "NotNeeded";
  documentTypes: ("passport" | "id")[];
  /** The only nationalities that may book, or null for any. */
  nationalities: string[] | null;
  /** Missing until a supplier that says something about it has been asked. */
  loyalty?: {
    /** Whether the supplier passes membership numbers on to the airline. Null when it does not say. */
    isForwarded: boolean | null;
    /** In the order of the flights. */
    flights: FlownBy[];
  };
}
/** What decides where points can be earned. Null for what the supplier does not say. */
export interface FlownBy { marketing: string; operating: string | null; bookingCode: string | null; fareFamily: string | null }

/** Which details belong together: the room, when it happens, and the conditions. */
export interface Line { kind: "room" | "time" | "terms" | "notes"; label: string; values: string[] }
export interface Description { title: string | null; lines: Line[] }

/** One condition from its sentence, in the customer's language and without the full stop. */
const phrase = (words: Words, sentence: string) => localDetail(words, sentence).replace(/[.。]$/, "");

const staySentence = new RegExp(`^(?<property>[^,]+), (?<room>.+), (?<checkIn>${day}) to (?<checkOut>${day})\\. (?<terms>[^.]+\\. .+\\.)$`);
const flightSentence = /^(?<segments>.+? \d{4} \d\d:\d\d)\. (?<terms>[^.]+ fare\. .+\. .+\. .+\.)$/;
const segmentSentence = new RegExp(`^(\\S+) ([A-Z]{3}) to ([A-Z]{3}), (${day}) (\\d\\d:\\d\\d)$`);

const fareLines = (words: Words, terms: string): Line[] => {
  const { t } = words;
  const [fare, baggage, ...conditions] = terms.split(/(?<=\.) /);
  const bags = baggage!.startsWith("Includes ") ? baggage!.slice("Includes ".length).split(", ") : [baggage!];
  return [
    { kind: "terms" as const, label: t`Fare`, values: [phrase(words, fare!)] }, { kind: "terms" as const, label: t`Baggage`, values: bags.map((bag) => phrase(words, bag)) },
    { kind: "terms" as const, label: t`Conditions`, values: conditions.map((sentence) => phrase(words, sentence)) },
  ];
};

/** Seats first, then bags, each with its flight. */
export const extraLines = ({ t }: Words, services: readonly SelectedService[]): Line[] => {
  const line = (label: string, chosen: readonly SelectedService[], name: (service: SelectedService) => string): Line[] => chosen.length === 0 ? [] : [{
    kind: "terms", label, values: chosen.map((service) => [name(service), ...(service.origin && service.destination ? [`${service.origin} – ${service.destination}`] : [])].join(" · ")),
  }];
  const isSeat = ({ seat }: SelectedService) => seat !== null;
  return [
    ...line(t`Seats`, services.filter(isSeat), ({ seat }) => seat!),
    ...line(t`Extra bags`, services.filter((service) => !isSeat(service)), ({ name, quantity }) => (quantity > 1 ? `${quantity} × ${name}` : name)),
  ];
};

/** Each with its price in the supplier's currency, and that it cannot be given back. */
const addOnLines = ({ t, date, money, locale }: Words, addOns: readonly HotelAddOn[], currency: string | undefined): Line[] => addOns.map(({ kind, value, currency: own, amount, esim }) => ({
  kind: "terms", label: esim ? t`eSIM` : t`Uber voucher`,
  values: [
    ...(esim ? [[new Intl.DisplayNames([locale], { type: "region" }).of(esim.country) ?? esim.country, esim.name, ...(esim.validityDays ? [t`Days: ${esim.validityDays}`] : [])].join(" · ")] : []),
    currency && currency !== own ? `${money(own, value)} (${money(currency, amount)})` : money(own, value),
    ...(esim ? [t`Can be activated from ${date(esim.startsOn)} to ${date(esim.endsOn)}`] : []),
    t`Non-refundable, also if you cancel the stay.`,
  ],
}));

/** Reads the sentence of a booking made before its facts were stored. It never held arrival times or the airline's name. */
function describeSentence(words: Words, detail: string): Description {
  const { t, dateTime } = words;
  const stay = staySentence.exec(detail)?.groups;
  if (stay) {
    return describe(words, {
      product: "Hotel", property: stay["property"]!, room: stay["room"]!, checkIn: isoOf(stay["checkIn"]!), checkOut: isoOf(stay["checkOut"]!), terms: stay["terms"]!,
    });
  }
  const flight = flightSentence.exec(detail)?.groups;
  const segments = flight?.["segments"]!.split("; ").map((segment) => segmentSentence.exec(segment)) ?? [];
  if (!flight || segments.some((segment) => !segment)) return { title: null, lines: [] };
  const ways = segments.map((segment) => {
    const [, number, from, to, date, time] = segment!;
    return { from: from!, to: to!, values: [`${from} – ${to}`, dateTime(`${isoOf(date!)}T${time}`), number!] };
  });
  const [out, back] = ways;
  const isReturn = ways.length === 2 && out!.from === back!.to;
  return {
    title: `${out!.from} – ${isReturn ? out!.to : ways.at(-1)!.to}`,
    lines: [
      ...(isReturn ? [{ kind: "time" as const, label: t`Outbound flight`, values: out!.values }, { kind: "time" as const, label: t`Return flight`, values: back!.values }]
        : [{ kind: "time" as const, label: t`Flight`, values: ways.flatMap(({ values }) => values) }]),
      ...fareLines(words, flight["terms"]!),
    ],
  };
}

const lengthOf = ({ locale }: Words, minutes: number): string => {
  const unit = (count: number, name: "day" | "hour" | "minute") => (count > 0 ? [new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "long" }).format(count)] : []);
  return [...unit(Math.floor(minutes / 1440), "day"), ...unit(Math.floor(minutes / 60) % 24, "hour"), ...unit(minutes % 60, "minute")].join(" ");
};

/** What to show for a booking, one detail to a line. */
export function describe(words: Words, facts: OfferFacts | null | undefined, detail = ""): Description {
  if (!facts) return describeSentence(words, detail);
  const { t, date, dateTime, money } = words;
  if (facts.product === "Experience") {
    const { title, option, startsAt, duration, participants, meetingPoint, terms } = facts;
    return {
      title,
      lines: [
        ...(option && option !== title ? [{ kind: "room" as const, label: t`Option`, values: [option] }] : []),
        { kind: "time", label: t`Starts`, values: [dateTime(startsAt)] }, ...(duration ? [{ kind: "time" as const, label: t`Duration`, values: [lengthOf(words, duration)] }] : []),
        { kind: "time", label: t`People`, values: participants.map(({ name, count }) => `${name}: ${words.number(count)}`) },
        ...(meetingPoint ? [{ kind: "terms" as const, label: t`Meeting point`, values: [meetingPoint] }] : []), { kind: "terms", label: t`Cancellation terms`, values: [terms] },
      ],
    };
  }
  const [first, ...rest] = facts.terms.split(/(?<=\.) /);
  if (facts.product === "Hotel") {
    const atProperty = rest.filter((sentence) => sentence.endsWith("payable at the property."));
    const saved = rest.filter((sentence) => sentence.endsWith("usual price."));
    const { stay } = facts;
    const perk = ({ name, isGuaranteed, rooms, value }: Perk) =>
      [name, ...rooms.map((room) => t`Room ${room}`), ...(isGuaranteed ? [] : [t`Not guaranteed`]), ...(value ? [t`Value: ${money(value.currency, value.amount)}`] : [])].join(" · ");
    const charge = ({ name, amount }: Charge) => `${name ?? t`Other charge`}: ${money(stay!.currency, amount)}`;
    const guests = ({ adults, childAges }: StayDetails["rooms"][number]) => [...(adults > 0 ? [t`Adults: ${adults}`] : []), ...(childAges.length > 0 ? [t`Ages of children: ${childAges.join(", ")}`] : [])];
    const rooms = !stay || stay.rooms.length < 2 ? [{ kind: "room" as const, label: t`Room`, values: [facts.room] }]
      : stay.rooms.map((room, index) => ({ kind: "room" as const, label: t`Room ${index + 1}`, values: [room.name, ...guests(room)] }));
    const going = stay?.rooms.length === 1 ? guests(stay.rooms[0]!) : [];
    return {
      title: facts.property,
      lines: [
        ...rooms, { kind: "time" as const, label: t`Check-in`, values: [date(facts.checkIn)] }, { kind: "time" as const, label: t`Check-out`, values: [date(facts.checkOut)] },
        ...(going.length > 0 ? [{ kind: "time" as const, label: t`Guests`, values: going }] : []),
        { kind: "terms" as const, label: t`Meals`, values: [phrase(words, first!)] },
        { kind: "terms" as const, label: t`Cancellation`, values: rest.filter((sentence) => !atProperty.includes(sentence) && !saved.includes(sentence) && !isPerksSentence(sentence)).map((sentence) => phrase(words, sentence)) },
        ...(atProperty.length > 0 ? [{ kind: "terms" as const, label: t`At the property`, values: [...atProperty.map((sentence) => phrase(words, sentence)), ...(stay?.atProperty ?? []).map(charge)] }] : []),
        ...(saved.length > 0 ? [{ kind: "terms" as const, label: t`Savings`, values: [...saved.map((sentence) => phrase(words, sentence)), ...(stay?.saving?.promotions ?? [])] }] : []),
        ...(stay?.perks?.length ? [{ kind: "terms" as const, label: t`Perks from the hotel`, values: stay.perks.map(perk) }] : []),
        ...(stay && stay.included.length > 0 ? [{ kind: "terms" as const, label: t`Included taxes and fees`, values: stay.included.map(charge) }] : []),
        ...addOnLines(words, addOnsOf(facts), stay?.currency),
        ...(stay && stay.notes.length > 0 ? [{ kind: "notes" as const, label: t`Notes from the hotel`, values: stay.notes }] : []),
      ],
    };
  }
  const [out] = facts.ways;
  const labels = facts.ways.length === 2 ? [t`Outbound flight`, t`Return flight`] : facts.ways.map(() => t`Flight`);
  return {
    title: `${facts.carrier}, ${out![0]!.origin} – ${out!.at(-1)!.destination}`,
    lines: [
      ...facts.ways.map((way, index) => {
        const [start, end] = [way[0]!, way.at(-1)!];
        const isSameDay = start.departure.slice(0, 10) === end.arrival.slice(0, 10);
        return {
          kind: "time" as const, label: labels[index]!,
          values: [
            [start.origin, ...way.map((segment) => segment.destination)].join(" – "),
            t`${dateTime(start.departure)} to ${isSameDay ? end.arrival.slice(11, 16) : dateTime(end.arrival)}`,
            way.map((segment) => segment.marketingCarrier + segment.flightNumber).join(", "),
          ],
        };
      }),
      ...fareLines(words, facts.terms),
      ...extraLines(words, facts.services ?? []),
    ],
  };
}
