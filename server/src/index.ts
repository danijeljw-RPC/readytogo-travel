import { createApp } from "./app.ts";
import { authenticateBearer, createAuth } from "./auth.ts";
import { createPool, fromPool } from "./lib/db.ts";
import type { AirportCache } from "./search/places.ts";
import { connectSuppliers } from "./suppliers/index.ts";

const airports: AirportCache = new Map();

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
      db: fromPool(pool),
      now: () => new Date(),
      suppliers: connectSuppliers({ liteApi: env.LITEAPI_PRIVATE_KEY, duffel: env.DUFFEL_ACCESS_TOKEN }, airports),
      authenticate: (headers) => authenticateBearer(auth, headers),
      allow: async (limit, key) => (await env[`LIMIT_${limit}`].limit({ key })).success,
    });
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
