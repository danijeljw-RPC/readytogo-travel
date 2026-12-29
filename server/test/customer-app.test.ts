import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCustomerAuth } from "../src/auth.ts";
import { createCustomerApp } from "../src/customer-app.ts";
import type { LimitName } from "../src/lib/api.ts";
import { appCode, authSettings, createAccount, mailbox } from "./accounts.ts";
import { testServices, useDatabase } from "./harness.ts";

vi.spyOn(console, "info").mockImplementation(() => {});

describe("the customer app's own way in", () => {
  const database = useDatabase();
  const origin = "https://app.example.com";
  const password = "a long enough password";
  const email = "traveller@example.com";
  let mail: ReturnType<typeof mailbox>;
  let userId: string;
  beforeEach(async () => {
    mail = mailbox();
    await database.db.run(`truncate auth."user" cascade`);
    userId = await createAccount(database, email, password);
  });

  /** A browser: it keeps cookies, and says which site a request comes from. */
  const browser = ({ from = origin as string | null, registrationOpen = false, allow = async (_: LimitName) => true } = {}) => {
    const jar = new Map<string, string>();
    const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const answer = createCustomerApp({
        services: { ...testServices(database.db), allow, registrationOpen }, origin,
        auth: createCustomerAuth(database.pool, { secret: authSettings.secret, baseURL: origin, allowSignUp: registrationOpen, sendEmail: mail.sendEmail }),
      });
      const response = await answer(new Request(`${origin}/api/${path}`, {
        method,
        headers: {
          ...(from && method !== "GET" ? { origin: from } : {}), ...(jar.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const setCookies = response.headers.getSetCookie();
      for (const cookie of setCookies) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
        if (value === "" || /max-age=0/i.test(cookie)) jar.delete(name!);
        else jar.set(name!, value!);
      }
      const text = await response.text();
      return { status: response.status, headers: response.headers, setCookies, text, body: text ? JSON.parse(text) : null };
    };
    return { jar, send, signIn: (secret = password) => send("POST", "auth/sign-in/email", { email, password: secret }) };
  };
  const setUpTwoStep = async (client: ReturnType<typeof browser>) => {
    const { body } = await client.send("POST", "auth/two-factor/enable", { password });
    const key = new URL(body.totpURI).searchParams.get("secret")!;
    const done = await client.send("POST", "auth/two-factor/verify-totp", { code: appCode(key) });
    expect(done.status).toBe(200);
    return { key, backupCodes: body.backupCodes as string[] };
  };

  it("writes emailed codes in the app's language", async () => {
    const client = browser({ registrationOpen: true });
    await client.send("POST", "auth/sign-up/email", { email: "new@example.com", password, name: "New" }, { "accept-language": "vi" });
    await client.send("POST", "auth/email-otp/request-password-reset", { email }, { "accept-language": "de" });
    await client.send("POST", "auth/email-otp/reset-password", { email, otp: mail.emails.at(-1)!.code, password: `${password}!` }, { "accept-language": "it" });
    expect(mail.emails.map(({ subject }) => subject)).toEqual(["Xác nhận địa chỉ email", "Passwort zurücksetzen", "La tua password è stata cambiata"]);
  });

  it("signs in with a cookie that only this address can set and no script can read", async () => {
    const client = browser();
    const { status, setCookies } = await client.signIn();
    expect(status).toBe(200);
    const cookie = setCookies.find((value) => value.includes("session_token"))!;
    expect(cookie).toMatch(/^__Host-/);
    expect(cookie).toMatch(/; Path=\/(;|$)/i);
    expect(cookie).toMatch(/; HttpOnly/i);
    expect(cookie).toMatch(/; Secure/i);
    expect(cookie).toMatch(/; SameSite=Strict/i);
    expect(cookie).not.toMatch(/domain=/i);
    expect((await client.send("PUT", "v1/me", { preferredLocale: "en-AU", adultConfirmed: true })).status).toBe(200);
    expect((await client.send("GET", "v1/me")).body).toMatchObject({ email });
  });

  it("never hands the session token to the page", async () => {
    const client = browser();
    const signedIn = await client.signIn();
    const session = await client.send("GET", "auth/get-session");
    expect(session.body.user).toMatchObject({ email });
    const [{ token }] = await database.db.query<{ token: string }>("select token from auth.session") as [{ token: string }];
    for (const { text, headers } of [signedIn, session]) {
      expect(text).not.toContain(token);
      expect(headers.get("set-auth-token")).toBeNull();
      expect(headers.get("cache-control")).toBe("no-store");
    }
  });

  it("does not accept a bearer token", async () => {
    await browser().signIn();
    const { token } = (await database.db.one<{ token: string }>("select token from auth.session"))!;
    expect((await browser().send("GET", "v1/trips", undefined, { authorization: `Bearer ${token}` })).status).toBe(401);
  });

  it("refuses changes that another website asks for", async () => {
    const client = browser();
    await client.signIn();
    for (const from of ["https://evil.example", "https://api.example.com", "null", null]) {
      const other = browser({ from });
      client.jar.forEach((value, name) => other.jar.set(name, value));
      expect((await other.send("PUT", "v1/me", { preferredLocale: "en-AU", adultConfirmed: true })).status, String(from)).toBe(403);
      expect((await other.send("POST", "auth/sign-out", {})).status, String(from)).toBe(403);
      expect((await browser({ from }).signIn()).status, String(from)).toBe(403);
    }
    expect((await client.send("GET", "auth/get-session")).body).not.toBeNull();
  });

  it("gives no staff access, whatever roles the account has", async () => {
    const client = browser();
    await client.signIn();
    await database.db.run(`update auth."user" set roles = 'support-agent', "twoFactorEnabled" = true`);
    expect((await client.send("GET", "v1/staff/bookings")).status).toBe(403);
  });

  it("serves the API and nothing else", async () => {
    const client = browser();
    expect((await client.send("GET", "v1/platform")).status).toBe(200);
    for (const path of ["other", "v1/../../health/ready", "v1/../../pay/abc", "auth/sign-in/email-otp", "auth/update-user"]) {
      expect((await client.send("GET", path)).status, path).toBe(404);
    }
    // Suppliers call the public address, never this one.
    expect((await client.send("POST", "v1/webhooks/duffel", {})).status).toBe(404);
  });

  it("ends a session at once when the customer signs out", async () => {
    const client = browser();
    await client.signIn();
    const stolen = browser();
    client.jar.forEach((value, name) => stolen.jar.set(name, value));
    expect((await client.send("POST", "auth/sign-out", {})).status).toBe(200);
    expect((await stolen.send("GET", "v1/trips")).status).toBe(401);
  });

  it("ends a session after two idle hours, and keeps one in use alive", async () => {
    const client = browser();
    await client.signIn();
    const minutesLeft = async () => (await database.db.one<{ left: number }>(
      `select extract(epoch from "expiresAt" - now())::float8 / 60 as left from auth.session`))!.left;
    expect(await minutesLeft()).toBeGreaterThan(119);
    // The database and the server read their own clocks, which can be a moment apart.
    expect(await minutesLeft()).toBeLessThan(120.1);

    await database.db.run(`update auth.session set "expiresAt" = now() + interval '30 minutes'`);
    const used = await client.send("GET", "v1/trips");
    expect(used.setCookies.find((value) => value.includes("session_token"))).toMatch(/max-age=7200/i);
    expect(await minutesLeft()).toBeGreaterThan(119);

    await database.db.run(`update auth.session set "expiresAt" = now() - interval '1 second'`);
    expect((await client.send("GET", "v1/trips")).status).toBe(401);
  });

  it("lets a customer add two-step sign-in, and then asks for the code", async () => {
    const [client, other] = [browser(), browser()];
    await client.signIn();
    await other.signIn();
    expect((await client.send("POST", "auth/two-factor/enable", { password: "wrong password" })).status).toBe(400);
    const { key, backupCodes } = await setUpTwoStep(client);
    expect(mail.emails).toMatchObject([{ to: email }]);
    expect((await client.send("GET", "auth/get-session")).body.user.twoFactorEnabled).toBe(true);
    // The other session was opened with the password alone.
    expect((await other.send("GET", "auth/get-session")).body).toBeNull();

    const next = browser();
    expect((await next.signIn()).body).toMatchObject({ twoFactorRedirect: true });
    expect((await next.send("GET", "auth/get-session")).body).toBeNull();
    expect((await next.send("POST", "auth/two-factor/verify-totp", { code: appCode(key, 1) })).status).toBe(200);
    expect((await next.send("GET", "auth/get-session")).body.user.email).toBe(email);

    const lostPhone = browser();
    await lostPhone.signIn();
    expect((await lostPhone.send("POST", "auth/two-factor/verify-backup-code", { code: backupCodes[0] })).status).toBe(200);
  });

  it("turns two-step sign-in off for a customer with their password, but never for staff", async () => {
    const client = browser();
    await client.signIn();
    await setUpTwoStep(client);
    expect((await client.send("POST", "auth/two-factor/disable", { password: "wrong password" })).status).toBe(400);
    await database.db.run(`update auth."user" set roles = 'support-agent' where id = $1`, [userId]);
    expect((await client.send("POST", "auth/two-factor/disable", { password })).status).toBe(403);
    await database.db.run(`update auth."user" set roles = '' where id = $1`, [userId]);
    expect((await client.send("POST", "auth/two-factor/disable", { password })).status).toBe(200);
    expect((await browser().signIn()).body.twoFactorRedirect).toBeUndefined();
  });

  it("registers new customers only while registration is open", async () => {
    const details = { email: "new@example.com", password, name: "New" };
    const closed = browser();
    expect((await closed.send("GET", "v1/platform")).body.registrationOpen).toBe(false);
    expect((await closed.send("POST", "auth/sign-up/email", details)).status).toBe(400);

    const open = browser({ registrationOpen: true });
    expect((await open.send("GET", "v1/platform")).body.registrationOpen).toBe(true);
    expect((await open.send("POST", "auth/sign-up/email", details)).status).toBe(200);
    expect((await open.send("POST", "auth/email-otp/verify-email", { email: details.email, otp: mail.emails[0]!.code })).status).toBe(200);
    expect((await open.send("POST", "auth/sign-in/email", { email: details.email, password })).status).toBe(200);
  });

  it("limits sign-in attempts", async () => {
    expect((await browser({ allow: async (limit) => limit !== "SIGN_IN" }).signIn()).status).toBe(429);
  });
});
