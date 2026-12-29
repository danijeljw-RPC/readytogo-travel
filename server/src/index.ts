import { createAdminApp } from "./admin/app.ts";
import { createApp } from "./app.ts";
import { answerPublicAuth, authenticateBearer, authenticateCookie, createAuth, staffSignIn } from "./auth.ts";
import { customerMessageSender } from "./email/bookings.ts";
import { alertSender, supportSender } from "./email/messages.ts";
import { emailSender } from "./email/send.ts";
import { type JobServices, runJobs } from "./jobs.ts";
import type { LimitName } from "./lib/api.ts";
import { createPool, fromPool } from "./lib/db.ts";
import { sweepRetention } from "./retention/sweep.ts";
import type { AirportCache } from "./search/places.ts";
import { connectSuppliers } from "./suppliers/index.ts";

/** In wrangler.jsonc; the other schedule runs every minute. */
const dailyCron = "17 15 * * *";

/** Where links in emails lead, whichever address or schedule sent them. */
const siteUrl = "https://api.readytogo.travel";
const staffUrl = "https://admin.readytogo.travel";

const airports: AirportCache = new Map();

const connect = (env: Env, pool: ReturnType<typeof createPool>, baseUrl: string): JobServices => {
  const db = fromPool(pool);
  const sendEmail = emailSender(env.EMAIL);
  return {
    db,
    now: () => new Date(),
    suppliers: connectSuppliers({ liteApi: env.LITEAPI_PRIVATE_KEY, duffel: env.DUFFEL_ACCESS_TOKEN }, airports),
    payments: { baseUrl, detailsKey: env.DATA_KEY, returnTargets: {} },
    support: { linkKey: env.DATA_KEY, send: supportSender(sendEmail, siteUrl) },
    sendCustomerMessage: customerMessageSender(sendEmail, db),
    sendAlert: alertSender(sendEmail, staffUrl),
    webhooks: {
      isLive: false,
      liteApiSecrets: [env.LITEAPI_WEBHOOK_SECRET, env.LITEAPI_WEBHOOK_PREVIOUS_SECRET].filter((secret) => secret !== undefined),
      duffelSecret: env.DUFFEL_WEBHOOK_SECRET ?? null,
    },
  };
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pool = createPool(env.HYPERDRIVE.connectionString);
    const auth = createAuth(pool, {
      secret: env.AUTH_SECRET, baseURL: url.origin, sendEmail: emailSender(env.EMAIL), waitUntil: (work) => ctx.waitUntil(work),
    });
    const services = {
      ...connect(env, pool, url.origin),
      allow: async (limit: LimitName, key: string) => (await env[`LIMIT_${limit}`].limit({ key })).success,
    };
    // The staff site has its own address, and answers nothing but its own pages.
    const isAdmin = url.hostname.startsWith("admin.");
    if (!isAdmin && url.pathname.startsWith("/api/auth/")) return answerPublicAuth(auth, request, services.allow);
    const app = isAdmin
      ? createAdminApp({ ...services, authenticate: (headers) => authenticateCookie(auth, headers) }, staffSignIn(auth))
      : createApp({ ...services, authenticate: (headers) => authenticateBearer(auth, headers) });
    const response = Promise.resolve(app.fetch(request, env, ctx));
    // Closing the browser must not stop a paid booking half way. The sweep finishes anything cut short.
    if (request.method !== "GET") ctx.waitUntil(response);
    return response;
  },

  async scheduled(controller, env) {
    const pool = createPool(env.HYPERDRIVE.connectionString);
    try {
      const services = connect(env, pool, siteUrl);
      if (controller.cron !== dailyCron) await runJobs(services);
      else if (env.RETENTION_ENABLED === "true") await sweepRetention(services);
    } finally {
      await pool.end();
    }
  },
} satisfies ExportedHandler<Env>;
