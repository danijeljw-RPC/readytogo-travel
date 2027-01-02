import { WorkerEntrypoint } from "cloudflare:workers";
import { createAdminApp } from "./admin/app.ts";
import { createApp } from "./app.ts";
import { answerPublicAuth, authenticateBearer, authenticateCookie, createAuth, createCustomerAuth, staffSignIn } from "./auth.ts";
import { createCustomerApp } from "./customer-app.ts";
import { recordBounces } from "./email/bounces.ts";
import { customerMessageSender } from "./email/bookings.ts";
import { alertSender, esimClaimSender, payoutCodeSender, supportSender } from "./email/messages.ts";
import { emailSender } from "./email/send.ts";
import { readRates } from "./fx/rates.ts";
import { createStripe } from "./esim/stripe.ts";
import { createEsimGoClient, ESIM_GO } from "./esim/esim-go.ts";
import { type JobServices, runJobs } from "./jobs.ts";
import type { DataKeys, LimitName } from "./lib/api.ts";
import { createPool, fromPool } from "./lib/db.ts";
import { sweepRetention } from "./retention/sweep.ts";
import { lockOldTickets } from "./support/tickets.ts";
import type { AirportCache } from "./search/places.ts";
import { connectSuppliers } from "./suppliers/index.ts";

/** In wrangler.jsonc; the other schedule runs every minute. */
const dailyCron = "17 15 * * *";
const ticketLockCron = "0 */6 * * *";

const airports: AirportCache = new Map();

/** The local demo prints emails and sends none, so any address will do there. */
const senderFor = (env: Env) => emailSender(env.EMAIL, { isDemo: env.LOCAL_DEMO === "true" });

const connect = (env: Env, pool: ReturnType<typeof createPool>): JobServices => {
  const db = fromPool(pool);
  const sendEmail = senderFor(env);
  const dataKeys: DataKeys = env.PREVIOUS_DATA_KEY ? [env.DATA_KEY, env.PREVIOUS_DATA_KEY] : [env.DATA_KEY];
  const suppliers = connectSuppliers({ liteApi: env.LITEAPI_PRIVATE_KEY, duffel: env.DUFFEL_ACCESS_TOKEN, sellsDuffel: env.SELL_DUFFEL_FLIGHTS === "true" }, airports);
  return {
    db,
    now: () => new Date(),
    files: env.ATTACHMENTS,
    suppliers,
    payments: { baseUrl: env.API_ORIGIN, dataKeys, returnTargets: { app: `${env.APP_ORIGIN}/bookings/{checkoutId}` }, cancelTargets: { app: `${env.APP_ORIGIN}/trips/{tripId}` }, homeUrl: `${env.APP_ORIGIN}/trips` },
    support: { linkKeys: dataKeys, send: supportSender(sendEmail, env.API_ORIGIN) },
    sendCustomerMessage: customerMessageSender(sendEmail, db, `${env.APP_ORIGIN}/esims/mine`, { environment: suppliers.environment, now: () => new Date() }),
    sendPayoutCode: payoutCodeSender(sendEmail),
    sendAlert: alertSender(sendEmail, env.ADMIN_ORIGIN),
    registrationOpen: false,
    couponsEnabled: env.COUPONS_ENABLED === "true",
    rewardsEnabled: env.REWARDS_ENABLED === "true",
    payoutsEnabled: env.PAYOUTS_ENABLED === "true",
    pointsAtCheckoutEnabled: env.POINTS_AT_CHECKOUT_ENABLED === "true",
    esimsEnabled: env.ESIMS_ENABLED === "true",
    esimCruisesEnabled: env.ESIM_CRUISES_ENABLED === "true",
    esimTopUpsEnabled: env.ESIM_TOP_UPS_ENABLED === "true",
    // The key is for a test account until the approvals in ADR-0018 are recorded.
    esims: {
      account: { issuer: ESIM_GO, account: "main", environment: "Test" },
      client: env.ESIM_GO_API_KEY ? createEsimGoClient((url, init) => fetch(url, init), env.ESIM_GO_API_KEY) : null,
      readEveryHours: Number(env.ESIM_READ_EVERY_HOURS) || 0,
      isBuyingOn: env.ESIM_BUYING_ENABLED === "true",
    },
    esimPayments: {
      // Live keys do nothing until the code says so, once the approvals in ADR-0018 are recorded.
      stripe: createStripe((url, init) => fetch(url, init), { secretKey: env.STRIPE_SECRET_KEY, publishableKey: env.STRIPE_PUBLISHABLE_KEY, mode: "test" }),
      returnTargets: { app: `${env.APP_ORIGIN}/esims/orders/{orderId}` },
    },
    esimClaims: { claimUrl: `${env.APP_ORIGIN}/esims/claim`, send: esimClaimSender(sendEmail) },
    fx: { fetch: env.EXCHANGE_RATES_ENABLED === "true" ? (url, init) => fetch(url, init) : null },
    webhooks: {
      isLive: false,
      liteApiSecrets: [env.LITEAPI_WEBHOOK_SECRET, env.LITEAPI_WEBHOOK_PREVIOUS_SECRET].filter((secret) => secret !== undefined),
      liteApiSigningSecrets: [env.LITEAPI_WEBHOOK_SIGNING_SECRET, env.LITEAPI_WEBHOOK_PREVIOUS_SIGNING_SECRET].filter((secret) => secret !== undefined),
      duffelSecret: env.DUFFEL_WEBHOOK_SECRET ?? null,
      stripeSecrets: [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_WEBHOOK_PREVIOUS_SECRET].filter((secret) => secret !== undefined),
      esimGoKeys: env.ESIM_GO_API_KEY ? [env.ESIM_GO_API_KEY] : [],
    },
  };
};

const allowWith = (env: Env) => async (limit: LimitName, key: string) => (await env[`LIMIT_${limit}`].limit({ key })).success;

/** Closing the browser must not stop a paid booking half way. The sweep finishes anything cut short. */
const finish = (request: Request, response: Promise<Response>, ctx: ExecutionContext) => {
  if (request.method !== "GET") ctx.waitUntil(response);
  return response;
};

/** Only the customer web app's Worker can call this, through its service binding. */
export class CustomerApp extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const { env, ctx } = this;
    const registrationOpen = env.REGISTRATION_OPEN === "true";
    const pool = createPool(env.HYPERDRIVE.connectionString);
    const answer = createCustomerApp({
      services: { ...connect(env, pool), allow: allowWith(env), registrationOpen },
      auth: createCustomerAuth(pool, {
        secret: env.AUTH_SECRET, baseURL: env.APP_ORIGIN, allowSignUp: registrationOpen,
        sendEmail: senderFor(env), waitUntil: (work) => ctx.waitUntil(work),
      }),
      origin: env.APP_ORIGIN,
    });
    return finish(request, answer(request), ctx);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pool = createPool(env.HYPERDRIVE.connectionString);
    const auth = createAuth(pool, {
      secret: env.AUTH_SECRET, baseURL: url.origin, sendEmail: senderFor(env), waitUntil: (work) => ctx.waitUntil(work),
    });
    const services = { ...connect(env, pool), allow: allowWith(env) };
    // The staff site has its own address, and answers nothing but its own pages.
    const isAdmin = url.hostname.startsWith("admin.");
    if (!isAdmin && url.pathname.startsWith("/api/auth/")) return answerPublicAuth(auth, request, services.allow);
    const app = isAdmin
      ? createAdminApp({ ...services, authenticate: (headers) => authenticateCookie(auth, headers) }, staffSignIn(auth))
      : createApp({ ...services, authenticate: (headers) => authenticateBearer(auth, headers) });
    return finish(request, Promise.resolve(app.fetch(request, env, ctx)), ctx);
  },

  async scheduled(controller, env) {
    const pool = createPool(env.HYPERDRIVE.connectionString);
    try {
      const services = connect(env, pool);
      if (controller.cron === ticketLockCron) {
        // The bank has new rates once a day, in the afternoon.
        await readRates(services);
        await lockOldTickets(services);
      }
      else if (controller.cron !== dailyCron) await runJobs(services);
      else if (env.RETENTION_ENABLED === "true") await sweepRetention(services);
    } finally {
      await pool.end();
    }
  },

  /** Emails that did not arrive. */
  async queue(batch, env) {
    const pool = createPool(env.HYPERDRIVE.connectionString);
    try {
      await recordBounces(connect(env, pool), batch.messages);
    } finally {
      await pool.end();
    }
  },
} satisfies ExportedHandler<Env>;
