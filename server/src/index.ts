import { createApp } from "./app.ts";
import { authenticateBearer, createAuth } from "./auth.ts";
import { type JobServices, runJobs } from "./jobs.ts";
import { createPool, fromPool } from "./lib/db.ts";
import { sweepRetention } from "./retention/sweep.ts";
import type { AirportCache } from "./search/places.ts";
import { connectSuppliers } from "./suppliers/index.ts";

/** In wrangler.jsonc; the other schedule runs every minute. */
const dailyCron = "17 15 * * *";

const airports: AirportCache = new Map();

const connect = (env: Env, pool: ReturnType<typeof createPool>, baseUrl: string): JobServices => ({
  db: fromPool(pool),
  now: () => new Date(),
  suppliers: connectSuppliers({ liteApi: env.LITEAPI_PRIVATE_KEY, duffel: env.DUFFEL_ACCESS_TOKEN }, airports),
  payments: { baseUrl, detailsKey: env.DATA_KEY, returnTargets: {} },
  support: { linkKey: env.DATA_KEY, send: null },
  sendBookingChange: null,
  webhooks: {
    isLive: false,
    liteApiSecrets: [env.LITEAPI_WEBHOOK_SECRET, env.LITEAPI_WEBHOOK_PREVIOUS_SECRET].filter((secret) => secret !== undefined),
    duffelSecret: env.DUFFEL_WEBHOOK_SECRET ?? null,
  },
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pool = createPool(env.HYPERDRIVE.connectionString);
    const auth = createAuth(pool, { secret: env.AUTH_SECRET, baseURL: url.origin });
    if (url.pathname.startsWith("/api/auth/")) {
      const address = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (request.method === "POST" && !(await env.LIMIT_SIGN_IN.limit({ key: address })).success) {
        return Response.json({ message: "Too many attempts. Try again in a minute." }, { status: 429 });
      }
      return auth.handler(request);
    }
    const app = createApp({
      ...connect(env, pool, url.origin),
      authenticate: (headers) => authenticateBearer(auth, headers),
      allow: async (limit, key) => (await env[`LIMIT_${limit}`].limit({ key })).success,
    });
    const response = Promise.resolve(app.fetch(request, env, ctx));
    // Closing the browser must not stop a paid booking half way. The sweep finishes anything cut short.
    if (request.method !== "GET") ctx.waitUntil(response);
    return response;
  },

  async scheduled(controller, env) {
    const pool = createPool(env.HYPERDRIVE.connectionString);
    try {
      const services = connect(env, pool, "https://api.readytogo.travel");
      if (controller.cron !== dailyCron) await runJobs(services);
      else if (env.RETENTION_ENABLED === "true") await sweepRetention(services);
    } finally {
      await pool.end();
    }
  },
} satisfies ExportedHandler<Env>;
