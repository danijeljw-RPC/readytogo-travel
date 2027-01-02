import { z } from "zod";
import { occupanciesOf } from "../search/occupancy.ts";
import type { IssuedOffer, OfferParty } from "../search/offers.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { type Checkout, currentRevision } from "./checkout.ts";
import { checkDocument, documentBody, type TravelDocument } from "./documents.ts";
import { answerBody, type ExperienceParty, makeExperienceParty } from "./experience-party.ts";
import { allocateRooms } from "./rooms.ts";
import { choiceBody } from "../loyalty/memberships.ts";

export const paymentBody = z.strictObject({
  contact: z.strictObject({
    givenName: z.string(), familyName: z.string(), email: z.string(), phoneCountryCode: z.string(), phoneNumber: z.string(),
  }).nullish(),
  passengers: z.array(z.strictObject({
    travellerId: z.guid().toLowerCase(), dateOfBirth: z.iso.date(), gender: z.string(), nationality: z.string(), title: z.string().nullish(),
    document: documentBody.nullish(),
  })).nullish(),
  /** The loyalty programme that each traveller chose for this booking alone. */
  memberships: z.array(choiceBody).max(50).nullish(),
  /** What the organiser of an experience wants to know. */
  answers: z.array(answerBody).max(500).nullish(),
  returnTo: z.string().nullish(),
});
export type PaymentRequest = z.output<typeof paymentBody>;

export interface Contact { givenName: string; familyName: string; email: string; phoneCountryCode: string; phoneNumber: string }
export interface Passenger {
  /** Missing on what was kept before seats and bags could be chosen. */
  travellerId?: string;
  givenName: string; familyName: string; dateOfBirth: string; gender: string; nationality: string; title: string | null;
  /** Only on its way to the supplier. Missing on what is kept. */
  document?: TravelDocument | null;
  /** Likewise, and only with what the supplier passes on to the airline. */
  membership?: { code: string; number: string };
}
/**
 * Details suppliers need for one booking only. Never stored on the checkout, logged or kept in
 * idempotency records. Passengers carry identity details and are only filled in for flights.
 */
export interface Party {
  /** Who books and pays. They need not travel. */
  contact: Contact;
  passengers: Passenger[];
  /** Whose name the hotel gets, for each room in order. Empty for flights. */
  rooms: { givenName: string; familyName: string }[];
  /** Only on its way to the supplier. Missing on what is kept, and for anything else. */
  experience?: ExperienceParty;
}
/** What was kept for payments opened before customers said who sleeps in which room. Their stays are still booked as they were then. */
export type KeptParty = Party | (Omit<Party, "rooms"> & { guests: { givenName: string; familyName: string; isMinor: boolean }[] });
export function leadsOf(party: KeptParty, offer: OfferParty): Party["rooms"] {
  if ("rooms" in party) return party.rooms;
  const adults = party.guests.filter(({ isMinor }) => !isMinor);
  return occupanciesOf(offer).map((_, room) => adults[room % adults.length]!);
}

/** What may be kept until the booking is made. */
export const withoutDocuments = ({ experience: _, ...party }: Party): Party => ({ ...party, passengers: party.passengers.map(({ document: _, membership: __, ...passenger }) => passenger) });

export type PassengerType = "adult" | "child" | "infant";

/** Age is counted on the day of travel, as airlines do. Someone born on 29 February ages on 28 February. */
export function passengerTypeOn(dateOfBirth: string, date: string): PassengerType {
  const [year, month, day] = dateOfBirth.split("-").map(Number) as [number, number, number];
  const travelYear = Number(date.slice(0, 4));
  const lastDay = new Date(Date.UTC(travelYear, month, 0)).getUTCDate();
  const birthday = `${date.slice(0, 4)}-${dateOfBirth.slice(5, 7)}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
  const age = travelYear - year - (birthday > date ? 1 : 0);
  return age < 2 ? "infant" : age < 12 ? "child" : "adult";
}

const isName = (value: string) => value.trim().length >= 1 && value.trim().length <= 100;
const isEmail = (value: string) => value.length <= 254 && z.email().safeParse(value).success;

/**
 * Checks the details a supplier needs before a payment session starts, so mistakes are reported
 * while the customer can still fix them. Names always come from the accepted checkout.
 */
export function createParty(
  checkout: Checkout, offer: IssuedOffer, request: PaymentRequest, today: string,
): { ok: true; party: Party } | { ok: false; code: string } {
  const fail = (code: string) => ({ ok: false as const, code });
  if (!request.contact) return fail("booking_contact_required");
  const contact: Contact = {
    ...request.contact, givenName: request.contact.givenName.trim(), familyName: request.contact.familyName.trim(), email: request.contact.email.trim(),
  };
  if (!isName(contact.givenName) || !isName(contact.familyName) || !isEmail(contact.email)
    || !/^\d{1,3}$/.test(contact.phoneCountryCode) || !/^\d{5,14}$/.test(contact.phoneNumber)) {
    return fail("booking_contact_invalid");
  }
  const travellers = checkout.travellers.filter((traveller) => traveller.offerId === offer.offerId);
  const { adults, childAges, infants } = offer.party;
  if (offer.product === "Hotel") {
    // Hotels do not need birth dates, so none are asked for.
    const placed = allocateRooms(offer.party, travellers);
    if (!placed.ok) return fail(placed.code);
    const leads = placed.guests.filter(({ isLead }) => isLead).sort((a, b) => a.roomNumber! - b.roomNumber!);
    return { ok: true, party: { contact, passengers: [], rooms: leads.map(({ givenName, familyName }) => ({ givenName, familyName })) } };
  }

  if (offer.product === "Experience") {
    // What was asked when the customer accepted, or what is asked by now.
    const asked = currentRevision(checkout).components.find((component) => component.offerId === offer.offerId)?.facts;
    if (asked?.product !== "Experience") return fail("experience_answers_invalid");
    const made = makeExperienceParty(asked, travellers, request.answers ?? []);
    return made.ok ? { ok: true, party: { contact, passengers: [], rooms: [], experience: made.party } } : made;
  }

  const supplied = request.passengers ?? [];
  if (supplied.length === 0) return fail("passenger_details_required");
  const oldest = `${Number(today.slice(0, 4)) - 120}${today.slice(4)}`;
  const passengers = supplied.flatMap((details): Passenger[] => {
    const traveller = travellers.find((item) => item.travellerId === details.travellerId);
    const gender = details.gender.toUpperCase();
    const title = details.title?.toLowerCase() ?? null;
    const valid = details.dateOfBirth <= today && details.dateOfBirth > oldest && /^[MFX]$/.test(gender)
      && /^[a-z]{2}$/i.test(details.nationality) && (title === null || ["mr", "ms", "mrs", "miss", "dr"].includes(title));
    return traveller && valid ? [{
      travellerId: traveller.travellerId, givenName: traveller.givenName, familyName: traveller.familyName, dateOfBirth: details.dateOfBirth, gender,
      nationality: details.nationality.toUpperCase(), title,
    }] : [];
  });
  if (passengers.length !== supplied.length || supplied.length !== travellers.length
    || new Set(supplied.map((details) => details.travellerId)).size !== supplied.length) {
    return fail("passenger_details_invalid");
  }
  // Duffel accepts only M and F. Say so now: after payment it would mean a refund.
  if (offer.provider === DUFFEL && passengers.some((passenger) => passenger.gender === "X")) return fail("passenger_gender_unsupported");
  const count = (type: PassengerType) => passengers.filter((passenger) => passengerTypeOn(passenger.dateOfBirth, offer.travelDate) === type).length;
  if (count("adult") !== adults || count("child") !== childAges.length || count("infant") !== infants) return fail("traveller_party_mismatch");

  // What the customer saw when they accepted. If the airline asks for something else by now, they accept again first.
  const facts = currentRevision(checkout).components.find((component) => component.offerId === offer.offerId)?.facts;
  const rules = facts?.product === "Flight" ? facts.passengers ?? null : null;
  const lastDay = facts?.product === "Flight" ? facts.ways.at(-1)!.at(-1)!.departure.slice(0, 10) : offer.travelDate;
  const documents = new Set<string>();
  for (const [index, passenger] of passengers.entries()) {
    const checked = checkDocument(rules, supplied[index]!, lastDay);
    if (!checked.ok) return fail(checked.code);
    passenger.document = checked.document;
    if (!checked.document) continue;
    const { type, number, issuingCountry } = checked.document;
    const name = [type, issuingCountry, number].join(" ");
    // A document belongs to one person.
    if (documents.has(name)) return fail("travel_document_invalid");
    documents.add(name);
  }
  return { ok: true, party: { contact, passengers, rooms: [] } };
}
