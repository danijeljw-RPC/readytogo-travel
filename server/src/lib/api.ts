import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";
import type { SendCustomerMessage } from "../booking/customer-messages.ts";
import type { SendStaffAlert } from "../support/alerts.ts";
import type { SendSupportMessage } from "../support/notifications.ts";
import type { Suppliers } from "../suppliers/index.ts";
import type { Db } from "./db.ts";
import { isUuid } from "./ids.ts";
import { requestFailed } from "./problem.ts";

/** The signed-in person. */
export interface Principal {
  subject: string;
  email: string | null;
  roles: readonly string[];
  /** Has staff roles, but cannot use them until two-step sign-in is set up. */
  needsTwoStep?: boolean;
}

export type LimitName =
  | "PUBLIC_API" | "SEARCH" | "CHECKOUT" | "WEBHOOK" | "SUPPORT"
  | "SUPPORT_GUEST" | "SUPPORT_GUEST_ADDRESS" | "TICKET_CREATE" | "SIGN_IN" | "EMAIL_CODE";

export interface PaymentSettings {
  /** Where the hosted payment page is served. */
  baseUrl: string;
  /** Encrypts what a waiting payment still needs. */
  detailsKey: string;
  /**
   * Named places a customer may be sent after paying; "{checkoutId}" is replaced. Clients pick a
   * name, never an address, so the payment page cannot be used to send people elsewhere.
   */
  returnTargets: Record<string, string>;
  /** Where the same names lead after giving up; "{tripId}" is replaced. */
  cancelTargets?: Record<string, string>;
}

/** Everything a request needs from outside. Built per request, so nothing leaks between callers. */
export interface Services {
  db: Db;
  now: () => Date;
  authenticate: (headers: Headers) => Promise<Principal | null>;
  suppliers: Suppliers;
  payments: PaymentSettings;
  support: {
    /** Derives the links sent to guests. */
    linkKey: string;
    /** Null until an email sender is connected. */
    send: SendSupportMessage | null;
  };
  /** Null until an email sender is connected. */
  sendCustomerMessage: SendCustomerMessage | null;
  /** Tells the support mailbox what is new. Null until an email sender is connected. */
  sendAlert: SendStaffAlert | null;
  /** Without its secret, a supplier's webhook address does not exist. */
  webhooks: { isLive: boolean; liteApiSecrets: readonly string[]; duffelSecret: string | null };
  /** Whether new customers can create an account here. */
  registrationOpen: boolean;
  /** Returns false when the caller has used up the named limit. */
  allow: (limit: LimitName, key: string) => Promise<boolean>;
}

export interface AppEnv {
  Variables: { services: Services; correlationId: string; principal: Principal | null };
}
export type Ctx = Context<AppEnv>;

export const signedIn = (c: Ctx): Principal => {
  const principal = c.get("principal");
  if (!principal) throw requestFailed(401);
  return principal;
};

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  signedIn(c);
  await next();
};

export const requireRole = (role: string): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (!signedIn(c).roles.includes(role)) throw requestFailed(403);
  await next();
};

export const clientAddress = (c: Ctx): string => c.req.header("cf-connecting-ip") ?? "unknown";

/** One allowance per signed-in customer, otherwise per address. */
export const callerKey = (c: Ctx): string => {
  const principal = c.get("principal");
  return principal ? `sub:${principal.subject}` : `direct:${clientAddress(c)}`;
};

export const limited = (name: LimitName, key: (c: Ctx) => string = callerKey): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    if (!(await c.get("services").allow(name, key(c)))) throw requestFailed(429);
    await next();
  };

/** Reads a JSON body. Unknown fields are refused so callers cannot send data we do not want to hold. */
export async function readBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.output<T>> {
  if (!/^application\/([\w.-]+\+)?json\b/i.test(c.req.header("content-type") ?? "")) throw requestFailed(415);
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw requestFailed(400);
  return parsed.data;
}

/** A UUID from the path. Anything else is an address that does not exist. */
export const pathId = (c: Ctx, name: string): string => {
  const value = c.req.param(name) ?? "";
  if (!isUuid(value)) throw requestFailed(404);
  return value.toLowerCase();
};
