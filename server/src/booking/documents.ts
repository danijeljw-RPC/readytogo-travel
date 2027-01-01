import { z } from "zod";
import { isCountry } from "../consumer/countries.ts";
import type { PassengerRules } from "../search/facts.ts";

/** A passport or identity card, for one booking only. It is sent to the airline's supplier once and never kept, not even encrypted. */
export interface TravelDocument { type: "passport" | "id"; number: string; issuingCountry: string; /** A day. */ expiresOn: string }
export const documentBody = z.strictObject({ type: z.string(), number: z.string(), issuingCountry: z.string(), expiresOn: z.iso.date() });

/** Checks one passenger against what the airline asks for, on the day of the last flight. What it does not need is left out. */
export function checkDocument(
  rules: PassengerRules | null, { nationality, document }: { nationality: string; document?: z.output<typeof documentBody> | null | undefined }, lastDay: string,
): { ok: true; document: TravelDocument | null } | { ok: false; code: string } {
  const fail = (code: string) => ({ ok: false as const, code });
  if (rules?.nationalities && !rules.nationalities.includes(nationality.toUpperCase())) return fail("passenger_nationality_not_accepted");
  if (!rules || rules.document === "NotNeeded") return { ok: true, document: null };
  if (!document) return rules.document === "Required" ? fail("travel_document_required") : { ok: true, document: null };
  const type = rules.documentTypes.find((accepted) => accepted === document.type);
  if (!type) return fail("travel_document_type_not_accepted");
  const number = document.number.replace(/[\s-]/g, "").toUpperCase();
  const issuingCountry = document.issuingCountry.toUpperCase();
  if (!/^[A-Z0-9]{5,20}$/.test(number) || !isCountry(issuingCountry)) return fail("travel_document_invalid");
  return document.expiresOn < lastDay ? fail("travel_document_expired") : { ok: true, document: { type, number, issuingCountry, expiresOn: document.expiresOn } };
}
