import { Problem } from "../lib/problem.ts";
import { english } from "../lib/words.ts";
import { SupplierError } from "../suppliers/http.ts";
import { LITEAPI, type LiteApiClient } from "../suppliers/liteapi.ts";
import type { Environment } from "./capabilities.ts";
import type { ExperienceFacts } from "./facts.ts";
import { checkParticipants, type ExperienceFile, type ExperienceOption, type ExperienceSlot, type ExperienceTimesRequest, findTimes, readExperience } from "./experiences.ts";
import { type IssuedOffer, limitDetail, newOfferId } from "./offers.ts";

// A time slot of an experience as something that can be bought.

const standsForMs = 30 * 60_000;
/** A title may be long, and the sentence about an offer must still have its start and its conditions. */
const short = (name: string): string => (name.length <= 100 ? name : `${name.slice(0, 99)}…`);

export interface ExperienceContext { environment: Environment; pointOfSale: string; locale: string; now: Date }

/** Null while it cannot be bought: it is sold out, or the supplier says nothing about cancelling. */
export function experienceOffer({ page, country }: ExperienceFile, asked: ExperienceTimesRequest, option: ExperienceOption, slot: ExperienceSlot, { environment, pointOfSale, locale, now }: ExperienceContext): IssuedOffer | null {
  const { cancellation: terms } = page;
  if (!slot.price || !terms) return null;
  const facts: ExperienceFacts = {
    product: "Experience", experienceId: page.experienceId, optionId: option.optionId, title: page.title, option: option.title, startsAt: slot.startsAt, startsAtZoned: slot.startsAtZoned, country,
    duration: option.duration ?? (page.duration?.min === page.duration?.max ? page.duration?.max ?? null : null), meetingPoint: option.meetingPoint ?? (page.meetingPoint.join(" ") || null),
    participants: asked.participants.map(({ category, count }) => {
      const { name, minAge, maxAge } = page.categories.find((one) => one.category === category)!;
      return { category, name, count, minAge, maxAge };
    }),
    questions: option.questions, terms, locale,
  };
  const names = [...new Set([short(page.title), short(option.title)].filter(Boolean))];
  return {
    offerId: newOfferId(), provider: LITEAPI, environment, pointOfSale, product: "Experience", supplierOfferId: `${page.experienceId}:${option.optionId}:${slot.startsAt}`,
    productDetail: limitDetail(`${names.join(", ")}, ${english.dateTime(slot.startsAt)}. ${terms}`), facts, total: slot.price.amount, currency: slot.price.currency, breakdown: null, terms, carrierCode: null,
    party: { adults: asked.participants.reduce((sum, { count }) => sum + count, 0), childAges: [], infants: 0, rooms: 1 },
    travelDate: slot.startsAt.slice(0, 10), issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + standsForMs).toISOString(),
  };
}

/** The offer as the supplier describes and prices it now. Without an answer it throws, also when the time is sold out. */
export async function verifyExperience(client: LiteApiClient, offer: IssuedOffer, now: Date): Promise<IssuedOffer> {
  const gone = (code: string) => new SupplierError(LITEAPI, "experience check", "Conflict", null, code);
  const { facts } = offer;
  if (facts?.product !== "Experience") throw gone("no_experience");
  const { experienceId, optionId, startsAt, locale } = facts;
  const asked = { date: startsAt.slice(0, 10), participants: facts.participants.map(({ category, count }) => ({ category, count })), requestedCurrency: offer.currency, pointOfSale: offer.pointOfSale };
  const file = await readExperience(client, experienceId, offer.currency, locale, now).catch((error: unknown) => {
    throw error instanceof Problem ? gone("experience_gone") : error;
  });
  if (checkParticipants(file.page, asked.participants)) throw gone("participants_refused");
  const option = (await findTimes(client, experienceId, file, asked, locale, now)).find((one) => one.optionId === optionId);
  const slot = option?.slots.find((one) => one.startsAt === startsAt);
  const found = option && slot && experienceOffer(file, asked, option, slot, { environment: offer.environment, pointOfSale: offer.pointOfSale, locale, now });
  if (!found) throw gone("slot_sold_out");
  return { ...found, offerId: offer.offerId, issuedAt: offer.issuedAt, expiresAt: offer.expiresAt };
}
