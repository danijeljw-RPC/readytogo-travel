// Serves the customer web app at its own address. Files come from the assets; only the paths below reach this code.

import { env } from "cloudflare:workers";

const fontPath = /^\/fallback-fonts\/((?:[a-z0-9]+\/)+[\w.-]+\.(?:woff2|ttf|otf))$/i;

/** Letters the brand font lacks, such as Chinese. Google sees this Worker, never the customer. */
async function fallbackFont(path: string): Promise<Response> {
  const found = await fetch(`https://fonts.gstatic.com/s/${path}`, { cf: { cacheEverything: true, cacheTtl: 31_536_000 } });
  if (!found.ok) return new Response(null, { status: 404 });
  return new Response(found.body, {
    headers: {
      "content-type": found.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff",
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return env.API.fetch(request);
    const font = request.method === "GET" ? fontPath.exec(pathname)?.[1] : undefined;
    return font ? fallbackFont(font) : new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
