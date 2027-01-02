import { toCents } from "../lib/money.ts";
import { type Checkout, currentRevision } from "./checkout.ts";
import { areSamePeople } from "./names.ts";
import type { Prebook } from "./prebooks.ts";
import type { BookingSegment, Execution } from "./suppliers.ts";

type Leg = Pick<BookingSegment, "marketingCarrier" | "flightNumber" | "origin" | "destination" | "scheduledDeparture">;
/** Suppliers leave out the zeros of a flight number. */
const legOf = ({ marketingCarrier, flightNumber, origin, destination, scheduledDeparture }: Leg) =>
  [scheduledDeparture.slice(0, 10), marketingCarrier, flightNumber.replace(/^0+/, ""), origin, destination].join(" ");
const isSame = (ours: string[], theirs: string[]) => JSON.stringify(ours.toSorted()) === JSON.stringify(theirs.toSorted());

/**
 * Whether what the supplier shows is the booking we asked for. Our own reference tells, if it is repeated, and so does what was held for it. Without it, the travellers and
 * flights have to be there and all the same, and so does the total if there is one. Null when what is shown does not tell.
 */
export function isOurs(checkout: Checkout, componentId: string, reference: string, prebook: Prebook, found: Execution): boolean | null {
  if (found.clientReference !== undefined) return found.clientReference === reference;
  if (found.prebookId !== undefined) return found.prebookId === prebook.supplierPrebookId;
  const { offerId } = checkout.components.find(({ id }) => id === componentId)!;
  const facts = currentRevision(checkout).components.find((item) => item.offerId === offerId)?.facts;
  const { state, travellers } = found;
  if (facts?.product !== "Flight" || !state?.flightSegments.length || !travellers?.length) return null;
  const legs = facts.ways.flat().map((leg) => legOf({ ...leg, scheduledDeparture: leg.departure }));
  const people = checkout.travellers.filter((traveller) => traveller.offerId === offerId);
  if (travellers.some((traveller) => ![traveller.givenName, traveller.familyName].every((name) => /\p{L}/u.test(name))) || state.flightSegments.some(({ flightNumber }) => !flightNumber)) return null;
  const isSamePrice = (state.total === null || toCents(state.total) === toCents(prebook.amount)) && (state.currency === null || state.currency === prebook.currency);
  return isSamePrice && isSame(legs, state.flightSegments.map(legOf)) && areSamePeople(people, travellers);
}
