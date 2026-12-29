import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { bearer, emailOTP, twoFactor } from "better-auth/plugins";
import { PostgresDialect } from "kysely";
import type { Pool } from "pg";
import type { StaffSignIn } from "./admin/account.ts";
import { accountExistsEmail, addressCodeEmail, backupCodeUsedEmail, codeMinutes, passwordChangedEmail, passwordCodeEmail, twoStepOnEmail } from "./email/messages.ts";
import type { Email } from "./email/layout.ts";
import type { SendAnEmail } from "./email/send.ts";
import type { Principal, Services } from "./lib/api.ts";
import { wordsFor } from "./lib/words.ts";

export interface AuthSettings {
  secret: string;
  baseURL: string;
  /** Only the account script turns this on. The public sign-up address stays closed. */
  allowSignUp?: boolean;
  /** Sends codes. Left out, none are sent. */
  sendEmail?: SendAnEmail;
  /** Keeps work going after the answer, so that its timing does not show whether an account exists. */
  waitUntil?: (work: Promise<unknown>) => void;
  /** Sessions held in the customer web app's cookie, instead of the public API's tokens. */
  isWebApp?: boolean;
}

export const minimumPassword = 12;

export const createAuth = (pool: Pool, { secret, baseURL, allowSignUp, sendEmail, waitUntil, isWebApp }: AuthSettings) => {
  /** Sent after the change is made, so a failure to send never undoes it. */
  const notify = async (email: Email) => {
    const sent = sendEmail?.(email);
    if (sent && waitUntil) waitUntil(sent);
    else await sent;
  };
  return betterAuth({
    appName: "Ready To Go Travel",
    secret,
    baseURL,
    database: { dialect: new PostgresDialect({ pool }), type: "postgres", schemaName: "auth" },
    emailAndPassword: {
      enabled: true, disableSignUp: !allowSignUp, minPasswordLength: minimumPassword, requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      // The answer is the same as for a new address. Only the owner of the address learns that there is an account.
      onExistingUserSignUp: async ({ user }, request) => { await sendEmail?.(accountExistsEmail(user.email, wordsFor(request?.headers))); },
      onPasswordReset: async ({ user }, request) => {
        console.info(JSON.stringify({ message: "password reset", subject: user.id }));
        await notify(passwordChangedEmail(user.email, wordsFor(request?.headers)));
      },
    },
    databaseHooks: {
      user: {
        update: {
          // Checking a code changes the account only when it turns two-step sign-in on.
          after: async (user, context) => {
            if (context?.path === "/two-factor/verify-totp" && user.twoFactorEnabled === true) await notify(twoStepOnEmail(user.email, wordsFor(context.headers)));
          },
        },
      },
    },
    hooks: {
      after: createAuthMiddleware(async ({ path, context, headers }) => {
        if (path === "/two-factor/verify-backup-code" && context.newSession) await notify(backupCodeUsedEmail(context.newSession.user.email, wordsFor(headers)));
      }),
    },
    // The web app signs people out after two hours without use.
    ...(isWebApp ? { session: { expiresIn: 2 * 60 * 60, updateAge: 5 * 60 } } : {}),
    user: {
      additionalFields: {
        // Comma-separated. "input: false" means nobody can grant themselves a role.
        roles: { type: "string", required: true, defaultValue: "", input: false },
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      // Browsers accept a "__Host-" cookie only from the exact address that set it, over HTTPS. The library would add its own prefix.
      ...(isWebApp ? {
        useSecureCookies: false, cookiePrefix: "__Host-rtgt",
        defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: "strict" as const, path: "/" },
      } : {}),
      ...(waitUntil ? { backgroundTasks: { handler: waitUntil } } : {}),
    },
    plugins: [
      bearer(),
      emailOTP({
        // Three guesses at eight digits, so many codes can be asked for before a guess is likely.
        otpLength: 8, allowedAttempts: 3, expiresIn: codeMinutes * 60, storeOTP: "hashed", disableSignUp: true, sendVerificationOnSignUp: true,
        sendVerificationOTP: async ({ email, otp, type }, context) => {
          if (context?.path === "/sign-up/email") {
            // For an address that has an account, the library answers with a made-up one, then still asks for a code to be sent.
            // Confirming it could hand the owner an account whose password somebody else chose.
            const { user } = (context.context as { returned?: unknown }).returned as { user: { id: string } };
            if ((await context.context.internalAdapter.findUserByEmail(email))?.user.id !== user.id) return;
          }
          const words = wordsFor(context?.headers);
          if (type === "forget-password") await sendEmail?.(passwordCodeEmail(email, otp, words));
          if (type === "email-verification") await sendEmail?.(addressCodeEmail(email, otp, words));
        },
      }),
      // No device is remembered: every staff sign-in needs a code.
      twoFactor({ trustDeviceMaxAge: 0 }),
    ],
  });
};

export type Auth = ReturnType<typeof createAuth>;

export const createCustomerAuth = (pool: Pool, settings: Omit<AuthSettings, "isWebApp">) => createAuth(pool, { ...settings, isWebApp: true });

/**
 * What the public may call. The library has more, such as signing in with an emailed code alone,
 * which would get past two-step sign-in.
 */
const publicPaths = new Set([
  "sign-in/email", "sign-up/email", "sign-out", "get-session", "two-factor/verify-totp", "two-factor/verify-backup-code",
  "email-otp/send-verification-otp", "email-otp/verify-email", "email-otp/request-password-reset", "email-otp/reset-password",
]);
/** These email whatever address they are given. */
const sendsEmail = new Set(["email-otp/send-verification-otp", "email-otp/request-password-reset", "sign-up/email"]);
/** Also needed by the web app, whose customers manage two-step sign-in themselves. */
const webAppPaths = new Set([...publicPaths, "two-factor/enable", "two-factor/disable", "two-factor/generate-backup-codes"]);
const refusal = (status: number, message: string) => Response.json({ message }, { status });

export async function answerPublicAuth(auth: Auth, request: Request, allow: Services["allow"], paths = publicPaths): Promise<Response> {
  const path = new URL(request.url).pathname.slice("/api/auth/".length);
  if (!paths.has(path)) return refusal(404, "Not found");
  const tooMany = () => refusal(429, "Too many attempts. Try again in a minute.");
  if (request.method === "POST" && !(await allow("SIGN_IN", request.headers.get("cf-connecting-ip") ?? "unknown"))) return tooMany();
  if (request.method === "POST" && sendsEmail.has(path)) {
    // Read just as the library will read it, so the limit counts the address that gets the email.
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return refusal(415, "Send JSON");
    const body = await request.clone().json().catch(() => null) as { email?: unknown } | null;
    if (typeof body?.email !== "string") return refusal(400, "Enter an email address");
    if (!(await allow("EMAIL_CODE", body.email.toLowerCase()))) return tooMany();
  }
  return auth.handler(request);
}

/** The same for the web app. The session token stays in the cookie, where scripts cannot read it. */
export async function answerWebAppAuth(auth: Auth, request: Request, allow: Services["allow"]): Promise<Response> {
  const path = new URL(request.url).pathname.slice("/api/auth/".length);
  const headers = cookieOnly(request.headers);
  const before = path.startsWith("two-factor/") ? await auth.api.getSession({ headers, query: { disableRefresh: true } }) : null;
  // Without two-step sign-in, a staff account's password alone would be enough to set it up on another phone.
  if (path === "two-factor/disable" && before?.user.roles) return refusal(403, "Staff accounts need two-step sign-in");
  const response = await answerPublicAuth(auth, new Request(request, { headers }), allow, webAppPaths);
  if (path === "two-factor/verify-totp" && before && response.ok) {
    // Any other session was opened with the password alone, and would now count as fully signed in.
    const cookie = cookiesOf(response).map((value) => value.split(";")[0]).join("; ");
    await auth.api.revokeOtherSessions({ headers: new Headers({ cookie: cookie || headers.get("cookie")! }) });
  }
  return withoutToken(response);
}

const cookieOnly = (headers: Headers): Headers => {
  const kept = new Headers(headers);
  kept.delete("authorization");
  return kept;
};

async function withoutToken(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.delete("set-auth-token");
  headers.delete("access-control-expose-headers");
  headers.delete("content-length");
  const text = await response.text();
  if (!text || !/json/.test(headers.get("content-type") ?? "")) return new Response(text || null, { status: response.status, headers });
  const body = JSON.parse(text) as { token?: string; session?: { token?: string } } | null;
  delete body?.token;
  delete body?.session?.token;
  return new Response(JSON.stringify(body), { status: response.status, headers });
}

/** Who a web app cookie belongs to, and the cookies that keep a session in use alive. Staff roles do not count here. */
export async function authenticateWebApp(auth: Auth, headers: Headers): Promise<{ principal: Principal | null; cookies: string[] }> {
  if (!headers.has("cookie")) return { principal: null, cookies: [] };
  const { response: session, headers: answer } = await auth.api.getSession({ headers: cookieOnly(headers), returnHeaders: true });
  return { principal: session && { subject: session.user.id, email: session.user.email, roles: [] }, cookies: answer.getSetCookie() };
}

/** API calls must carry a bearer token. Cookies are ignored, so another website cannot act for a visitor. */
export async function authenticateBearer(auth: Auth, headers: Headers): Promise<Principal | null> {
  const authorization = headers.get("authorization");
  return authorization?.startsWith("Bearer ") ? principalFrom(auth, { authorization }) : null;
}

/** The staff pages sign in with a cookie, and refuse any change that another website asks for. */
export async function authenticateCookie(auth: Auth, headers: Headers): Promise<Principal | null> {
  const cookie = headers.get("cookie");
  return cookie ? principalFrom(auth, { cookie }) : null;
}

/** Returns the refusal's code, or null when the call went through. */
async function refusalCode(response: Response): Promise<string | null> {
  if (response.ok) return null;
  if (response.status >= 500) throw new Error(`Sign-in failed with status ${response.status}.`);
  return ((await response.json().catch(() => null)) as { code?: string } | null)?.code ?? "UNKNOWN";
}
const cookiesOf = (response: Response): string[] => response.headers.getSetCookie();

/** Signs staff in and out with cookies that page scripts cannot read. */
export const staffSignIn = (auth: Auth): StaffSignIn => ({
  async signIn(email, password, headers) {
    const response = await auth.api.signInEmail({ body: { email, password }, headers, asResponse: true });
    if (await refusalCode(response)) return null;
    const { twoFactorRedirect } = await response.json() as { twoFactorRedirect?: boolean };
    return { needsCode: twoFactorRedirect === true, cookies: cookiesOf(response) };
  },
  async checkCode(code, headers) {
    const isBackup = !/^\d{6}$/.test(code);
    const response = isBackup ? await auth.api.verifyBackupCode({ body: { code }, headers, asResponse: true })
      : await auth.api.verifyTOTP({ body: { code }, headers, asResponse: true });
    const refused = await refusalCode(response);
    if (!refused) return { cookies: cookiesOf(response) };
    if (refused === "ACCOUNT_TEMPORARILY_LOCKED") return "locked";
    return refused === "INVALID_CODE" || refused === "INVALID_BACKUP_CODE" ? "wrong" : "expired";
  },
  async startTwoStep(password, headers) {
    const response = await auth.api.enableTwoFactor({ body: { password, method: "totp" }, headers, asResponse: true });
    if (await refusalCode(response)) return null;
    const { totpURI, backupCodes } = await response.json() as { totpURI: string; backupCodes: string[] };
    return { address: totpURI, backupCodes };
  },
  async finishTwoStep(code, headers) {
    const response = await auth.api.verifyTOTP({ body: { code }, headers, asResponse: true });
    if (await refusalCode(response)) return null;
    const cookies = cookiesOf(response);
    // Any other session was opened with the password alone, and would now count as fully signed in.
    const cookie = cookies.map((value) => value.split(";")[0]).join("; ");
    await auth.api.revokeOtherSessions({ headers: new Headers({ cookie }) });
    return cookies;
  },
  async sendPasswordCode(email, headers) {
    await refusalCode(await auth.api.requestPasswordResetEmailOTP({ body: { email }, headers, asResponse: true }));
  },
  resetPassword: async (email, code, password, headers) =>
    !(await refusalCode(await auth.api.resetPasswordEmailOTP({ body: { email, otp: code, password }, headers, asResponse: true }))),
  signOut: async (headers) => cookiesOf(await auth.api.signOut({ headers, asResponse: true })),
});

async function principalFrom(auth: Auth, headers: Record<string, string>): Promise<Principal | null> {
  const session = await auth.api.getSession({ headers: new Headers(headers) });
  if (!session) return null;
  const { id, email, roles, twoFactorEnabled } = session.user;
  const granted = roles.split(",").filter(Boolean);
  // Staff roles count only on an account with two-step sign-in.
  return { subject: id, email, roles: twoFactorEnabled ? granted : [], needsTwoStep: granted.length > 0 && !twoFactorEnabled };
}
