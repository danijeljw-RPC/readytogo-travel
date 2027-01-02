import { momentsOf, zonedStart } from "../search/experience-times.ts";
import type { ExperienceFacts } from "../search/facts.ts";
import type { SaidExperience } from "./suppliers.ts";

/** A booked experience as it stands now. */
export interface BookedExperience {
  title: string; option: string;
  /** On a clock there, and the same with the offset from UTC where the country tells. */
  startsAt: string; startsAtZoned: string | null; country: string | null;
  duration: number | null; meetingPoint: string | null; hasVoucher: boolean;
  /** When it starts as the supplier wrote it, to notice that it moves. */
  said: string | null;
  /** The meeting point as the booking itself names it, which may be worded otherwise than what was accepted, and whether it has moved since. */
  saidMeetingPoint: string | null; isElsewhere: boolean;
}

const local = (time: number): string => new Date(time).toISOString().slice(0, 19);
const wall = (localTime: string): number => Date.parse(`${localTime}Z`);

/**
 * Nuitée writes the start of a booking as if it were in UTC, without saying whether it is. So what was accepted stands, and is moved by as much as
 * Nuitée's own time moves afterwards.
 */
export function placeExperience(facts: ExperienceFacts, before: BookedExperience | null, now: SaidExperience): BookedExperience {
  const moved = before?.said && now.said ? wall(now.said) - wall(before.said) : 0;
  const startsAt = local(wall(before?.startsAt ?? facts.startsAt) + moved);
  const { title, option, country, duration } = facts;
  const saidMeetingPoint = now.meetingPoint ?? before?.saidMeetingPoint ?? null;
  return {
    title, option, startsAt, startsAtZoned: zonedStart(startsAt, country), country, duration, meetingPoint: saidMeetingPoint ?? facts.meetingPoint,
    hasVoucher: now.hasVoucher || (before?.hasVoucher ?? false), said: now.said ?? before?.said ?? null,
    saidMeetingPoint, isElsewhere: before !== null && (before.isElsewhere || (before.saidMeetingPoint !== null && before.saidMeetingPoint !== saidMeetingPoint)),
  };
}

/** Whether the first time that the supplier gave is that of the accepted start, there or in UTC. Nobody can tell where the time zone is unknown. */
export const isAsAccepted = ({ startsAt, startsAtZoned }: ExperienceFacts, { said }: SaidExperience): boolean =>
  said === null || startsAtZoned === null || wall(said) === wall(startsAt) || wall(said) === Date.parse(startsAtZoned);

export type Start = Pick<BookedExperience, "startsAt" | "country">;
/** The first and the last moment at which it can start. */
export const startsBetween = ({ startsAt, country }: Start): { earliest: Date; latest: Date } => momentsOf(startsAt, country);
/** The day there on which it ends. */
export const endsOn = ({ startsAt, duration }: Pick<BookedExperience, "startsAt" | "duration">): string => local(wall(startsAt) + (duration ?? 0) * 60_000).slice(0, 10);
