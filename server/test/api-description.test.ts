import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/lib/db.ts";
import { testServices } from "./harness.ts";

it("describes every API route in docs/api/openapi.json, and nothing else", () => {
  const { paths } = JSON.parse(readFileSync(join(import.meta.dirname, "../../docs/api/openapi.json"), "utf8")) as { paths: Record<string, object> };
  const shape = (method: string, path: string) => `${method.toUpperCase()} ${path.replace(/:\w+(\{[^}]*\})?|\{\w+\}/g, "*")}`;
  const described = Object.entries(paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => shape(method, path)));
  const served = createApp(testServices({} as Db)).routes
    .filter(({ method, path }) => method !== "ALL" && path.startsWith("/api/v1/")).map(({ method, path }) => shape(method, path));
  expect([...new Set(served)].sort()).toEqual(described.sort());
});
