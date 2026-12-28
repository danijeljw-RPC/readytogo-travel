import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { PostgresDialect } from "kysely";
import type { Pool } from "pg";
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
  if (!authorization?.startsWith("Bearer ")) return null;
  const session = await auth.api.getSession({ headers: new Headers({ authorization }) });
  if (!session) return null;
  return {
    subject: session.user.id,
    email: session.user.email,
    roles: session.user.roles.split(",").filter(Boolean),
  };
}
