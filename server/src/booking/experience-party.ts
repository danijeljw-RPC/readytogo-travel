import { z } from "zod";
import type { ExperienceFacts } from "../search/facts.ts";

// Who of a party has which ticket of an experience, and what the supplier wants to know about them.

export const answerBody = z.strictObject({ questionId: z.string().min(1).max(200), /** Null for a question about the whole booking. */ travellerId: z.guid().toLowerCase().nullish(), value: z.string().max(2000) });
export type Answer = z.output<typeof answerBody>;

/** Only on its way to the supplier. People are in the order in which their tickets are listed. */
export interface ExperienceParty { people: string[]; answers: { questionId: string; person: number | null; value: string }[] }

interface Person { travellerId: string; isMinor: boolean; ageAtTravel: number | null }
type Ticket = ExperienceFacts["participants"][number];
const fits = ({ minAge, maxAge }: Ticket, { isMinor, ageAtTravel: age }: Person): boolean => age !== null ? age >= (minAge ?? 0) && age <= (maxAge ?? 150)
  // An adult's age may stay unsaid while there is a ticket for some adult.
  : isMinor ? minAge === null && maxAge === null : maxAge === null || maxAge >= 18;

/** The travellers in the order of the tickets, each with one that is for their age. Null when they are not exactly the people that the price is for. */
export function seatPeople(tickets: readonly Ticket[], people: readonly Person[]): string[] | null {
  const places = tickets.flatMap((ticket) => Array.from({ length: ticket.count }, () => ticket));
  if (places.length !== people.length) return null;
  const holder: (number | null)[] = places.map(() => null);
  const seat = (person: number, tried: Set<number>): boolean => places.some((ticket, place) => {
    if (tried.has(place) || !fits(ticket, people[person]!)) return false;
    tried.add(place);
    if (holder[place] !== null && !seat(holder[place]!, tried)) return false;
    holder[place] = person;
    return true;
  });
  return people.every((_, person) => seat(person, new Set())) ? holder.map((person) => people[person!]!.travellerId) : null;
}

const isFine = ({ kind, maxLength, choices }: ExperienceFacts["questions"][number], value: string): boolean => kind === "select" ? choices.some((choice) => choice.value === value)
  : kind === "date" ? z.iso.date().safeParse(value).success : maxLength === null || value.length <= maxLength;

export function makeExperienceParty(facts: ExperienceFacts, travellers: readonly Person[], given: readonly Answer[]): { ok: true; party: ExperienceParty } | { ok: false; code: string } {
  const people = seatPeople(facts.participants, travellers);
  if (!people) return { ok: false, code: "traveller_party_mismatch" };
  const answers: ExperienceParty["answers"] = [];
  const left = new Map(given.map((answer) => [JSON.stringify([answer.questionId, answer.travellerId ?? null]), answer.value.trim()]));
  if (left.size !== given.length) return { ok: false, code: "experience_answers_invalid" };
  for (const question of facts.questions) {
    for (const [person, travellerId] of question.scope === "booking" ? [[null, null] as const] : people.map((id, index) => [index, id] as const)) {
      const key = JSON.stringify([question.questionId, travellerId]);
      const value = left.get(key) ?? "";
      left.delete(key);
      if (value ? !isFine(question, value) : question.isRequired) return { ok: false, code: "experience_answers_invalid" };
      if (value) answers.push({ questionId: question.questionId, person, value });
    }
  }
  return left.size > 0 ? { ok: false, code: "experience_answers_invalid" } : { ok: true, party: { people, answers } };
}
