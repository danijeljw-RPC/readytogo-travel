import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { Miniflare } from "miniflare";
import { unstable_getMiniflareWorkerOptions, unstable_splitSqlQuery } from "wrangler";

const root = new URL("../", import.meta.url).pathname;
const origin = "https://readytogo.travel";
let site;
let db;

const migrate = async (name) => {
  for (const statement of unstable_splitSqlQuery(readFileSync(`${root}migrations/${name}.sql`, "utf8"))) await db.prepare(statement).run();
};
const rows = async () => (await db.prepare("SELECT * FROM launch_signups ORDER BY id").all()).results;
const fetch = (path, init) => site.dispatchFetch(origin + path, { redirect: "manual", ...init });
const signUp = (body) => fetch("/api/subscribe", { method: "POST", body: JSON.stringify({ site: "app", ...body }) });
const link = async (email) => `/unsubscribe/?token=${(await rows()).find((row) => row.email === email).unsubscribe_token}`;

before(async () => {
  const { workerOptions } = unstable_getMiniflareWorkerOptions(`${root}wrangler.jsonc`);
  site = new Miniflare({ ...workerOptions, modules: true, scriptPath: `${root}src/index.js` });
  db = await site.getD1Database("DB");
});
after(() => site.dispose());
beforeEach(async () => {
  await db.prepare("DROP TABLE IF EXISTS launch_signups").run();
  await migrate("0001_signups");
  await db.prepare("INSERT INTO launch_signups (email, site) VALUES ('early@example.com', 'app'), ('early@example.com', 'corporate'), ('other@example.com', 'app')").run();
  await migrate("0002_unsubscribe");
});

test("signing up saves an address once, with its own unsubscribe link", async () => {
  assert.equal((await signUp({ email: " New@Example.com " })).status, 200);
  const first = await link("new@example.com");
  assert.match(first, /token=[0-9a-f]{32}$/);
  assert.equal((await signUp({ email: "new@example.com" })).status, 200);
  assert.equal(await link("new@example.com"), first);
  assert.equal(new Set((await rows()).map((row) => row.unsubscribe_token)).size, 4);
});

test("signing up refuses bad addresses and ignores bots", async () => {
  assert.equal((await signUp({ email: "nope" })).status, 400);
  assert.equal((await signUp({ email: "a@example.com", site: "else" })).status, 400);
  assert.equal((await signUp({ email: "bot@example.com", company: "x" })).status, 200);
  assert.equal((await fetch("/api/subscribe")).status, 405);
  assert.equal((await rows()).length, 3);
});

test("opening the link only asks", async () => {
  const response = await fetch(await link("early@example.com"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(await response.text(), /<form method="post">/);
  assert.equal((await rows()).length, 3);
});

test("confirming removes every signup of that address, and nobody else's", async () => {
  const path = await link("early@example.com");
  for (let time = 0; time < 2; time++) {
    const response = await fetch(path, { method: "POST", body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /You’re unsubscribed/);
    assert.deepEqual((await rows()).map((row) => row.email), ["other@example.com"]);
  }
  assert.equal((await signUp({ email: "early@example.com" })).status, 200);
  assert.notEqual(await link("early@example.com"), path);
});

test("a broken link never says it worked", async () => {
  for (const path of ["/unsubscribe", "/unsubscribe/", "/unsubscribe/?token=abc", "/unsubscribe/?token=%27%20or%201=1"]) {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(path, { method });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.match(await response.text(), /Wrong turn/);
    }
  }
  assert.equal((await rows()).length, 3);
});

test("says so when it could not unsubscribe", async () => {
  await db.prepare("DROP TABLE launch_signups").run();
  const response = await fetch(`/unsubscribe/?token=${"a".repeat(32)}`, { method: "POST" });
  assert.equal(response.status, 500);
  assert.match(await response.text(), /We couldn’t unsubscribe you right now/);
});

test("serves its pages", async () => {
  for (const path of ["/", "/help/", "/about/", "/how-it-works/"]) assert.equal((await fetch(path)).status, 200, path);
  assert.equal((await fetch("/nothing-here")).status, 404);
});
