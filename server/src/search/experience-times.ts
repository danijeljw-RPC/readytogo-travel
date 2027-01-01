import { withOffset } from "../lib/dates.ts";

// Nuitée gives the start of an experience as it is on a clock there, without saying in which time zone. Its country narrows that down.

/** The clocks that are furthest ahead and behind anywhere. */
const everywhere = ["Pacific/Kiritimati", "Etc/GMT+12"];

function zonesIn(country: string | null): string[] {
  if (!country || !/^[A-Z]{2}$/.test(country)) return everywhere;
  const place = new Intl.Locale("und", { region: country }) as Intl.Locale & { getTimeZones?: () => string[] | undefined; timeZones?: string[] };
  const zones = place.getTimeZones?.() ?? place.timeZones ?? [];
  return zones.length > 0 ? zones : everywhere;
}

/** The first and the last moment at which it can be this time there. They are the same where the country has one time. */
export function momentsOf(localTime: string, country: string | null): { earliest: Date; latest: Date } {
  const moments = zonesIn(country).flatMap((zone) => {
    const written = withOffset(localTime, zone);
    return written ? [Date.parse(written)] : [];
  });
  return { earliest: new Date(Math.min(...moments)), latest: new Date(Math.max(...moments)) };
}

/** The time there with its offset from UTC, or null when the country does not tell. */
export function zonedStart(localTime: string, country: string | null): string | null {
  const written = new Set(zonesIn(country).map((zone) => withOffset(localTime, zone)));
  return written.size === 1 ? [...written][0]! : null;
}

/** The first day that it still is somewhere. */
export const earliestToday = (now: Date): string => new Date(now.getTime() - 12 * 3_600_000).toISOString().slice(0, 10);
