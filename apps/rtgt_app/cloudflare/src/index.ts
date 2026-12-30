// Serves the customer web app at its own address. Files come from the assets; only the paths below reach this code.

import { env } from "cloudflare:workers";

const picturePath = /^\/hotel-pictures\/((?:[\w-]+\/)*[\w.-]+\.(?:jpe?g|png|webp))$/i;
const fontPath = /^\/fallback-fonts\/((?:[a-z0-9]+\/)+[\w.-]+\.(?:woff2|ttf|otf))$/i;

/** A file from another site. That site sees this Worker, never the customer. */
async function passOn(address: string, kind: RegExp, seconds: number): Promise<Response> {
  const found = await fetch(address, { headers: { "user-agent": "ReadyToGoTravel" }, cf: { cacheEverything: true, cacheTtl: seconds } });
  const type = found.headers.get("content-type") ?? "application/octet-stream";
  if (!found.ok || !kind.test(type)) return new Response(null, { status: 404 });
  return new Response(found.body, {
    headers: { "content-type": type, "cache-control": `public, max-age=${seconds}, immutable`, "x-content-type-options": "nosniff" },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return env.API.fetch(request);
    if (request.method === "GET") {
      // Letters the brand font lacks, such as Chinese.
      const font = fontPath.exec(pathname)?.[1];
      if (font) return passOn(`https://fonts.gstatic.com/s/${font}`, /^(font|application)\//, 31_536_000);
      const picture = picturePath.exec(pathname)?.[1];
      if (picture) return passOn(`https://static.cupid.travel/${picture}`, /^image\/(jpeg|png|webp)/, 604_800);
    }
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
