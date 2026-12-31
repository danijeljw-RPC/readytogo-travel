import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

interface Schema { $ref?: string; oneOf?: Schema[]; type?: string | string[]; required?: string[]; properties?: Record<string, Schema>; items?: Schema; enum?: unknown[]; format?: string }
type Described = Record<string, Record<string, { responses: Record<string, { description?: string; content?: Record<string, { schema: Schema }> }>; requestBody?: { content: Record<string, { schema: Schema }> } }>>;
// What docs/api/openapi.json says, to hold answers against.
const { paths, components } = JSON.parse(readFileSync(join(import.meta.dirname, "../../docs/api/openapi.json"), "utf8")) as { paths: Described; components: { schemas: Record<string, Schema> } };
export const { schemas } = components;
export const described = (method: string, path: string) => paths[`/api/v1${path}`]![method.toLowerCase()]!;
const typeOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
export const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** Every type a schema allows must be among the samples, and no other: so null is seen wherever it is allowed. */
export const expectSchema = (schema: Schema, samples: unknown[], at: string): void => {
  const variants = (schema.oneOf ?? [schema]).map((variant) => variant.$ref ? components.schemas[variant.$ref.split("/").at(-1)!]! : variant);
  const types = variants.flatMap(({ type }) => type ?? []);
  expect(sorted(samples.map(typeOf).map((type) => (type === "integer" && types.includes("number") ? "number" : type))), at).toEqual(sorted(types));
  for (const { properties, required, items, enum: allowed, format } of variants) {
    const present = samples.filter((sample) => sample !== null);
    if (properties) {
      for (const sample of present) expect([sorted(Object.keys(sample as object)), sorted(required!)], at).toEqual([sorted(Object.keys(properties)), sorted(Object.keys(properties))]);
      for (const [name, property] of Object.entries(properties)) expectSchema(property, present.map((sample) => (sample as Record<string, unknown>)[name]), `${at}.${name}`);
    }
    if (items) expectSchema(items, present.flat(), `${at}[]`);
    if (allowed) expect(allowed, at).toEqual(expect.arrayContaining(present));
    if (format === "date-time") for (const sample of present) expect(new Date(sample as string).toISOString(), at).toBe(sample);
  }
};
