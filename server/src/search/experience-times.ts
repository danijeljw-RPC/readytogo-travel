import { localTime as timeAt, withOffset } from "../lib/dates.ts";

// Nuitée gives the start of an experience as it is on a clock there, without saying in which time zone. Its country narrows that down.

/** The clocks that are furthest ahead and behind anywhere. */
const everywhere = ["Pacific/Kiritimati", "Etc/GMT+12"];

function zonesIn(country: string | null): string[] {
  if (!country || !/^[A-Z]{2}$/.test(country)) return everywhere;
  const place = new Intl.Locale("und", { region: country }) as Intl.Locale & { getTimeZones?: () => string[] | undefined; timeZones?: string[] };
  const zones = place.getTimeZones?.() ?? place.timeZones ?? [];
  return zones.length > 0 ? zones : everywhere;
}

/** When clocks in a zone show this time. That is twice in the hour that is repeated when summer time ends. */
function momentsIn(zone: string, localTime: string): number[] {
  const written = withOffset(localTime, zone);
  if (!written) return [];
  const wall = Date.parse(`${localTime}Z`);
  // With the offset of the day before and of the day after, where that gives this very time.
  const others = [-24, 24].map((hours) => {
    const near = new Date(wall + hours * 3_600_000);
    return wall - (Date.parse(`${timeAt(near, zone)}Z`) - near.getTime());
  });
  return [Date.parse(written), ...others.filter((moment) => timeAt(new Date(moment), zone) === localTime)];
}

/** The first and the last moment at which it can be this time there. They are the same where the country has one time. */
export function momentsOf(localTime: string, country: string | null): { earliest: Date; latest: Date } {
  const moments = zonesIn(country).flatMap((zone) => momentsIn(zone, localTime));
  return { earliest: new Date(Math.min(...moments)), latest: new Date(Math.max(...moments)) };
}

/** The time there with its offset from UTC, or null when the country or the clock does not tell. */
export function zonedStart(localTime: string, country: string | null): string | null {
  const { earliest, latest } = momentsOf(localTime, country);
  return earliest.getTime() === latest.getTime() ? withOffset(localTime, zonesIn(country)[0]!) : null;
}

/** The first day that it still is somewhere. */
export const earliestToday = (now: Date): string => new Date(now.getTime() - 12 * 3_600_000).toISOString().slice(0, 10);
