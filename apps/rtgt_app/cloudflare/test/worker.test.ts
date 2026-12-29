import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";

const env = { API: { fetch: async (request: Request) => new Response(`api ${request.method} ${new URL(request.url).pathname}`) } } as unknown as Env;
const ask = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://app.example.com${path}`, init));
vi.mock("cloudflare:workers", () => ({ get env() { return env; } }));

describe("the web app's Worker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("passes API calls on as they are", async () => {
    expect(await (await ask("/api/v1/trips", { method: "POST", body: "{}" })).text()).toBe("api POST /api/v1/trips");
  });

  it("fetches extra letters without saying who asked", async () => {
    const asked = vi.fn(async (_url: string, _init?: RequestInit) => new Response("font", { headers: { "set-cookie": "a=b", "content-type": "font/woff2" } }));
    vi.stubGlobal("fetch", asked);
    const response = await ask("/fallback-fonts/notosanssc/v37/abc-DEF_1.4.woff2", { headers: { cookie: "secret=1", "accept-language": "zh" } });
    expect(await response.text()).toBe("font");
    expect(asked.mock.calls[0]![0]).toBe("https://fonts.gstatic.com/s/notosanssc/v37/abc-DEF_1.4.woff2");
    expect(asked.mock.calls[0]![1]?.headers).toBeUndefined();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toContain("immutable");
  });

  it("fetches nothing but fonts", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    for (const path of ["/fallback-fonts/", "/fallback-fonts/a/v1/x.js", "/fallback-fonts/%2e%2e/x.woff2", "/fallback-fonts/a//evil.woff2"]) {
      expect((await ask(path)).status, path).toBe(404);
    }
    expect((await ask("/fallback-fonts/a/v1/x.woff2", { method: "POST" })).status).toBe(404);
    expect(asked).not.toHaveBeenCalled();
  });
});
