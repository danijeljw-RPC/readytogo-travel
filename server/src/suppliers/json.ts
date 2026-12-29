/** Tolerant readers for supplier JSON, where fields are often null, absent or retyped. */
export type Json = unknown;

export const at = (value: Json, ...names: string[]): Json => {
  let current = value;
  for (const name of names) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, Json>)[name];
  }
  return current ?? undefined;
};

export const text = (value: Json, ...names: string[]): string | null => {
  const found = at(value, ...names);
  return (typeof found === "string" && found.trim()) || (typeof found === "number" ? String(found) : null);
};

export const number = (value: Json, ...names: string[]): number | null => {
  const found = at(value, ...names);
  if (typeof found === "number") return found;
  return typeof found === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(found) ? Number(found) : null;
};

export const flag = (value: Json, ...names: string[]): boolean | null => {
  const found = at(value, ...names);
  return typeof found === "boolean" ? found : null;
};

/** A wall-clock time without an offset, as "yyyy-MM-ddTHH:mm:ss". */
export const localTime = (value: Json, ...names: string[]): string | null => {
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)(:\d\d)?/.exec(text(value, ...names) ?? "");
  const found = match && `${match[1]}T${match[2]}${match[3] ?? ":00"}`;
  return found && !Number.isNaN(Date.parse(`${found}Z`)) ? found : null;
};

/** A moment in time. One without an offset is read as UTC. */
export const instant = (value: Json, ...names: string[]): Date | null => {
  const found = text(value, ...names);
  if (!found || !/^\d{4}-\d\d-\d\d/.test(found)) return null;
  const zoned = /(Z|[+-]\d\d:?\d\d)$/i.test(found) || found.length === 10 ? found : `${found}Z`;
  const parsed = new Date(zoned);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const items = (value: Json, ...names: string[]): Json[] => {
  const found = at(value, ...names);
  return Array.isArray(found) ? found : [];
};

/** Some endpoints wrap a single result in an array and others do not. */
export const firstItem = (value: Json, ...names: string[]): Json => {
  const found = at(value, ...names);
  return Array.isArray(found) ? found[0] : found;
};
