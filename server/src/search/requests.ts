import { z } from "zod";
import { Problem } from "../lib/problem.ts";

export const hotelSearchBody = z.strictObject({
  destination: z.string(),
  checkIn: z.iso.date(),
  checkOut: z.iso.date(),
  adults: z.int(),
  childAges: z.array(z.int()),
  rooms: z.int(),
  requestedCurrency: z.string(),
  pointOfSale: z.string(),
  destinationId: z.string().nullish(),
});
export type HotelSearch = z.output<typeof hotelSearchBody>;

export const flightSearchBody = z.strictObject({
  legs: z.array(z.strictObject({ origin: z.string(), destination: z.string(), departureDate: z.iso.date() })),
  adults: z.int(),
  children: z.int(),
  infants: z.int(),
  cabinClass: z.string(),
  requestedCurrency: z.string(),
  pointOfSale: z.string(),
});
const cabins = ["Economy", "PremiumEconomy", "Business", "First"] as const;
export type CabinClass = (typeof cabins)[number];
export type FlightSearch = Omit<z.output<typeof flightSearchBody>, "cabinClass"> & { cabinClass: CabinClass };

const invalid = (code: string) => new Problem(400, code, "The search request is invalid.");
const within = (value: number, low: number, high: number) => value >= low && value <= high;
export const isCurrency = (value: string) => /^[A-Z]{3}$/.test(value);
export const isCountry = (value: string) => /^[A-Z]{2}$/.test(value);

const checkMarket = (search: { requestedCurrency: string; pointOfSale: string }) => {
  if (!isCurrency(search.requestedCurrency)) throw invalid("invalid_currency");
  if (!isCountry(search.pointOfSale)) throw invalid("invalid_point_of_sale");
};

export function checkHotelSearch(search: HotelSearch): HotelSearch {
  const destination = search.destination.trim();
  if (search.destinationId != null && !within(search.destinationId.length, 1, 512)) throw invalid("invalid_destination");
  if (!within(destination.length, 1, 120)) throw invalid("invalid_destination");
  if (search.checkOut <= search.checkIn) throw invalid("invalid_stay_dates");
  if (!within(search.adults, 1, 16) || !within(search.rooms, 1, 8) || search.childAges.length > 8
    || search.childAges.some((age) => !within(age, 0, 17))) {
    throw invalid("invalid_occupancy");
  }
  checkMarket(search);
  return { ...search, destination };
}

export function checkFlightSearch(search: z.output<typeof flightSearchBody>): FlightSearch {
  const cabinClass = cabins.find((cabin) => cabin.toLowerCase() === search.cabinClass.toLowerCase());
  if (!cabinClass) throw invalid("invalid_cabin_class");
  if (!within(search.legs.length, 1, 4)) throw invalid("invalid_flight_legs");
  if (search.legs.some((leg) => !/^[A-Z]{3}$/.test(leg.origin) || !/^[A-Z]{3}$/.test(leg.destination))) {
    throw invalid("invalid_airport_code");
  }
  if (search.legs.some((leg) => leg.origin === leg.destination)) throw invalid("invalid_flight_legs");
  if (!within(search.adults, 1, 9) || !within(search.children, 0, 8) || !within(search.infants, 0, 8)
    || search.infants > search.adults || search.adults + search.children + search.infants > 9) {
    throw invalid("invalid_passengers");
  }
  checkMarket(search);
  return { ...search, cabinClass };
}
