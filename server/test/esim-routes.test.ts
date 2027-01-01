import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { runImports } from "../src/esim/imports.ts";
import type { Services } from "../src/lib/api.ts";
import { testServices, useDatabase } from "./harness.ts";
import { described, expectSchema } from "./openapi.ts";

for (const name of ["info", "warn"] as const) vi.spyOn(console, name).mockImplementation(() => {});

describe("eSIM files from another program", () => {
  const database = useDatabase();
  let services: Services;
  beforeEach(async () => {
    await database.db.run("truncate esim.supplier_accounts cascade");
    services = testServices(database.db);
  });
  const call = async (path: string, body?: string, roles: string[] | null = ["esim-editor"]) => {
    const app = createApp({ ...services, authenticate: async () => roles && { subject: "staff-1", email: "staff@example.com", roles } });
    const response = await app.request(`/api/v1/staff/esims/imports${path}`, body === undefined ? {} : { method: "POST", body, headers: { "content-type": "application/octet-stream" } });
    return { status: response.status, body: await response.json() as any };
  };

  it("are read in the background, and answer as docs/api/openapi.json describes", async () => {
    const sent = await call("?kind=Costs&format=json&fileName=costs.json", '[{"sku":"a","currency":"USD","amount":"x"},{"currency":"USD","amount":1}]');
    expect(sent).toMatchObject({ status: 202, body: { kind: "Costs", status: "Reading", fileName: "costs.json", rows: 0, failure: null } });
    expect((await call("?kind=Costs&format=json&fileName=costs.json", '[{"sku":"a","currency":"USD","amount":"x"},{"currency":"USD","amount":1}]')).body.id).toBe(sent.body.id);
    await runImports(services, async () => {});
    const done = (await call(`/${sent.body.id}`)).body;
    expect(done).toMatchObject({ status: "Ready", rows: 2, held: 2, added: 0 });
    const problems = (await call(`/${sent.body.id}/problems`)).body;
    expect(problems).toEqual([{ sheet: null, line: 1, sku: "a", problems: ["amount_invalid"] }, { sheet: null, line: 2, sku: null, problems: ["sku_invalid"] }]);
    expect((await call(`/${sent.body.id}/problems?page=2`)).body).toEqual([]);
    const broken = (await call("?kind=Costs&format=csv", "x")).body;
    await runImports(services, async () => {});
    const failed = (await call(`/${broken.id}`)).body;
    expect(failed).toMatchObject({ status: "Failed", failure: "file_columns_unknown" });
    const schema = (path: string) => described("GET", path).responses["200"]!.content!["application/json"]!.schema;
    expectSchema(schema("/staff/esims/imports/{importId}"), [done, { ...failed, fileName: null, warnings: ["x"] }], "import");
    expectSchema(schema("/staff/esims/imports/{importId}/problems"), [[...problems, { ...problems[0], sheet: "A" }]], "problems");
  });

  it("are refused without the role, and when they make no sense", async () => {
    for (const roles of [["esim-viewer"], ["esim-publisher"], []]) expect((await call("?kind=Costs&format=csv", "x", roles)).status).toBe(403);
    expect((await call("?kind=Costs&format=csv", "x", null)).status).toBe(401);
    for (const query of ["?kind=Other&format=csv", "?kind=Costs", "?kind=Costs&format=xlsx&currency=USD", "?kind=Items&format=csv&families=Basic", "?kind=Items&format=xlsx"]) expect((await call(query, "x")).status, query).toBe(400);
    expect(await call("?kind=Costs&format=json", "x".repeat(10_000_001))).toMatchObject({ status: 413 });
    expect((await call(`/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await call("/x")).status).toBe(404);
  });
});
