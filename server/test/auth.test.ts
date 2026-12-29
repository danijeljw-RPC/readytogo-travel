import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerPublicAuth, authenticateBearer, createAuth } from "../src/auth.ts";
import type { LimitName } from "../src/lib/api.ts";
import { authSettings, createAccount, mailbox } from "./accounts.ts";
import { useDatabase } from "./harness.ts";

vi.spyOn(console, "info").mockImplementation(() => {});

describe("sign-in", () => {
  const database = useDatabase();
  const password = "a long enough password";
  const email = "traveller@example.com";
  let mail: ReturnType<typeof mailbox>;
  let limits: [LimitName, string][];
  let isAllowed: (limit: LimitName) => boolean;
  beforeEach(async () => {
    mail = mailbox();
    limits = [];
    isAllowed = () => true;
    await database.db.run(`truncate auth."user" cascade`);
    await createAccount(database, email, password);
  });

  const auth = (allowSignUp = false) => createAuth(database.pool, { ...authSettings, allowSignUp, sendEmail: mail.sendEmail });
  const post = (path: string, body: unknown, { type = "application/json", allowSignUp = false } = {}) => answerPublicAuth(auth(allowSignUp),
    new Request(`https://api.example.com/api/auth/${path}`, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) }),
    async (limit, key) => { limits.push([limit, key]); return isAllowed(limit); });
  const signIn = (secret = password, as = email) => post("sign-in/email", { email: as, password: secret });
  const who = (token: string) => authenticateBearer(auth(), new Headers({ authorization: `Bearer ${token}` }));

  it("signs in accounts we created, and gives nobody a role by default", async () => {
    const response = await signIn();
    expect(response.status).toBe(200);
    const token = response.headers.get("set-auth-token")!;
    expect(await who(token)).toMatchObject({ email, roles: [], needsTwoStep: false });
    // A cookie alone must not authorise API calls.
    expect(await authenticateBearer(auth(), new Headers({ cookie: response.headers.get("set-cookie")! }))).toBeNull();
    expect(await who("made-up")).toBeNull();
  });

  it("counts staff roles only once the account has two-step sign-in", async () => {
    const token = (await signIn()).headers.get("set-auth-token")!;
    await database.db.run(`update auth."user" set roles = 'support-agent,legal-hold-officer'`);
    expect(await who(token)).toMatchObject({ roles: [], needsTwoStep: true });
    await database.db.run(`update auth."user" set "twoFactorEnabled" = true`);
    expect(await who(token)).toMatchObject({ roles: ["support-agent", "legal-hold-officer"], needsTwoStep: false });
  });

  it("refuses a wrong password and public sign-up", async () => {
    expect((await signIn("wrong password")).status).toBe(401);
    expect((await post("sign-up/email", { email: "new@example.com", password, name: "New" })).status).toBe(400);
    expect(await database.db.query(`select 1 from auth."user" where email = 'new@example.com'`)).toEqual([]);
  });

  it("answers only the addresses that apps need", async () => {
    // Asked of the library itself, these exist: an emailed code alone would skip the second step.
    for (const path of ["sign-in/email-otp", "sign-in/email-otp/", "/sign-in/email-otp", "forget-password/email-otp", "email-otp/check-verification-otp",
      "email-otp/change-email", "two-factor/enable", "two-factor/disable", "update-user"]) {
      expect((await post(path, { email, otp: "1", password })).status, path).toBe(404);
    }
    await post("email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(mail.emails).toEqual([]);
  });

  it("resets a password with an emailed code, once, and signs out everywhere", async () => {
    const token = (await signIn()).headers.get("set-auth-token")!;
    expect((await post("email-otp/request-password-reset", { email: "Traveller@Example.com" })).status).toBe(200);
    expect(mail.emails).toMatchObject([{ to: email, subject: "Reset your password", code: expect.stringMatching(/^\d{8}$/) }]);
    const otp = mail.emails[0]!.code!;
    expect(JSON.stringify(await database.db.query("select * from auth.verification"))).not.toContain(otp);

    const reset = (code: string, to = "another long password") => post("email-otp/reset-password", { email, otp: code, password: to });
    expect((await reset(otp, "short")).status).toBe(400);
    expect((await reset(otp)).status).toBe(200);
    expect((await reset(otp)).status).toBe(400);
    expect(await who(token)).toBeNull();
    expect((await signIn()).status).toBe(401);
    expect((await signIn("another long password")).status).toBe(200);
    expect(mail.emails.slice(1)).toMatchObject([{ to: email, subject: "Your password was changed" }]);
  });

  it("throws a code away after three wrong guesses", async () => {
    await post("email-otp/request-password-reset", { email });
    const otp = mail.emails[0]!.code!;
    const wrong = otp === "00000000" ? "11111111" : "00000000";
    for (const code of [wrong, wrong, wrong, otp]) {
      expect((await post("email-otp/reset-password", { email, otp: code, password: "another long password" })).ok).toBe(false);
    }
    expect((await signIn()).status).toBe(200);
  });

  it("does not say whether an account exists", async () => {
    const [known, unknown] = [await post("email-otp/request-password-reset", { email }), await post("email-otp/request-password-reset", { email: "nobody@example.com" })];
    expect([unknown.status, await unknown.text()]).toEqual([known.status, await known.text()]);
    expect(mail.emails).toHaveLength(1);
  });

  it("limits the codes sent to one address, however the request is written", async () => {
    isAllowed = (limit) => limit !== "EMAIL_CODE";
    for (const path of ["email-otp/request-password-reset", "email-otp/send-verification-otp", "sign-up/email"]) {
      expect((await post(path, { email: "TRAVELLER@example.com", type: "email-verification" })).status).toBe(429);
      expect((await post(path, { email }, { type: "application/x-www-form-urlencoded" })).status).toBe(415);
      expect((await post(path, { email: [email] })).status).toBe(400);
    }
    expect(limits.filter(([limit]) => limit === "EMAIL_CODE")).toEqual([["EMAIL_CODE", email], ["EMAIL_CODE", email], ["EMAIL_CODE", email]]);
    isAllowed = () => false;
    expect((await signIn()).status).toBe(429);
  });

  it("asks a new customer to confirm their address before they can sign in", async () => {
    const created = await post("sign-up/email", { email: "new@example.com", password, name: "New" }, { allowSignUp: true });
    expect([created.status, created.headers.get("set-auth-token")]).toEqual([200, null]);
    expect((await signIn(password, "new@example.com")).status).toBe(403);
    expect(mail.emails).toMatchObject([{ to: "new@example.com", subject: "Confirm your email address" }]);
    expect((await post("email-otp/verify-email", { email: "new@example.com", otp: mail.emails[0]!.code })).status).toBe(200);
    expect((await signIn(password, "new@example.com")).status).toBe(200);
  });

  it("sends no code for an account that somebody else may have started", async () => {
    await database.db.run(`update auth."user" set "emailVerified" = false`);
    await post("sign-up/email", { email, password: "another long password", name: "Again" }, { allowSignUp: true });
    expect(mail.emails).toMatchObject([{ to: email, subject: "You already have an account" }]);
    // Resetting the password confirms the address too.
    await post("email-otp/request-password-reset", { email });
    expect((await post("email-otp/reset-password", { email, otp: mail.emails[1]!.code, password: "another long password" })).status).toBe(200);
    expect((await signIn("another long password")).status).toBe(200);
  });

  it("tells only the owner when someone signs up with an address that has an account", async () => {
    const signUp = (address: string) => post("sign-up/email", { email: address, password: "another long password", name: "Again" }, { allowSignUp: true });
    const [again, fresh] = [await signUp("Traveller@Example.com"), await signUp("new@example.com")];
    const shape = async (response: Response) => {
      const { token, user } = await response.json() as { token: unknown; user: Record<string, unknown> };
      return { status: response.status, token, fields: Object.keys(user).sort(), headers: [...response.headers.keys()].sort() };
    };
    expect(await shape(again)).toEqual(await shape(fresh));
    expect(mail.emails).toMatchObject([
      { to: email, subject: "You already have an account" }, { to: "new@example.com", subject: "Confirm your email address" },
    ]);
    // The account is as it was.
    expect((await signIn()).status).toBe(200);
    expect((await signIn("another long password")).status).toBe(401);
  });
});
