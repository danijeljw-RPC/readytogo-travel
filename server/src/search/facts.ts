import { day, isoOf, localDetail, type Words } from "../lib/words.ts";
import type { FlightSegment } from "./flights.ts";

/** What was chosen, as separate details. The conditions are the same English ones the customer accepts. */
export type OfferFacts =
  | { product: "Hotel"; property: string; room: string; checkIn: string; checkOut: string; terms: string; timeZone?: string | null }
  | { product: "Flight"; carrier: string; ways: FlightSegment[][]; terms: string; /** Missing until the supplier has been asked, and for one that is not. */ passengers?: PassengerRules; /** Seats and bags that the price includes. */ services?: SelectedService[] };

/** A seat or bag for one traveller, by the supplier's own ID, which customers never see. */
export interface SelectedService { travellerId: string; serviceId: string; quantity: number }

/** What the airline needs to know about the people who fly. */
export interface PassengerRules {
  /** "Optional" when the supplier does not know, so that the airline may still refuse a booking without one. */
  document: "Required" | "Optional" | "NotNeeded";
  documentTypes: ("passport" | "id")[];
  /** The only nationalities that may book, or null for any. */
  nationalities: string[] | null;
}

/** Which details belong together: the room, when it happens, and the conditions. */
export interface Line { kind: "room" | "time" | "terms"; label: string; values: string[] }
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

/** What to show for a booking, one detail to a line. */
export function describe(words: Words, facts: OfferFacts | null | undefined, detail = ""): Description {
  if (!facts) return describeSentence(words, detail);
  const { t, date, dateTime } = words;
  const [first, ...rest] = facts.terms.split(/(?<=\.) /);
  if (facts.product === "Hotel") {
    const atProperty = rest.filter((sentence) => sentence.endsWith("payable at the property."));
    return {
      title: facts.property,
      lines: [
        { kind: "room" as const, label: t`Room`, values: [facts.room] }, { kind: "time" as const, label: t`Check-in`, values: [date(facts.checkIn)] }, { kind: "time" as const, label: t`Check-out`, values: [date(facts.checkOut)] },
        { kind: "terms" as const, label: t`Meals`, values: [phrase(words, first!)] },
        { kind: "terms" as const, label: t`Cancellation`, values: rest.filter((sentence) => !atProperty.includes(sentence)).map((sentence) => phrase(words, sentence)) },
        ...(atProperty.length > 0 ? [{ kind: "terms" as const, label: t`At the property`, values: atProperty.map((sentence) => phrase(words, sentence)) }] : []),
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
    ],
  };
}
