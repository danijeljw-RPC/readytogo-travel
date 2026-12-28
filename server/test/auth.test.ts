import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authenticateBearer, createAuth } from "../src/auth.ts";
import { useDatabase } from "./harness.ts";

describe("sign-in", () => {
  const database = useDatabase();
  const settings = { secret: randomBytes(32).toString("hex"), baseURL: "https://api.example.com" };
  const password = "a long enough password";
  const post = (path: string, body: unknown) => createAuth(database.pool, settings).handler(
    new Request(`https://api.example.com/api/auth/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));

  it("signs in accounts we created, and gives nobody a role by default", async () => {
    await createAuth(database.pool, { ...settings, allowSignUp: true }).api
      .signUpEmail({ body: { email: "traveller@example.com", password, name: "Traveller" } });
    const response = await post("sign-in/email", { email: "traveller@example.com", password });
    expect(response.status).toBe(200);
    const token = response.headers.get("set-auth-token")!;
    const auth = createAuth(database.pool, settings);
    const principal = await authenticateBearer(auth, new Headers({ authorization: `Bearer ${token}` }));
    expect(principal).toMatchObject({ email: "traveller@example.com", roles: [] });

    await database.db.run(`update auth."user" set roles = 'support-agent,legal-hold-officer'`);
    expect((await authenticateBearer(auth, new Headers({ authorization: `Bearer ${token}` })))?.roles)
      .toEqual(["support-agent", "legal-hold-officer"]);
    // A cookie alone must not authorise API calls.
    expect(await authenticateBearer(auth, new Headers({ cookie: response.headers.get("set-cookie")! }))).toBeNull();
    expect(await authenticateBearer(auth, new Headers({ authorization: "Bearer made-up" }))).toBeNull();
  });

  it("refuses a wrong password and public sign-up", async () => {
    expect((await post("sign-in/email", { email: "traveller@example.com", password: "wrong password" })).status).toBe(401);
    expect((await post("sign-up/email", { email: "new@example.com", password, name: "New" })).status).toBe(400);
    expect(await database.db.query(`select 1 from auth."user" where email = 'new@example.com'`)).toEqual([]);
  });
});
