const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Whether it is a day of the calendar in this millennium, such as "2027-02-11". */
export const isDate = (value: string): boolean =>
  /^2\d{3}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

/** The furthest that any calendar is. Staff are ahead of UTC, so for them it can be tomorrow already. */
export const latestDay = (now: Date): string => new Date(now.getTime() + 14 * 60 * 60_000).toISOString().slice(0, 10);

/** "2027-02-11" becomes "11 Feb 2027". */
export const formatDate = (isoDate: string): string =>
  `${Number(isoDate.slice(8, 10))} ${months[Number(isoDate.slice(5, 7)) - 1]} ${isoDate.slice(0, 4)}`;

/** "2027-02-11T21:45:00…" becomes "11 Feb 2027 21:45". */
export const formatDateTime = (iso: string): string => `${formatDate(iso)} ${iso.slice(11, 16)}`;

const sydney = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Sydney", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
/** A moment as staff read it, in Sydney's time. With our own names of months, because "Jul" is "July" in some versions of JavaScript. */
export function time(value: Date | string): string {
  const parts = Object.fromEntries(sydney.formatToParts(new Date(value)).map((part) => [part.type, part.value]));
  return `${Number(parts.day)} ${months[Number(parts.month) - 1]} ${parts.year}, ${parts.hour}:${parts.minute} Sydney`;
}

/** Drops fractions of a second, so a stored time always compares equal to the original. */
export const wholeSecond = (value: Date): Date => new Date(Math.floor(value.getTime() / 1000) * 1000);

const offsetMinutes = (instant: number, timeZone: string): number => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(instant).map((part) => [part.type, Number(part.value)]),
  );
  return (Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second) - instant) / 60_000;
};

/** The wall-clock time somewhere at a moment, without an offset, or null when the time zone is unknown. */
export function localTime(moment: Date, timeZone: string | null): string | null {
  if (!timeZone) return null;
  try {
    return new Date(moment.getTime() + offsetMinutes(moment.getTime(), timeZone) * 60_000).toISOString().slice(0, 19);
  } catch {
    return null;
  }
}

/**
 * Suppliers quote airport-local times without an offset. Returns the same wall-clock time with the
 * airport's real offset, or null when the time zone is unknown, so callers never guess.
 */
export function withOffset(localTime: string, timeZone: string | null): string | null {
  if (!timeZone) return null;
  const wall = Date.parse(`${localTime}Z`);
  let offset: number;
  try {
    // The second pass corrects a first guess that lands across a daylight-saving change.
    offset = offsetMinutes(wall - offsetMinutes(wall, timeZone) * 60_000, timeZone);
  } catch {
    return null;
  }
  const size = Math.abs(offset);
  const pad = (value: number) => String(Math.trunc(value)).padStart(2, "0");
  return `${localTime}${offset < 0 ? "-" : "+"}${pad(size / 60)}:${pad(size % 60)}`;
}

const ours = "Australia/Sydney";
/** A time typed as it is on a clock in Sydney, or null when it is not one, as in the hour that is skipped in spring. */
export const sydneyTime = (typed: string): Date | null => {
  const written = /^2\d{3}-\d\d-\d\dT\d\d:\d\d$/.test(typed) ? withOffset(`${typed}:00`, ours) : null;
  const at = written && new Date(written);
  return at && localTime(at, ours) === `${typed}:00` ? at : null;
};
/** Whether clocks in Sydney show the same time an hour earlier or later, as they do on one night in autumn. */
export const comesTwice = (at: Date): boolean => [-1, 1].some((hours) => localTime(new Date(at.getTime() + hours * 3_600_000), ours) === localTime(at, ours));
