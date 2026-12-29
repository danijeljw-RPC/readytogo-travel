import { localDetail, type Words } from "../lib/words.ts";
import type { FlightSegment } from "./flights.ts";

/** What was chosen, as separate details. The conditions are the same English ones the customer accepts. */
export type OfferFacts =
  | { product: "Hotel"; property: string; room: string; checkIn: string; checkOut: string; terms: string }
  | { product: "Flight"; carrier: string; ways: FlightSegment[][]; terms: string };

export interface Line { label: string; values: string[] }
export interface Description { title: string | null; lines: Line[] }

/** One condition from its sentence, in the customer's language and without the full stop. */
const phrase = (words: Words, sentence: string) => localDetail(words, sentence).replace(/[.。]$/, "");

/** What to show for a booking, one detail to a line. */
export function describe(words: Words, facts: OfferFacts | null | undefined): Description {
  if (!facts) return { title: null, lines: [] };
  const { t, date, dateTime } = words;
  const [first, ...rest] = facts.terms.split(/(?<=\.) /);
  if (facts.product === "Hotel") {
    const atProperty = rest.filter((sentence) => sentence.endsWith("payable at the property."));
    return {
      title: facts.property,
      lines: [
        { label: t`Room`, values: [facts.room] }, { label: t`Check-in`, values: [date(facts.checkIn)] }, { label: t`Check-out`, values: [date(facts.checkOut)] },
        { label: t`Meals`, values: [phrase(words, first!)] },
        { label: t`Cancellation`, values: rest.filter((sentence) => !atProperty.includes(sentence)).map((sentence) => phrase(words, sentence)) },
        ...(atProperty.length > 0 ? [{ label: t`At the property`, values: atProperty.map((sentence) => phrase(words, sentence)) }] : []),
      ],
    };
  }
  const [baggage, ...conditions] = rest;
  const [out, back] = facts.ways;
  const labels = back ? [t`Outbound flight`, t`Return flight`] : [t`Flight`];
  return {
    title: `${facts.carrier}, ${out![0]!.origin} – ${out!.at(-1)!.destination}`,
    lines: [
      ...facts.ways.map((way, index) => {
        const [start, end] = [way[0]!, way.at(-1)!];
        const isSameDay = start.departure.slice(0, 10) === end.arrival.slice(0, 10);
        return {
          label: labels[index]!,
          values: [
            [start.origin, ...way.map((segment) => segment.destination)].join(" – "),
            t`${dateTime(start.departure)} to ${isSameDay ? end.arrival.slice(11, 16) : dateTime(end.arrival)}`,
            way.map((segment) => segment.marketingCarrier + segment.flightNumber).join(", "),
          ],
        };
      }),
      { label: t`Fare`, values: [phrase(words, first!)] }, { label: t`Baggage`, values: [phrase(words, baggage!)] },
      { label: t`Conditions`, values: conditions.map((sentence) => phrase(words, sentence)) },
    ],
  };
}
