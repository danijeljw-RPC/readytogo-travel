import { createApp } from "./app.ts";
import { authenticateBearer, createAuth } from "./auth.ts";
import { sweepCheckouts } from "./booking/sweep.ts";
import type { BookingServices } from "./booking/payment.ts";
import { createPool, fromPool } from "./lib/db.ts";
import type { AirportCache } from "./search/places.ts";
import { connectSuppliers } from "./suppliers/index.ts";

const airports: AirportCache = new Map();

const bookingServices = (env: Env, pool: ReturnType<typeof createPool>, baseUrl: string): BookingServices => ({
  db: fromPool(pool),
  now: () => new Date(),
  suppliers: connectSuppliers({ liteApi: env.LITEAPI_PRIVATE_KEY, duffel: env.DUFFEL_ACCESS_TOKEN }, airports),
  payments: { baseUrl, detailsKey: env.PAYMENT_DETAILS_KEY, returnTargets: {} },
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
      ...bookingServices(env, pool, url.origin),
      authenticate: (headers) => authenticateBearer(auth, headers),
      allow: async (limit, key) => (await env[`LIMIT_${limit}`].limit({ key })).success,
    });
    const response = Promise.resolve(app.fetch(request, env, ctx));
    // Closing the browser must not stop a paid booking half way. The sweep finishes anything cut short.
    if (request.method !== "GET") ctx.waitUntil(response);
    return response;
  },

  async scheduled(_controller, env) {
    const pool = createPool(env.HYPERDRIVE.connectionString);
    try {
      await sweepCheckouts(bookingServices(env, pool, "https://api.readytogo.travel"));
    } finally {
      await pool.end();
    }
  },
} satisfies ExportedHandler<Env>;
