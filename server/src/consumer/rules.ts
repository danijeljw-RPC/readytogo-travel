export type Outcome<T> = { ok: true; value: T } | { ok: false; code: string };
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = (code: string): Outcome<never> => ({ ok: false, code });

/** The languages the app is written in, each named in itself. The first is the default. */
export const locales = [
  { code: "en-AU", displayName: "English (Australia)" },
  { code: "zh-Hans", displayName: "简体中文" },
  { code: "ar", displayName: "العربية" },
  { code: "vi", displayName: "Tiếng Việt" },
  { code: "es", displayName: "Español" },
  { code: "pt-BR", displayName: "Português (Brasil)" },
  { code: "it", displayName: "Italiano" },
  { code: "de", displayName: "Deutsch" },
];

export const normaliseLocale = (locale: string): Outcome<string> => {
  const match = locales.find(({ code }) => code.toLowerCase() === locale.toLowerCase());
  return match ? ok(match.code) : fail("unsupported_locale");
};

export const checkNewCustomer = (locale: string, adultConfirmed: boolean): Outcome<string> =>
  adultConfirmed ? normaliseLocale(locale) : fail("adult_confirmation_required");

const optional = (value: string | null | undefined): string | null => value?.trim() || null;

export interface SavedContact { givenName: string | null; familyName: string | null; phoneCountryCode: string | null; phoneNumber: string | null }

/** Any part may be left out, so checkout asks only for what is missing. */
export const checkContact = (input: SavedContact): Outcome<SavedContact> => {
  const contact = {
    givenName: optional(input.givenName), familyName: optional(input.familyName),
    phoneCountryCode: optional(input.phoneCountryCode), phoneNumber: optional(input.phoneNumber),
  };
  const isName = (name: string | null) => name === null || name.length <= 100;
  const isValid = isName(contact.givenName) && isName(contact.familyName)
    && /^\d{1,3}$/.test(contact.phoneCountryCode ?? "1") && /^\d{5,14}$/.test(contact.phoneNumber ?? "00000");
  return isValid ? ok(contact) : fail("contact_invalid");
};

export interface TripInput {
  title: string;
  primaryDestination?: string | null | undefined;
  startDate?: string | null | undefined;
  endDate?: string | null | undefined;
}

export const checkTrip = (input: TripInput) => {
  const title = input.title.trim();
  if (!title || title.length > 120) return fail("invalid_trip_title");
  const primaryDestination = optional(input.primaryDestination);
  if (primaryDestination && primaryDestination.length > 160) return fail("invalid_trip_destination");
  const startDate = input.startDate ?? null;
  const endDate = input.endDate ?? null;
  // ISO dates sort in date order.
  if (startDate && endDate && endDate < startDate) return fail("invalid_trip_dates");
  return ok({ title, primaryDestination, startDate, endDate });
};

export interface TravellerInput {
  givenName: string;
  familyName: string;
  relationshipLabel?: string | null | undefined;
  isMinor: boolean;
  guardianAuthorityConfirmed: boolean;
}

export const checkTraveller = (input: TravellerInput) => {
  const givenName = input.givenName.trim();
  const familyName = input.familyName.trim();
  if (!givenName || givenName.length > 100 || !familyName || familyName.length > 100) {
    return fail("invalid_traveller_name");
  }
  const relationshipLabel = optional(input.relationshipLabel);
  if (relationshipLabel && relationshipLabel.length > 60) return fail("invalid_relationship_label");
  if (input.isMinor && !input.guardianAuthorityConfirmed) return fail("guardian_authority_required");
  return ok({ givenName, familyName, relationshipLabel, isMinor: input.isMinor });
};
