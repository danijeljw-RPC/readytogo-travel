// Where a traveller is on which days, from what they booked. Dates are local ones, as on a ticket.

/** An airport on the way. The first has no arrival, and the last no departure. Times as the airline writes them. */
export interface Point { country: string | null; arrival: string | null; departure: string | null }
export interface Stay { country: string; from: string; to: string }
export interface Stop { place: string; from: string; to: string; /** A stopover that can go without. */ isOptional: boolean }

const dateOf = (time: string): string => time.slice(0, 10);
const later = (one: string, other: string): string => (one > other ? one : other);
const nights = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

type Event = { kind: "leave" | "land" | "checkIn" | "checkOut"; country: string; date: string; /** More than a stopover. */ isVisit: boolean };

/** Airports of one country that follow each other are one place. */
const byCountry = (way: readonly Point[]): Point[] => way.reduce<Point[]>((points, point) => {
  const last = points.at(-1);
  if (last && last.country !== null && last.country === point.country) points[points.length - 1] = { ...last, departure: point.departure };
  else points.push(point);
  return points;
}, []);

/** Flights in the order in which they happen, which is not that of their dates across the date line, with the hotels between them. */
function eventsOf(ways: readonly Point[][], stays: readonly Stay[]): Event[] {
  const flights = ways.flatMap((way): Event[] => {
    const [first, last] = [way[0]!, way.at(-1)!];
    const isVisit = first.country === last.country;
    return [
      ...(first.country ? [{ kind: "leave" as const, country: first.country, date: dateOf(first.departure!), isVisit }] : []),
      ...(last.country ? [{ kind: "land" as const, country: last.country, date: dateOf(last.arrival!), isVisit }] : []),
    ];
  });
  const hotels = stays.flatMap(({ country, from, to }) => {
    const arrives = flights.findLastIndex(({ date }) => date <= from) + 0.5;
    const leaves = flights.findIndex(({ date }) => date >= to);
    return [
      { kind: "checkIn" as const, country, date: from, isVisit: true, place: arrives },
      { kind: "checkOut" as const, country, date: to, isVisit: true, place: Math.max(arrives, (leaves < 0 ? flights.length : leaves) - 0.5) },
    ];
  });
  return [...flights.map((event, place) => ({ ...event, place })), ...hotels]
    .sort((a, b) => a.place - b.place || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || Number(a.kind === "checkIn") - Number(b.kind === "checkIn"));
}

/** The countries of a trip with their days, without the one that it starts from. Each visit is a stop of its own. */
export function stopsOf(booked: readonly (readonly Point[])[], stays: readonly Stay[], tripEnd: string | null): Stop[] {
  const flights = booked.filter((way) => way.length > 1).sort((a, b) => Date.parse(a[0]!.departure!) - Date.parse(b[0]!.departure!));
  // Also when that flight stays in the country.
  const home = flights[0]?.[0]!.country ?? null;
  // One inside a country goes nowhere new, but says that they are there.
  const ways = flights.map((way) => { const points = byCountry(way); return points.length > 1 ? points : [way[0]!, way.at(-1)!]; });
  const visits: (Stop & { hasStay: boolean })[] = [];
  let before: Event["kind"] | null = null;
  for (const { kind, country, date, isVisit } of eventsOf(ways, stays)) {
    const current = visits.at(-1);
    if (current?.place === country) {
      // They were away in between, and nobody knows for how long.
      current.to = later(current.to, date);
      current.hasStay ||= isVisit;
      if (kind === "leave" && !current.hasStay && nights(current.from, current.to) <= 1) current.isOptional = true;
    } else {
      // Without a flight between the two, the days until this one can be in either.
      const since = current && before !== "leave" && (kind === "leave" || kind === "checkOut") ? current.to : date;
      if (current && before !== "leave" && (kind === "leave" || kind === "checkIn")) current.to = later(current.to, date);
      visits.push({ place: country, from: since, to: date, isOptional: false, hasStay: isVisit });
    }
    before = kind;
  }
  const last = visits.at(-1);
  if (last && before === "land" && tripEnd) last.to = later(last.to, tripEnd);

  const transits = ways.flatMap((way) => way.slice(1, -1).flatMap(({ country, arrival, departure }): Stop[] => {
    if (!country) return [];
    const [from, to] = [dateOf(arrival!), later(dateOf(arrival!), dateOf(departure!))];
    const stayed = visits.filter((visit) => visit.place === country && visit.from <= to && visit.to >= from);
    if (stayed.length === 0) return [{ place: country, from, to, isOptional: true }];
    // A hotel for some of the nights. They are there on the other days too.
    const [first, last] = [stayed[0]!, stayed.at(-1)!];
    if (from < first.from) first.from = from;
    last.to = later(last.to, to);
    return [];
  }));
  return [...visits.map(({ hasStay: _, ...stop }) => stop), ...transits].filter(({ place }) => place !== home).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : 1));
}
