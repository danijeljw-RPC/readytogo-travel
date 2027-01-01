import type { Services } from "../lib/api.ts";
import { isDate } from "../lib/dates.ts";
import type { Db } from "../lib/db.ts";

// Airlines' own pages for checking in and for looking after a booking. Nuitée gives neither, so staff record them.
// An address leads straight to the airline and says nothing about the traveller, and we do not keep who opened it.

export interface AirlineLinkInput { airline: string; name: string; website: string; checkInUrl: string; manageUrl: string; evidence: string; verifiedOn: string }
export interface AirlineLinks extends Omit<AirlineLinkInput, "checkInUrl" | "manageUrl"> {
  id: number; checkInUrl: string | null; manageUrl: string | null; isShown: boolean; createdBy: string; createdAt: Date;
}

const columns = `id, airline_code as airline, airline_name as name, website, check_in_url as "checkInUrl", manage_url as "manageUrl", is_shown as "isShown", evidence,
  verified_on::text as "verifiedOn", created_by as "createdBy", created_at as "createdAt"`;
export const allAirlineLinks = (db: Db): Promise<AirlineLinks[]> =>
  db.query<AirlineLinks>(`select distinct on (airline_code) ${columns} from booking.airline_links order by airline_code, id desc`);
export const airlineLinksOf = (db: Db, airline: string, limit: number): Promise<AirlineLinks[]> =>
  db.query<AirlineLinks>(`select ${columns} from booking.airline_links where airline_code = $1 order by id desc limit $2`, [airline, limit]);
/** Those that customers may see, by airline. */
export async function shownAirlineLinks(db: Db, airlines: readonly string[]): Promise<Map<string, AirlineLinks>> {
  if (airlines.length === 0) return new Map();
  const found = await db.query<AirlineLinks>(`select distinct on (airline_code) ${columns} from booking.airline_links where airline_code = any($1) order by airline_code, id desc`, [airlines]);
  return new Map(found.filter(({ isShown }) => isShown).map((one) => [one.airline, one]));
}

const isWebsite = (name: string): boolean => name.length <= 253 && /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(name) && !/(^|\.)xn--/.test(name);

/**
 * The address as it is kept, or null when it may not be used. It has to be on the airline's own website. Nothing may be added to it,
 * since that is where a page takes the next address to send people to, and where a traveller's details would stand.
 */
export function safeAirlineUrl(typed: string, website: string): string | null {
  if (!/^[\x21-\x7e]{1,500}$/.test(typed) || /[\\?#]/.test(typed) || !isWebsite(website)) return null;
  let url: URL;
  try { url = new URL(typed); } catch { return null; }
  const isOwn = url.hostname === website || url.hostname.endsWith(`.${website}`);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !isOwn || !isWebsite(url.hostname)) return null;
  // Another address inside the path is a redirect as well.
  return /\/\/|%2f|%5c|%3a|https?:/i.test(url.pathname) || url.href.length > 500 ? null : url.href;
}

/** Returns the code of what is wrong, or null. */
export const saveAirlineLinks = ({ db, now }: Pick<Services, "db" | "now">, typed: AirlineLinkInput, { isShown, seen, requestId, subject }: { isShown: boolean; seen: number; requestId: string; subject: string }): Promise<string | null> =>
  db.transaction(async (tx) => {
    const { airline, name, website, evidence, verifiedOn } = typed;
    if (!/^[A-Z0-9]{2}$/.test(airline)) return "airline_invalid";
    if (!name || name.length > 100) return "name_invalid";
    if (!isWebsite(website)) return "website_invalid";
    const [checkIn, manage] = [typed.checkInUrl, typed.manageUrl].map((url) => (url ? safeAirlineUrl(url, website) ?? "unsafe" : null));
    if (checkIn === "unsafe" || manage === "unsafe") return "url_invalid";
    if (!checkIn && !manage) return "url_missing";
    if (!evidence || evidence.length > 500) return "evidence_invalid";
    if (!isDate(verifiedOn) || verifiedOn > now().toISOString().slice(0, 10)) return "verified_invalid";
    await tx.run("lock table booking.airline_links in share row exclusive mode");
    if (await tx.one("select 1 from booking.airline_links where request_id = $1", [requestId])) return null;
    if (((await airlineLinksOf(tx, airline, 1))[0]?.id ?? 0) !== seen) return "links_changed";
    await tx.run(
      `insert into booking.airline_links (request_id, airline_code, airline_name, website, check_in_url, manage_url, is_shown, evidence, verified_on, created_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [requestId, airline, name, website, checkIn, manage, isShown, evidence, verifiedOn, subject, now()]);
    return null;
  });
