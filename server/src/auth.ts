import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { PostgresDialect } from "kysely";
import type { Pool } from "pg";
import type { StaffSignIn } from "./admin/app.ts";
import type { Principal } from "./lib/api.ts";

export interface AuthSettings {
  secret: string;
  baseURL: string;
  /** Only the account script turns this on. The public sign-up address stays closed. */
  allowSignUp?: boolean;
}

export const createAuth = (pool: Pool, settings: AuthSettings) =>
  betterAuth({
    secret: settings.secret,
    baseURL: settings.baseURL,
    database: { dialect: new PostgresDialect({ pool }), type: "postgres", schemaName: "auth" },
    emailAndPassword: { enabled: true, disableSignUp: !settings.allowSignUp, minPasswordLength: 12 },
    user: {
      additionalFields: {
        // Comma-separated. "input: false" means nobody can grant themselves a role.
        roles: { type: "string", required: true, defaultValue: "", input: false },
      },
    },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    plugins: [bearer()],
  });

export type Auth = ReturnType<typeof createAuth>;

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

/** Signs staff in and out with cookies that page scripts cannot read. */
export const staffSignIn = (auth: Auth): StaffSignIn => ({
  async signIn(email, password, headers) {
    const response = await auth.api.signInEmail({ body: { email, password }, headers, asResponse: true });
    if (response.ok) return response.headers.getSetCookie();
    if (response.status < 500) return null;
    throw new Error(`Sign-in failed with status ${response.status}.`);
  },
  signOut: async (headers) => (await auth.api.signOut({ headers, asResponse: true })).headers.getSetCookie(),
});

async function principalFrom(auth: Auth, headers: Record<string, string>): Promise<Principal | null> {
  const session = await auth.api.getSession({ headers: new Headers(headers) });
  if (!session) return null;
  return {
    subject: session.user.id,
    email: session.user.email,
    roles: session.user.roles.split(",").filter(Boolean),
  };
}
