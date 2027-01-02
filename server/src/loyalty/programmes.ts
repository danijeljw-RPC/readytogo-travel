import type { Services } from "../lib/api.ts";
import type { Db } from "../lib/db.ts";
import { DUFFEL } from "../suppliers/duffel.ts";
import { LITEAPI } from "../suppliers/liteapi.ts";

// The programmes that a traveller can be a member of. Anything that is not in the list can still be entered by name.

export const kinds = ["Airline", "Hotel", "CarRental", "Lounge", "Cruise", "Rail", "Other"] as const;
export type Kind = (typeof kinds)[number];
export const isKind = (value: string): value is Kind => kinds.some((kind) => kind === value);
export interface SupplierCode { provider: string; product: "Flight" | "Hotel"; code: string }
export interface Programme {
  key: string; kind: Kind; name: string; aliases: string[];
  /** The airlines whose own programme it is. */
  airlines: string[];
  supplierCodes: SupplierCode[];
  retiredOn: string | null;
}
export interface ProgrammeChange { id: number; before: Programme | null; after: Programme; createdBy: string; createdAt: Date }
type ProgrammeServices = Pick<Services, "db" | "now">;

const selected = `select p.key, p.kind, p.name, p.aliases, to_char(p.retired_on, 'YYYY-MM-DD') as "retiredOn",
  array(select airline_code::text from loyalty.programme_airlines a where a.programme_key = p.key order by airline_code) as airlines,
  (select coalesce(json_agg(json_build_object('provider', provider, 'product', product, 'code', code) order by provider, product), '[]')
     from loyalty.programme_supplier_codes s where s.programme_key = p.key) as "supplierCodes"
  from loyalty.programmes p`;
/** All of them, with those that are retired. */
export const listProgrammes = (db: Db): Promise<Programme[]> => db.query<Programme>(`${selected} order by p.kind, p.name, p.key`);
export const findProgramme = (db: Db, key: string): Promise<Programme | undefined> => db.one<Programme>(`${selected} where p.key = $1`, [key]);

/** As people type it: without accents, signs or capitals. */
export const folded = (text: string): string => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("&", " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Those that can be chosen and whose name, other name or airline code matches what was typed. The best matches come first. */
export async function searchProgrammes(db: Db, typed: string, kind: Kind | null): Promise<Programme[]> {
  const wanted = folded(typed);
  const rank = ({ name, aliases, airlines }: Programme): number => {
    const names = [name, ...aliases].map(folded);
    if (names.includes(wanted) || airlines.some((code) => code.toLowerCase() === wanted)) return 0;
    if (names.some((each) => each.startsWith(wanted))) return 1;
    return names.some((each) => wanted.split(" ").every((word) => each.split(" ").some((part) => part.startsWith(word)))) ? 2 : 3;
  };
  return (await listProgrammes(db)).filter((each) => !each.retiredOn && (kind === null || each.kind === kind))
    .map((each) => ({ each, at: wanted === "" ? 1 : rank(each) })).filter(({ at }) => at < 3).sort((a, b) => a.at - b.at).map(({ each }) => each);
}

const isText = (text: string, most: number): boolean => text.trim() === text && text.length > 0 && text.length <= most;
function problemIn({ key, kind, name, aliases, airlines, supplierCodes }: Programme): string | null {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(key) || key.length > 60) return "key_invalid";
  if (!isKind(kind)) return "kind_invalid";
  if (!isText(name, 100)) return "name_invalid";
  if (aliases.length > 50 || aliases.some((alias) => !isText(alias, 100))) return "aliases_invalid";
  if (airlines.length > 50 || airlines.some((code) => !/^[A-Z0-9]{2}$/.test(code)) || (airlines.length > 0 && kind !== "Airline")) return "airlines_invalid";
  const isKnown = ({ provider, product, code }: SupplierCode) => (provider === LITEAPI || provider === DUFFEL) && /^[\x21-\x7e]{1,40}$/.test(code)
    && (product === "Flight" ? kind === "Airline" : kind === "Hotel");
  return supplierCodes.every(isKnown) ? null : "supplier_code_invalid";
}

export const programmeChanges = (db: Db, key: string, limit: number): Promise<ProgrammeChange[]> => db.query<ProgrammeChange>(
  `select id, before, after, created_by as "createdBy", created_at as "createdAt" from loyalty.programme_changes where programme_key = $1 order by id desc limit $2`, [key, limit]);

/** Adds a programme, or changes one that nobody else has changed since this person saw it. Returns what is wrong, or null. */
export function saveProgramme({ db, now }: ProgrammeServices, by: string, next: Programme, seen: number, isNew: boolean): Promise<string | null> {
  const problem = problemIn(next);
  if (problem) return Promise.resolve(problem);
  return db.transaction(async (tx) => {
    await tx.run("lock table loyalty.programme_changes in share row exclusive mode");
    const { key, kind, name, aliases, airlines, supplierCodes, retiredOn } = next;
    const [before, all] = [await findProgramme(tx, key) ?? null, await listProgrammes(tx)];
    if (isNew && before) return "key_used";
    if (!isNew && !before) return "programme_unknown";
    if (((await programmeChanges(tx, key, 1))[0]?.id ?? 0) !== seen) return "programme_changed";
    // What bookings and travellers say they have must not turn into something else.
    if (before && before.kind !== kind) return "kind_fixed";
    const names = [name, ...aliases].map(folded);
    if (new Set(names).size !== names.length || all.some((other) => other.key !== key && other.kind === kind && [other.name, ...other.aliases].some((each) => names.includes(folded(each))))) return "name_used";
    await tx.run(`insert into loyalty.programmes (key, kind, name, aliases, retired_on) values ($1, $2, $3, $4, $5)
      on conflict (key) do update set name = excluded.name, aliases = excluded.aliases, retired_on = excluded.retired_on`, [key, kind, name, aliases, retiredOn]);
    for (const table of ["programme_airlines", "programme_supplier_codes"]) await tx.run(`delete from loyalty.${table} where programme_key = $1`, [key]);
    await tx.run("insert into loyalty.programme_airlines (programme_key, airline_code) select $1, unnest($2::text[])", [key, [...new Set(airlines)]]);
    for (const { provider, product, code } of supplierCodes) await tx.run("insert into loyalty.programme_supplier_codes (programme_key, provider, product, code) values ($1, $2, $3, $4)", [key, provider, product, code]);
    await tx.run("insert into loyalty.programme_changes (programme_key, before, after, created_by, created_at) values ($1, $2, $3, $4, $5)", [key, before && JSON.stringify(before), JSON.stringify(next), by, now()]);
    return null;
  });
}
