import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { artwork } from "../src/esim/artwork.ts";
import { testServices, useDatabase } from "./harness.ts";

// The app and the staff site show the same pictures. The server only ever names them.

const [folder, served] = ["../apps/rtgt_artwork/", "public/artwork/"];
const manifest = JSON.parse(readFileSync(`${folder}manifest.json`, "utf8")) as {
  version: number; sources: Record<string, { licence: string; attribution: string }>; retired: Record<string, string>; assets: Record<string, { file: string; label: string; source: string }>;
};

describe("eSIM pictures", () => {
  const database = useDatabase();

  it("are the same in the manifest, on the server and in the folder", () => {
    expect(Object.fromEntries(Object.entries(manifest.assets).map(([key, { label }]) => [key, label]))).toEqual(artwork);
    for (const [key, { file, label, source }] of Object.entries(manifest.assets)) {
      expect(key).toMatch(/^(flag|region|collection|cruise|fallback)\.[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(file).toBe(`${key.replace(".", "/")}.svg`);
      expect(label).not.toBe("");
      expect(manifest.sources[source]?.licence, key).toBeTruthy();
      // The staff site serves the same files.
      expect(existsSync(`${served}${file}`), file).toBe(true);
    }
    const files = readdirSync(`${folder}assets`, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".svg"));
    expect(files.sort()).toEqual(Object.values(manifest.assets).map(({ file }) => file).sort());
    for (const [retired, now] of Object.entries(manifest.retired)) expect([retired in manifest.assets, now in manifest.assets], retired).toEqual([false, true]);
  });

  it("hold no scripts, links or pictures from elsewhere", () => {
    for (const { file } of Object.values(manifest.assets)) {
      expect(readFileSync(`${folder}assets/${file}`, "utf8"), file).not.toMatch(/<(script|image|foreignObject|style|a)\b|\son\w+=|(href|src)="(?!#)|url\((?!#)/i);
    }
  });

  it("exist for every country, region and collection that we start with", async () => {
    const used = await database.db.query<{ key: string }>("select asset_key as key from esim.places union select asset_key from esim.place_groups");
    expect(used.length).toBeGreaterThan(250);
    expect(used.filter(({ key }) => !Object.hasOwn(artwork, key))).toEqual([]);
  });

  it("can be seen and chosen by staff", async () => {
    const services = testServices(database.db);
    const as = (...roles: string[]) => createAdminApp({ ...services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles, needsTwoStep: false }) }, {} as StaffSignIn);
    const get = async (path: string, app = as("esim-editor")) => { const answer = await app.request(`http://admin.example/staff/esims/places${path}`); return { status: answer.status, html: await answer.text() }; };
    const all = (await get("/pictures")).html;
    for (const [key, { file }] of Object.entries(manifest.assets)) expect(all, key).toContain(`src="/artwork/${file}"`);
    const { html } = await get("/countries/AU");
    expect(html).toMatch(/<img class="artwork" src="\/artwork\/flag\/au\.svg" alt="Flag of Australia"[\s\S]*<option value="flag\.au" selected>Flag of Australia</);
    expect((await get("/pictures", as("finance"))).status).toBe(403);
  });
});
