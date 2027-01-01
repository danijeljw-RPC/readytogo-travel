import type { EsimClaimSettings } from "../esim/claims.ts";
import type { EsimSettings } from "../esim/imports.ts";
import type { EsimPaymentSettings } from "../esim/payments.ts";
import type { FxSettings } from "../fx/rates.ts";
import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";
import type { SendCustomerMessage } from "../booking/customer-messages.ts";
import type { SendPayoutCode } from "../rewards/payouts.ts";
import type { SendStaffAlert } from "../support/alerts.ts";
import type { SendSupportMessage } from "../support/notifications.ts";
import type { Suppliers } from "../suppliers/index.ts";
import type { Db } from "./db.ts";
import { isUuid } from "./ids.ts";
import { Problem, requestFailed } from "./problem.ts";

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

/** The key in use, then the one before it while it is being changed. */
export type DataKeys = readonly [current: string, previous?: string];

export interface PaymentSettings {
  /** Where the hosted payment page is served. */
  baseUrl: string;
  /** Encrypts what a waiting payment still needs. */
  dataKeys: DataKeys;
  /**
   * Named places a customer may be sent after paying; "{checkoutId}" is replaced. Clients pick a
   * name, never an address, so the payment page cannot be used to send people elsewhere.
   */
  returnTargets: Record<string, string>;
  /** Where the same names lead after giving up; "{tripId}" is replaced. */
  cancelTargets?: Record<string, string>;
  /** Where the name at the top of the payment pages leads: the customer's trips. */
  homeUrl?: string;
}

/** A private place for files. Cloudflare's R2 buckets fit it. */
export interface FileStore {
  put(key: string, body: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream } | null>;
  delete(key: string): Promise<void>;
}

/** Everything a request needs from outside. Built per request, so nothing leaks between callers. */
export interface Services {
  db: Db;
  now: () => Date;
  authenticate: (headers: Headers) => Promise<Principal | null>;
  suppliers: Suppliers;
  /** What customers send with their requests for help. */
  files: FileStore;
  payments: PaymentSettings;
  support: {
    /** Derives the links sent to guests. */
    linkKeys: DataKeys;
    /** Null until an email sender is connected. */
    send: SendSupportMessage | null;
  };
  /** Null until an email sender is connected. */
  sendCustomerMessage: SendCustomerMessage | null;
  /** Emails the code that confirms a payout. It is sent at once, and never waits anywhere. Null until an email sender is connected. */
  sendPayoutCode: SendPayoutCode | null;
  /** Tells the support mailbox what is new. Null until an email sender is connected. */
  sendAlert: SendStaffAlert | null;
  /** Without its secret, a supplier's webhook address does not exist. */
  webhooks: { isLive: boolean; liteApiSecrets: readonly string[]; /** Empty until Nuitée signs its events. */ liteApiSigningSecrets: readonly string[]; duffelSecret: string | null; /** For eSIMs. */ stripeSecrets: readonly string[]; /** What eSIM Go signs with: our API keys there. */ esimGoKeys: readonly string[] };
  /** Whether new customers can create an account here. */
  registrationOpen: boolean;
  /** Whether coupons can be issued and used. Bookings that already used one keep working without it. */
  couponsEnabled: boolean;
  /** Whether customers see the points programme, can join it and earn. Points already earned go on without it. */
  rewardsEnabled: boolean;
  /** Whether customers can ask for their points as cash, while the programme is on too. Payouts already asked for go on without it. */
  payoutsEnabled: boolean;
  /** Whether members can use points at checkout, while the programme is on too. Points already held for a booking go on without it. */
  pointsAtCheckoutEnabled: boolean;
  /** Whether customers can see and buy eSIMs. Those already sold go on without it. */
  esimsEnabled: boolean;
  /** Whether customers can say that they go on a cruise, while eSIMs are on sale too. */
  esimCruisesEnabled: boolean;
  /** Whether customers can put another plan on an eSIM, while eSIMs are on sale too. What was paid for is delivered without it. */
  esimTopUpsEnabled: boolean;
  /** Where the eSIM catalogue comes from. */
  esims: EsimSettings;
  /** Our own Stripe account, which takes the money for eSIMs and nothing else. */
  esimPayments: EsimPaymentSettings;
  /** How customers pass an eSIM on to somebody who travels with them. */
  esimClaims: EsimClaimSettings;
  /** Where exchange rates come from. */
  fx: FxSettings;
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

/** Reads a file, and stops as soon as it is too big. Returns null then. */
export async function readFile(c: Ctx, maximum: number): Promise<Uint8Array | null> {
  if (Number(c.req.header("content-length") ?? 0) > maximum) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of c.req.raw.body ?? []) {
    size += chunk.byteLength;
    if (size > maximum) return null;
    chunks.push(chunk);
  }
  const file = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    file.set(chunk, at);
    at += chunk.byteLength;
  }
  return file;
}

/** A UUID from the path. Anything else is an address that does not exist. */
export const pathId = (c: Ctx, name: string): string => {
  const value = c.req.param(name) ?? "";
  if (!isUuid(value)) throw requestFailed(404);
  return value.toLowerCase();
};

/** What the caller sends again when it repeats a request. */
export const idempotencyKey = (c: Ctx): string => {
  const key = c.req.header("idempotency-key") ?? "";
  if (!key.trim() || key.length > 255) throw new Problem(400, "idempotency_key_required", "Idempotency key required");
  return key;
};
