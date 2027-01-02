import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { messages } from "../src/admin/rewards.ts";
import type { Services } from "../src/lib/api.ts";
import type { Db } from "../src/lib/db.ts";
import { addEntry, adjust, balanceOf, exposure } from "../src/rewards/ledger.ts";
import { join, leave } from "../src/rewards/members.ts";
import { smallestUseAt } from "../src/rewards/redemption-settings.ts";
import { isRunningAt, publishRule, publishTerms, publishValue, ruleAt, type RuleInput, setRunning } from "../src/rewards/settings.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";

/** Every way to write to the log. */
const logs = (Object.keys(console) as (keyof Console)[]).filter((name) => typeof console[name] === "function" && name !== "Console")
  .map((name) => vi.spyOn(console, name as "log").mockImplementation(() => {}));

const origin = "https://admin.example.test";
const area = "/staff/rewards";
const manager = ["rewards-manager"];
const both = ["support-agent", "rewards-manager"];
const start = new Date("2026-12-28T08:00:00.000Z");
const minute = 60_000;

describe("the staff points pages", () => {
  const database = useDatabase();
  let services: Services;
  let now = start;
  beforeEach(async () => {
    now = start;
    for (const log of logs) log.mockClear();
    await database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, rewards.programme_changes, rewards.point_values, rewards.terms,
      rewards.earning_rules, rewards.earning_settings, rewards.payout_channels, rewards.redemption_settings, rewards.members, consumer.customers, auth."user" cascade`);
    services = { ...testServices(database.db), now: () => now };
  });

  const site = (roles: string[] | null = manager, subject = "staff-1") => {
    const app = createAdminApp({ ...services, authenticate: async () => roles && { subject, email: "staff@example.com", roles } }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}, from: string | null = origin) => read(await app.request(origin + path, {
        method: "POST", body: new URLSearchParams(form), headers: from === null ? {} : { origin: from },
      })),
    };
  };
  const plain = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  const hidden = (page: string): Record<string, string> =>
    Object.fromEntries([...page.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map(([, name, value]) => [name!, plain(value!)]));
  /** What a form shows in its fields, chosen options included. */
  const shown = (page: string): Record<string, string> => Object.fromEntries([
    ...[...page.matchAll(/<input id="(\w+)" name="\1"[^>]*? value="([^"]*)"/g)].map(([, name, value]) => [name!, plain(value!)]),
    ...[...page.matchAll(/<input type="radio" name="(\w+)" value="(\w+)" checked>/g)].map(([, name, value]) => [name!, value!]),
    ...[...page.matchAll(/<input type="checkbox" name="(\w+)" value="(\w+)"( checked)?>/g)].map(([, name, value, checked]) => [name!, checked ? value! : ""]),
    ...[...page.matchAll(/<textarea id="(\w+)"[^>]*>([^<]*)<\/textarea>/g)].map(([, name, value]) => [name!, plain(value!)]),
  ]);
  const text = (html: string) => plain(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  const fact = (page: string, name: string) => {
    const found = new RegExp(`<dt>${name.replace(/[()]/g, "\\$&")}</dt><dd>(.*?)</dd>`, "s").exec(page)?.[1];
    return found === undefined ? undefined : text(found);
  };
  /** The rows of the table under this heading, or of the first one, each as heading and text. */
  const rows = (page: string, heading = "") => {
    const table = page.slice(page.indexOf(heading)).split("</table>")[0]!;
    return [...table.matchAll(/<tr>(<td.*?)<\/tr>/gs)].map(([, cells]) =>
      Object.fromEntries([...cells!.matchAll(/<td data-label="([^"]*)"><div>(.*?)<\/div><\/td>/gs)].map(([, name, value]) => [name!, text(value!)])));
  };

  const addCustomer = async (email: string | null = null) => {
    const [id, subject] = [randomUUID(), randomUUID()];
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [id, subject, now]);
    if (email) await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, 'Customer', $2, true, '')`, [subject, email]);
    return id;
  };
  const rule = (change: Partial<RuleInput> = {}) =>
    publishRule(services, "staff-1", { product: "Hotel", provider: null, percentage: 2, maximumPoints: null, startsAt: null, reason: "Test", ...change }, randomUUID());
  const value = (pointsPerAud: number) => publishValue(services, "staff-1", { pointsPerAud, reason: "Test" }, randomUUID());
  const terms = (body = "Terms") => publishTerms(services, "staff-1", { body, reason: "Test" }, randomUUID());
  const launch = async () => {
    for (const result of [await rule(), await value(100), await terms(), await setRunning(services, "staff-1", { isRunning: true, reason: "Test" }, randomUUID())]) {
      expect(result).toMatchObject({ ok: true });
    }
  };
  const addMember = async (email: string | null = null) => {
    const id = await addCustomer(email);
    expect(await join(services, id, 1)).toEqual({ ok: true });
    return id;
  };
  /** Puts an entry in the ledger as a job or a payout would. Points are held for a payout of their own. */
  const add = (customerId: string, kind: string, { pending = 0, available = 0, reserved = 0 }) => database.db.transaction(async (tx) => {
    const payoutId = kind === "Reserved" ? randomUUID() : null;
    if (payoutId) await tx.run(
      `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient)
       values ($1, $2, 'key', 'Requested', 'PayPal', $3, 100, 0, $4, 1, $5, 'M', 'm', 'x')`, [payoutId, customerId, reserved, reserved / 100, now]);
    await tx.run(
      `insert into rewards.entries (customer_id, number, kind, pending, available, reserved, payout_id, dedupe_key, created_at)
       values ($1, (select count(*) + 1 from rewards.entries where customer_id = $1), $2, $3, $4, $5, $6, $7, $8)`, [customerId, kind, pending, available, reserved, payoutId, randomUUID(), now]);
  });
  /** The figures of issue #109, spread over three members. */
  const addFixture = async () => {
    await launch();
    const [first, second, third] = [await addMember("first@example.com"), await addMember(), await addMember()];
    await add(first, "Available", { available: 6_000_000 });
    await add(second, "Available", { available: 2_625_000 });
    await add(second, "Reserved", { available: -125_000, reserved: 125_000 });
    await add(second, "Pending", { pending: 400_000 });
    await add(third, "Pending", { pending: 2_000_000 });
    return { first, second, third };
  };

  describe("what is owed", () => {
    const figures = { members: 3, available: 8_500_000, pending: 2_400_000, reserved: 125_000, reservedAud: 1_250, belowZero: 0, pointsPerAud: 100 };

    it("adds up all members in one statement", async () => {
      const { first } = await addFixture();
      let statements = 0;
      const counted: Db = {
        ...database.db, one: (sql, values) => { statements++; return database.db.one(sql, values); }, query: (sql, values) => { statements++; return database.db.query(sql, values); },
      };
      expect(await exposure(counted, now)).toEqual({ asOf: now, ...figures });
      expect(statements).toBe(1);
      await add(first, "Reserved", { available: -5_000, reserved: 5_000 });
      expect(await exposure(database.db, now)).toMatchObject({ available: 8_495_000, reserved: 130_000 });
    });

    it("counts a balance below zero as nothing, and apart", async () => {
      const { third } = await addFixture();
      await add(third, "Reversed", { available: -700 });
      expect(await exposure(database.db, now)).toMatchObject({ ...figures, belowZero: 700 });
    });

    it("counts who is a member now, with or without points", async () => {
      const { first } = await addFixture();
      now = new Date(start.getTime() + minute);
      await leave(services, first);
      expect(await exposure(database.db, now)).toMatchObject({ ...figures, members: 2 });
      await join(services, first, 1);
      expect(await exposure(database.db, now)).toMatchObject(figures);
    });

    it("is zero, without a value, at first", async () => {
      expect(await exposure(database.db, now)).toEqual({ asOf: now, members: 0, available: 0, pending: 0, reserved: 0, reservedAud: 0, belowZero: 0, pointsPerAud: null });
    });

    it("gives no figure that is not exact", async () => {
      await launch();
      for (const id of [await addMember(), await addMember()]) await add(id, "Available", { available: 1_000_000_000_000 });
      await expect(exposure(database.db, now)).rejects.toThrow("not an exact number of points");
    });
  });

  describe("the first page", () => {
    const figures = async () => {
      const { status, html } = await site().get(area);
      expect(status).toBe(200);
      return Object.fromEntries(rows(html).map((row) => [row.Figure, [row.Points, row.AUD]]));
    };

    it("shows what is owed in points and money, and since when", async () => {
      const { first } = await addFixture();
      const { html } = await site().get(area);
      expect([fact(html, "Members"), fact(html, "As at"), fact(html, "Points for AUD 1")]).toEqual(["3", "28 Dec 2026, 19:00 Sydney", "100"]);
      expect(await figures()).toEqual({
        "Available": ["8,500,000", "AUD 85,000.00"], "Pending": ["2,400,000", "AUD 24,000.00"], "Reserved": ["125,000", "AUD 1,250.00"],
        "Total owed": ["11,025,000", "AUD 110,250.00"], "Below zero": ["0", "AUD 0.00"],
      });
      await add(first, "Reserved", { available: -5_000, reserved: 5_000 });
      expect(await figures()).toMatchObject({ "Available": ["8,495,000", "AUD 84,950.00"], "Reserved": ["130,000", "AUD 1,300.00"], "Total owed": ["11,025,000", "AUD 110,250.00"] });
    });

    it("does not take what is below zero off the total", async () => {
      const { third } = await addFixture();
      await add(third, "Reversed", { available: -700 });
      expect(await figures()).toMatchObject({ "Available": ["8,500,000", "AUD 85,000.00"], "Total owed": ["11,025,000", "AUD 110,250.00"], "Below zero": ["700", "AUD 7.00"] });
    });

    it("rounds each figure once, and adds up the ones that are shown", async () => {
      await launch();
      now = new Date(start.getTime() + minute);
      await value(3);
      // Two members with 50 points each have 33.33 together, not twice 16.66. The payouts keep the value of 100 that they were saved with.
      const ids = [await addMember(), await addMember()];
      for (const id of ids) {
        await add(id, "Available", { available: 100, pending: 50 });
        await add(id, "Reserved", { available: -50, reserved: 50 });
      }
      expect(await figures()).toMatchObject({ "Available": ["100", "AUD 33.33"], "Pending": ["100", "AUD 33.33"], "Reserved": ["100", "AUD 1.00"], "Total owed": ["300", "AUD 67.66"] });
      const list = async (show: string) => rows((await site().get(`${area}/members?show=${show}`)).html).map((row) => [row.Points, row.AUD]);
      expect([await list("reserved"), await list("owed")]).toEqual([Array(2).fill(["50", "AUD 0.50"]), Array(2).fill(["150", "AUD 33.82"])]);
      expect(fact((await site().get(`${area}/members/${ids[0]}`)).html, "Reserved")).toBe("50 (AUD 0.50)");
    });

    it("shows fractions of a point, and what whole points are worth", async () => {
      await launch();
      const [first, second] = [await addMember(), await addMember()];
      await add(first, "Available", { available: 25.476, pending: 0.4 });
      await add(second, "Available", { available: 4.524 });
      await add(second, "Reversed", { available: -5.024 });
      expect(await figures()).toMatchObject({ "Available": ["25.476", "AUD 0.25"], "Pending": ["0.4", "AUD 0.00"], "Total owed": ["25.876", "AUD 0.25"], "Below zero": ["0.5", "AUD 0.01"] });
      const { html } = await site().get(`${area}/members/${second}`);
      expect([fact(html, "Available"), rows(html, 'id="entries"').map((row) => row.Available)]).toEqual(["−0.5 (−AUD 0.01)", ["−5.024", "+4.524"]]);
    });

    it("has a dash for money without a value", async () => {
      expect(await figures()).toMatchObject({ "Available": ["0", "–"], "Total owed": ["0", "–"], "Below zero": ["0", "–"] });
      const { html } = await site().get(area);
      expect(fact(html, "Points for AUD 1")).toBe("–");
    });

    it("says whether the programme runs", async () => {
      const state = async () => /<span class="pill \w+">(.*?)<\/span>/.exec((await site().get(area)).html)?.[1];
      expect(await state()).toBe("Paused");
      await launch();
      expect(await state()).toBe("Running");
      services.rewardsEnabled = false;
      expect(await state()).toBe("Switched off");
    });

    it("is in the menu as Points", async () => {
      expect((await site().get("/")).html).toContain(`<a href="${area}">Points</a>`);
      expect((await site().get(area)).html).toContain(`<a href="${area}" aria-current="page">Points</a>`);
      expect((await site(["support-agent"]).get("/")).html).not.toContain(area);
    });
  });

  describe("the members behind a figure", () => {
    it("add up to it, largest first", async () => {
      const { first, second, third } = await addFixture();
      await add(third, "Reversed", { available: -700 });
      const { html } = await site().get(area);
      const links = [...html.matchAll(/href="(\/staff\/rewards\/members\?show=[\w-]+)"/g)].map(([, link]) => link!);
      const expected: Record<string, [string, string, [string, string][]]> = {
        "available": ["8,500,000", "AUD 85,000.00", [[first, "6,000,000"], [second, "2,500,000"]]],
        "pending": ["2,400,000", "AUD 24,000.00", [[third, "2,000,000"], [second, "400,000"]]],
        "reserved": ["125,000", "AUD 1,250.00", [[second, "125,000"]]],
        "owed": ["11,025,000", "AUD 110,250.00", [[first, "6,000,000"], [second, "3,025,000"], [third, "2,000,000"]]],
        "below-zero": ["700", "AUD 7.00", [[third, "700"]]],
      };
      expect(links).toEqual(["members", ...Object.keys(expected)].map((show) => `${area}/members?show=${show}`));
      for (const [show, [points, aud, members]] of Object.entries(expected)) {
        const list = (await site().get(`${area}/members?show=${show}`)).html;
        expect([fact(list, "Points"), fact(list, "AUD"), fact(list, "Members"), fact(list, "As at")], show).toEqual([points, aud, String(members.length), "28 Dec 2026, 19:00 Sydney"]);
        const listed = rows(list);
        expect(listed.map((row) => [row["Customer ID"], row.Points]), show).toEqual(members);
        const sum = listed.reduce((total, row) => total + Number(row.Points!.replaceAll(",", "")), 0);
        expect(sum.toLocaleString("en-AU"), show).toBe(points);
      }
      const members = (await site().get(`${area}/members?show=members`)).html;
      expect([fact(members, "Members"), rows(members).length]).toEqual(["3", 3]);
      expect(members).toContain(`href="${area}/members/${first}"`);
      expect(rows(members)[0]).toEqual({ "Customer ID": first, "Email": "first@example.com", "Points": "6,000,000", "AUD": "AUD 60,000.00" });
    });

    it("leaves out who left from the members, and not from what is owed", async () => {
      const { first } = await addFixture();
      now = new Date(start.getTime() + minute);
      await leave(services, first);
      const ids = async (show: string) => rows((await site().get(`${area}/members?show=${show}`)).html).map((row) => row["Customer ID"]);
      expect(await ids("members")).not.toContain(first);
      expect(await ids("available")).toContain(first);
    });

    it("come 50 at a time", async () => {
      await launch();
      for (let points = 1; points <= 51; points++) await add(await addMember(), "Available", { available: points });
      const path = `${area}/members?show=available`;
      const one = (await site().get(path)).html;
      const two = (await site().get(`${path}&page=2`)).html;
      const points = [...rows(one), ...rows(two)].map((row) => Number(row.Points));
      expect([rows(one).length, points]).toEqual([50, Array.from({ length: 51 }, (_, index) => 51 - index)]);
      expect([one, two].map((html) => [fact(html, "Points"), fact(html, "Members")])).toEqual([["1,326", "51"], ["1,326", "51"]]);
      expect(one).toContain(`href="${path.replaceAll("&", "&amp;")}&amp;page=2"`);
      expect(one).not.toContain("page=0");
      expect(two).toContain(`href="${path}&amp;page=1"`);
      expect(two).not.toContain("page=3");
    });

    it("are not found under another name", async () => {
      for (const query of ["show=", "show=toString", "show=available&page=0", "show=available&page=x", "show=available&page=99999999999999999999"]) {
        expect((await site().get(`${area}/members?${query}`)).status, query).toBe(404);
      }
      expect((await site().get(`${area}/members?show=available&page=9`)).html).toContain("No members.");
      expect((await site().get(`${area}/members`)).status).toBe(200);
    });
  });

  const later = (minutes: number) => { now = new Date(now.getTime() + minutes * minute); };
  const addStaff = (id: string, name: string, email: string) =>
    database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, $2, $3, true, 'rewards-manager')`, [id, name, email]);
  const count = async (table: string) => (await database.db.one<{ count: number }>(`select count(*) as count from rewards.${table}`))!.count;
  const settings = `${area}/settings`;

  const ruleForm = { action: "set", product: "Hotel", provider: "LiteAPI", percentage: "2.5", maximumPoints: "", start: "now", startsAt: "", reason: "Launch <b>" };
  const forms: Record<string, { table: string; form: Record<string, string> }> = {
    rule: { table: "earning_rules", form: ruleForm },
    earning: { table: "earning_settings", form: { action: "set", product: "all", provider: "any", basis: "WithoutTaxes", rounding: "Nearest", withoutBreakdown: "Nothing", paidWithPoints: "Count", start: "now", startsAt: "", reason: "Launch <b>" } },
    value: { table: "point_values", form: { pointsPerAud: "100", reason: "Launch <b>" } },
    terms: { table: "terms", form: { terms: "One <i>\ntwo", reason: "Launch <b>" } },
    channel: { table: "payout_channels", form: { channel: "Wise", action: "open", minimumPoints: "1000", fee: "1.50", reason: "Launch <b>" } },
    checkout: { table: "redemption_settings", form: { action: "set", minimumPoints: "1000", reason: "Launch <b>" } },
    start: { table: "programme_changes", form: { reason: "Launch <b>" } },
    pause: { table: "programme_changes", form: { reason: "Launch <b>" } },
  };
  const preview = async (kind: string, change: Record<string, string> = {}) => site().post(`${settings}/${kind}/preview`, { ...forms[kind]!.form, formId: randomUUID(), ...change });
  const publish = async (kind: string, change: Record<string, string> = {}) => {
    const { status, html } = await preview(kind, change);
    expect(status, text(html)).toBe(200);
    return site().post(`${settings}/${kind}`, hidden(html));
  };

  describe("changing the settings", () => {
    it.each(Object.keys(forms))("goes from a labelled form to a preview and is saved once: %s", async (kind) => {
      await launch();
      later(1);
      const { table, form } = forms[kind]!;
      const before = await count(table);
      const first = await site().get(`${settings}/${kind}`);
      expect(first.status).toBe(200);
      expect(hidden(first.html).formId).toMatch(/^[0-9a-f-]{36}$/);
      expect(new Set([...first.html.matchAll(/ name="(\w+)"/g)].map(([, name]) => name))).toEqual(new Set(["viewport", "formId", ...Object.keys(form)]));
      for (const [, id] of first.html.matchAll(/<(?:input|textarea|select) id="(\w+)"/g)) expect(first.html, id).toContain(`<label for="${id}">`);
      expect(first.html).toContain('<label for="reason">Reason (no personal details)</label>');

      const sent = { ...form, formId: hidden(first.html).formId! };
      const seen = await site().post(`${settings}/${kind}/preview`, sent);
      expect([seen.status, fact(seen.html, "Reason"), hidden(seen.html)]).toEqual([200, "Launch <b>", sent]);
      expect(seen.html).not.toMatch(/<b>|<i>|<script|style="/);
      expect(await count(table)).toBe(before);

      const back = await site().post(`${settings}/${kind}/form`, hidden(seen.html));
      expect([back.status, shown(back.html), hidden(back.html)]).toEqual([200, form, { formId: sent.formId }]);

      const together = await Promise.all([1, 2, 3].map(() => site().post(`${settings}/${kind}`, hidden(seen.html))));
      later(5);
      const again = await site().post(`${settings}/${kind}`, { ...hidden(seen.html), reason: " Launch <b> " });
      for (const { status, location } of [...together, again]) expect([status, location]).toEqual([303, `${settings}?done=${kind}`]);
      expect(await count(table)).toBe(before + 1);
      expect((await site().get(`${settings}?done=${kind}`)).html).toMatch(/role="status">[^<]+</);
      expect(await database.db.one(`select reason, created_by from rewards.${table} order by id desc limit 1`)).toEqual({ reason: "Launch <b>", created_by: "staff-1" });

      await site(manager, "staff-2").post(`${settings}/${kind}`, hidden(seen.html));
      await site().post(`${settings}/${kind}`, { ...hidden(seen.html), formId: randomUUID() });
      expect(await count(table)).toBe(before + 3);
    });

    it.each(Object.keys(forms))("takes other values after a preview, and none after saving: %s", async (kind) => {
      await launch();
      later(1);
      const { table, form } = forms[kind]!;
      const before = await count(table);
      const seen = hidden((await preview(kind)).html);
      const other = { ...seen, reason: "Changed" };
      expect((await site().post(`${settings}/${kind}/preview`, other)).status).toBe(200);
      expect((await site().post(`${settings}/${kind}`, other)).status).toBe(303);
      const { status, html } = await site().post(`${settings}/${kind}`, seen);
      expect([status, html.includes(messages.rewards_request_reused!), shown(html)]).toEqual([409, true, form]);
      expect([await count(table), await database.db.one(`select reason from rewards.${table} order by id desc limit 1`)]).toEqual([before + 1, { reason: "Changed" }]);
    });

    it.each(Object.keys(forms))("needs a reason, and keeps what was typed: %s", async (kind) => {
      await launch();
      const { table, form } = forms[kind]!;
      const before = await count(table);
      for (const [reason, message] of [[" ", "Enter the reason."], ["x".repeat(501), "Shorten the reason to 500 characters."]] as const) {
        const sent = { ...form, reason, formId: randomUUID() };
        for (const path of [`${settings}/${kind}/preview`, `${settings}/${kind}`]) {
          const { status, html } = await site().post(path, sent);
          expect([status, html.includes(`role="alert">${message}`), hidden(html), shown(html)], path).toEqual([400, true, { formId: sent.formId }, { ...form, reason: reason.trim() }]);
        }
      }
      expect(await count(table)).toBe(before);
    });

    it.each(Object.keys(forms))("cannot use a form without its ID: %s", async (kind) => {
      await launch();
      const { table, form } = forms[kind]!;
      const before = await count(table);
      for (const path of ["", "/preview", "/form"]) {
        for (const change of [{}, { formId: "" }, { formId: "1" }] as Record<string, string>[]) {
          const { status, html } = await site().post(`${settings}/${kind}${path}`, { ...form, ...change });
          expect([status, html.includes("This form cannot be used. Open a new one."), hidden(html)], path).toEqual([400, true, {}]);
          expect(html).toContain(`href="${settings}/${kind}"`);
        }
      }
      expect(await count(table)).toBe(before);
    });

    it.each([
      ["rule", { action: "" }, "Choose to set or withdraw the rule."],
      ["rule", { product: "" }, "Choose hotels, flights or eSIMs."],
      ["rule", { product: "Car" }, "Choose hotels, flights or eSIMs."],
      ["rule", { provider: "" }, "Choose a provider."],
      ["rule", { provider: "Other" }, "Choose a provider."],
      ["rule", { percentage: "" }, "Enter a percentage from 0 to 100, such as 2.5."],
      ["rule", { percentage: "2.555" }, "Enter a percentage from 0 to 100, such as 2.5."],
      ["rule", { percentage: "100.01" }, "Enter a percentage from 0 to 100, such as 2.5."],
      ["rule", { maximumPoints: "0" }, "Enter a whole number of points above zero, or leave it empty."],
      ["rule", { maximumPoints: "1.5" }, "Enter a whole number of points above zero, or leave it empty."],
      ["rule", { action: "withdraw" }, "Remove the percentage and the maximum, or set a rule."],
      ["rule", { action: "withdraw", percentage: "", maximumPoints: "5" }, "Remove the percentage and the maximum, or set a rule."],
      ["rule", { start: "" }, "Choose when it starts."],
      ["rule", { startsAt: "2027-01-10T09:00" }, "Remove the date and time, or choose a later start."],
      ["rule", { start: "later" }, "Enter the date and time it starts."],
      ["rule", { start: "later", startsAt: "2027-02-30T09:00" }, "Enter the date and time it starts."],
      // Clocks go forward at 02:00 on this day.
      ["rule", { start: "later", startsAt: "2027-10-03T02:30" }, "Enter the date and time it starts."],
      // And back at 03:00 on this one.
      ["rule", { start: "later", startsAt: "2027-04-04T02:00" }, "Clocks go back then. Choose another time."],
      ["rule", { start: "later", startsAt: "2027-04-04T02:59" }, "Clocks go back then. Choose another time."],
      ["rule", { start: "later", startsAt: "2026-12-28T18:59" }, "The start has passed."],
      ["rule", { product: "Flight", provider: "Duffel" }, "Choose a provider."],
      ["earning", { action: "" }, "Choose to set or withdraw the settings."],
      ["earning", { product: "" }, "Choose all products, hotels, flights or eSIMs."],
      ["earning", { provider: "" }, "Choose a provider."],
      ["earning", { provider: "LiteAPI" }, "Choose a product for this provider."],
      ["earning", { product: "Flight", provider: "Duffel" }, "Choose a provider."],
      ["earning", { basis: "" }, "Choose what earns points."],
      ["earning", { rounding: "Up" }, "Choose the rounding."],
      ["earning", { withoutBreakdown: "" }, "Choose what counts without a breakdown."],
      ["earning", { paidWithPoints: "" }, "Choose whether the part paid with points counts."],
      ["earning", { paidWithPoints: "Half" }, "Choose whether the part paid with points counts."],
      ["earning", { action: "withdraw" }, "Remove the choices, or set the settings."],
      ["earning", { action: "withdraw", basis: "", rounding: "", withoutBreakdown: "" }, "Remove the choices, or set the settings."],
      ["earning", { start: "later" }, "Enter the date and time it starts."],
      ["earning", { start: "later", startsAt: "2026-12-28T18:59" }, "The start has passed."],
      ["value", { pointsPerAud: "" }, "Enter a whole number of points from 1 to 10,000."],
      ["value", { pointsPerAud: "0" }, "Enter a whole number of points from 1 to 10,000."],
      ["value", { pointsPerAud: "10001" }, "Enter a whole number of points from 1 to 10,000."],
      ["value", { pointsPerAud: "1.5" }, "Enter a whole number of points from 1 to 10,000."],
      ["channel", { channel: "" }, "Choose a channel."],
      ["channel", { channel: "Bank" }, "Choose a channel."],
      ["channel", { action: "" }, "Choose to open or close the channel."],
      ["channel", { minimumPoints: "" }, "Enter the smallest number of points, above zero."],
      ["channel", { minimumPoints: "0" }, "Enter the smallest number of points, above zero."],
      ["channel", { minimumPoints: "1.5" }, "Enter the smallest number of points, above zero."],
      ["channel", { fee: "" }, "Enter the fee from 0 to 10,000, such as 1.50."],
      ["channel", { fee: "10000.01" }, "Enter the fee from 0 to 10,000, such as 1.50."],
      ["channel", { action: "close" }, "Remove the number of points and the fee, or open the channel."],
      ["channel", { action: "close", minimumPoints: "" }, "Remove the number of points and the fee, or open the channel."],
      ["checkout", { action: "" }, "Choose to set or withdraw the number."],
      ["checkout", { action: "close" }, "Choose to set or withdraw the number."],
      ["checkout", { minimumPoints: "" }, "Enter the smallest number of points, above zero."],
      ["checkout", { minimumPoints: "0" }, "Enter the smallest number of points, above zero."],
      ["checkout", { minimumPoints: "1.5" }, "Enter the smallest number of points, above zero."],
      ["checkout", { minimumPoints: "9007199254740992" }, "Enter the smallest number of points, above zero."],
      ["checkout", { action: "withdraw" }, "Remove the number of points, or set it."],
      ["terms", { terms: " " }, "Enter the terms."],
      ["terms", { terms: "x".repeat(10_001) }, "Shorten the terms to 10,000 characters."],
    ] as [string, Record<string, string>, string][])("refuses the same in the preview and on confirming: %s %j", async (kind, change, message) => {
      const sent = { ...forms[kind]!.form, formId: randomUUID(), ...change };
      for (const path of [`${settings}/${kind}/preview`, `${settings}/${kind}`]) {
        const { status, html } = await site().post(path, sent);
        expect([status, /role="alert">(.*?)<\/p>/.exec(html)?.[1]], path).toEqual([400, message]);
        const { formId, ...typed }: Record<string, string> = sent;
        expect(hidden(html)).toEqual({ formId });
        // A choice nobody offers cannot be shown as chosen.
        expect({ ...typed, ...shown(html) }).toEqual({ ...typed, ...("terms" in typed ? { terms: typed.terms!.trim() } : {}) });
      }
      expect(await count(forms[kind]!.table)).toBe(0);
    });
  });

  describe("a rule", () => {
    const after = "<h2>After the change</h2>";
    const pays = (provider: string, rule: string, ...points: [string, string]) =>
      ({ "Provider": provider, "Rule": rule, "Points for AUD 100.00": points[0], "Points for AUD 1,000.00": points[1] });

    it("for any provider does not promise what a provider's own rule does not pay", async () => {
      await launch();
      await rule({ provider: "LiteAPI", percentage: 5 });
      await rule({ product: "Flight", provider: "LiteAPI", percentage: 4, maximumPoints: 1_000 });
      later(1);
      const hotels = (await preview("rule", { provider: "any", percentage: "10" })).html;
      expect([fact(hotels, "Percentage"), fact(hotels, "Replaces")]).toEqual(["10%", "2%"]);
      expect(rows(hotels, after)).toEqual([pays("Nuitée", "Nuitée, 5%", "500 (AUD 5.00)", "5,000 (AUD 50.00)")]);
      const flights = (await preview("rule", { product: "Flight", provider: "any", percentage: "10" })).html;
      expect(rows(flights, after)).toEqual([pays("Nuitée", "Nuitée, 4%, at most 1,000 points", "400 (AUD 4.00)", "1,000 (AUD 10.00)")]);
      expect(hotels).not.toContain("<h2>Scheduled</h2>");
    });

    it("shows what goes on after a withdrawal, and pays just that", async () => {
      await launch();
      await rule({ product: "Flight", percentage: 1 });
      await rule({ product: "Flight", provider: "LiteAPI", percentage: 3 });
      later(1);
      const withdrawal = { action: "withdraw", product: "Flight", percentage: "" };
      const general = (await preview("rule", { ...withdrawal, provider: "any" })).html;
      expect(rows(general, after)).toEqual([pays("Nuitée", "Nuitée, 3%", "300 (AUD 3.00)", "3,000 (AUD 30.00)")]);
      const own = (await preview("rule", { ...withdrawal, provider: "LiteAPI" })).html;
      expect(rows(own, after)).toEqual([pays("Nuitée", "Any provider, 1%", "100 (AUD 1.00)", "1,000 (AUD 10.00)")]);
      await site().post(`${settings}/rule`, hidden(general));
      expect((await ruleAt(database.db, "Flight", "LiteAPI", now))?.percentage).toBe(3);
      later(1);
      await site().post(`${settings}/rule`, hidden((await preview("rule", { ...withdrawal, provider: "LiteAPI" })).html));
      expect(await ruleAt(database.db, "Flight", "LiteAPI", now)).toBeNull();
    });

    it("is only offered for providers that collect a payment", async () => {
      const page = (await site().get(`${settings}/rule`)).html;
      expect([...page.matchAll(/name="provider" value="(\w+)"/g)].map(([, provider]) => provider)).toEqual(["any", "LiteAPI"]);
    });

    it("shows every later change that is scheduled for the product", async () => {
      await launch();
      await rule({ percentage: 7, startsAt: new Date("2027-01-05T00:00:00Z") });
      await rule({ provider: "LiteAPI", percentage: null, startsAt: new Date("2027-02-01T00:00:00Z") });
      await rule({ product: "Flight", percentage: 9, startsAt: new Date("2027-01-06T00:00:00Z") });
      later(1);
      const [seventh, withdrawn] = [{ "Provider": "Any provider", "Rule": "7%", "From": "5 Jan 2027, 11:00 Sydney" }, { "Provider": "Nuitée", "Rule": "withdrawn", "From": "1 Feb 2027, 11:00 Sydney" }];
      const now = (await preview("rule", { provider: "any" })).html;
      expect([rows(now, "<h2>Scheduled</h2>"), fact(now, "Replaces")]).toEqual([[seventh, withdrawn], "2%"]);
      // The first has begun by then.
      const then = (await preview("rule", { provider: "any", start: "later", startsAt: "2027-01-10T09:00" })).html;
      expect([rows(then, "<h2>Scheduled</h2>"), fact(then, "Replaces")]).toEqual([[withdrawn], "7%"]);
    });

    it("is shown with what it pays and what it replaces", async () => {
      await launch();
      later(1);
      const first = (await preview("rule", { maximumPoints: "2000" })).html;
      const facts = {
        "Product": "Hotels", "Provider": "Nuitée", "Percentage": "2.5%", "Maximum points": "2,000", "Starts": "At once", "Replaces": "None",
      };
      for (const [name, value] of Object.entries(facts)) expect(fact(first, name), name).toBe(value);
      expect(rows(first, after)).toEqual([pays("Nuitée", "Nuitée, 2.5%, at most 2,000 points", "250 (AUD 2.50)", "2,000 (AUD 20.00)")]);
      await publish("rule", { maximumPoints: "2000" });
      later(1);
      expect(fact((await preview("rule")).html, "Replaces")).toBe("2.5%, at most 2,000 points");
      expect(fact((await preview("rule", { provider: "any" })).html, "Replaces")).toBe("2%");
      expect(fact((await preview("rule", { product: "Flight" })).html, "Replaces")).toBe("None");
    });

    it("that is withdrawn shows the one that applies then", async () => {
      await launch();
      await rule({ provider: "LiteAPI", percentage: 5 });
      later(1);
      const withdrawal = { action: "withdraw", percentage: "" };
      const own = (await preview("rule", withdrawal)).html;
      expect(["Percentage", "Replaces"].map((name) => fact(own, name))).toEqual(["Withdrawn", "5%"]);
      expect(rows(own, after)).toEqual([pays("Nuitée", "Any provider, 2%", "200 (AUD 2.00)", "2,000 (AUD 20.00)")]);
      await publish("rule", withdrawal);
      expect(await database.db.one("select percentage, maximum_points, provider from rewards.earning_rules order by id desc limit 1")).toEqual({ percentage: null, maximum_points: null, provider: "LiteAPI" });
    });

    it("can start later, at a time in Sydney, and is judged as things stand then", async () => {
      await launch();
      await rule({ provider: "LiteAPI", percentage: 7, startsAt: new Date("2027-01-05T00:00:00Z") });
      later(1);
      const { html } = await preview("rule", { start: "later", startsAt: "2027-01-10T09:00" });
      expect([fact(html, "Starts"), fact(html, "Replaces")]).toEqual(["10 Jan 2027, 09:00 Sydney", "7%"]);
      await site().post(`${settings}/rule`, hidden(html));
      expect(await database.db.one("select starts_at from rewards.earning_rules order by id desc limit 1")).toEqual({ starts_at: new Date("2027-01-09T22:00:00Z") });
      const page = (await site().get(settings)).html;
      expect(rows(page, "<h2>Rules</h2>")).toEqual([
        { "Product": "Hotels", "Provider": "Any provider", "Points": "2%", "From": "28 Dec 2026, 19:00 Sydney" },
        { "Product": "Hotels", "Provider": "Nuitée", "Points": "7%", "From": "5 Jan 2027, 11:00 Sydney" },
        { "Product": "Hotels", "Provider": "Nuitée", "Points": "2.5%", "From": "10 Jan 2027, 09:00 Sydney" },
      ]);
    });

    it("shows points as they are rounded from then on", async () => {
      await launch();
      await publish("earning", { product: "Hotel" });
      later(1);
      const odd = async (kind: string) => rows((await preview("rule", { percentage: "0.01", ...(kind === "flights" ? { product: "Flight" } : {}) })).html, after)[0]!;
      await value(77);
      later(1);
      expect([await odd("hotels"), await odd("flights")].map((row) => [row["Points for AUD 100.00"], row["Points for AUD 1,000.00"]]))
        .toEqual([["1 (AUD 0.01)", "8 (AUD 0.10)"], ["0.77 (AUD 0.00)", "7.7 (AUD 0.09)"]]);
    });

    it("may start just before and just after the hour that comes twice", async () => {
      for (const [startsAt, saved] of [["2027-04-04T01:59", "2027-04-03T14:59:00Z"], ["2027-04-04T03:00", "2027-04-03T17:00:00Z"]] as const) {
        await publish("rule", { start: "later", startsAt });
        expect(await database.db.one("select starts_at from rewards.earning_rules order by id desc limit 1")).toEqual({ starts_at: new Date(saved) });
      }
    });

    it("shows no money without a point value", async () => {
      expect(rows((await preview("rule")).html, after)).toEqual([{ "Provider": "Nuitée", "Rule": "Nuitée, 2.5%", "Points for AUD 100.00": "–", "Points for AUD 1,000.00": "–" }]);
    });
  });

  describe("the earning settings", () => {
    const allProducts = { "Product": "All products", "Provider": "Any provider" };
    const proposedRow = { ...allProducts, "Earns points": "Without taxes and fees", "Rounding": "Fractions of a point", "Without a breakdown": "Whole price", "Part paid with points": "Left out", "From": "Proposed" };
    const listed = async () => rows((await site().get(settings)).html, "<h2>Earning</h2>");

    it("are shown as proposed until some are published for all products", async () => {
      expect(await listed()).toEqual([proposedRow]);
      await publish("earning", { product: "Hotel" });
      const hotels = { "Product": "Hotels", "Provider": "Any provider", "Earns points": "Without taxes", "Rounding": "To the nearest whole point", "Without a breakdown": "No points", "Part paid with points": "Counted", "From": "28 Dec 2026, 19:00 Sydney" };
      expect(await listed()).toEqual([proposedRow, hotels]);
      later(1);
      await publish("earning", { start: "later", startsAt: "2027-01-10T09:00", basis: "Gross", rounding: "Down", withoutBreakdown: "Gross", paidWithPoints: "LeaveOut" });
      const all = { ...allProducts, "Earns points": "Whole price", "Rounding": "Down to whole points", "Without a breakdown": "Whole price", "Part paid with points": "Left out", "From": "10 Jan 2027, 09:00 Sydney" };
      expect(await listed()).toEqual([proposedRow, all, hotels]);
      now = new Date("2027-01-10T00:00:00Z");
      expect(await listed()).toEqual([all, hotels]);
      expect(await database.db.query("select paid_with_points as choice from rewards.earning_settings order by id")).toEqual([{ choice: "Count" }, { choice: "LeaveOut" }]);
    });

    it("show the example of the plan with the present rule and value", async () => {
      await rule({ percentage: 1 });
      await rule({ product: "Flight", percentage: 1, maximumPoints: 23 });
      await value(10);
      later(1);
      const example = async (change: Record<string, string>) => {
        const { html } = await preview("earning", change);
        expect(["Price", "Taxes", "Fees", "Points for AUD 1"].map((name) => fact(html, name))).toEqual(["AUD 254.76", "AUD 22.00", "AUD 12.76", "10"]);
        return rows(html, "<h2>Example</h2>").map((row) => [row.Product, row.Rule, row["Earns points"], row.Amount, row.Points]);
      };
      const names = ["Whole price", "Without taxes", "Without taxes and fees"];
      const amounts = ["AUD 254.76", "AUD 232.76", "AUD 220.00"];
      const hotels = (points: string[]) => names.map((name, index) => ["Hotels", "1%", name, amounts[index], points[index]]);
      expect(await example({ product: "Hotel", rounding: "Fractions" })).toEqual(hotels(["25.476 (AUD 2.50)", "23.276 (AUD 2.30)", "22 (AUD 2.20)"]));
      expect(await example({ product: "Hotel", rounding: "Nearest" })).toEqual(hotels(["25 (AUD 2.50)", "23 (AUD 2.30)", "22 (AUD 2.20)"]));
      const both = await example({ rounding: "Fractions" });
      expect(both.slice(0, 3)).toEqual(hotels(["25.476 (AUD 2.50)", "23.276 (AUD 2.30)", "22 (AUD 2.20)"]));
      expect(both.slice(3, 6).map((row) => [row[0], row[1], row[4]])).toEqual(["23 (AUD 2.30)", "23 (AUD 2.30)", "22 (AUD 2.20)"].map((points) => ["Flights", "1%, at most 23 points", points]));
      expect(both.slice(6).map((row) => [row[0], row[1]])).toEqual(names.map(() => ["eSIMs", "None"]));
    });

    it("show what applies afterwards, what they replace and what is scheduled", async () => {
      await launch();
      const own = { product: "Hotel", provider: "LiteAPI", basis: "Gross", rounding: "Down", withoutBreakdown: "Gross", paidWithPoints: "LeaveOut" };
      await publish("earning", own);
      later(1);
      const after = "<h2>After the change</h2>";
      const row = (product: string, basis: string, rounding: string, without: string, paid: string) =>
        ({ "Product": product, "Provider": "Nuitée", "Earns points": basis, "Rounding": rounding, "Without a breakdown": without, "Part paid with points": paid });
      const kept = row("Hotels", "Whole price", "Down to whole points", "Whole price", "Left out");
      const general = (await preview("earning")).html;
      expect([fact(general, "Product"), fact(general, "Provider"), fact(general, "Earns points"), fact(general, "Replaces")]).toEqual(["All products", "Any provider", "Without taxes", "None"]);
      expect(rows(general, after)).toEqual([kept, row("Flights", "Without taxes", "To the nearest whole point", "No points", "Counted"), { ...row("eSIMs", "Without taxes", "To the nearest whole point", "No points", "Counted"), "Provider": "eSIM Go" }]);
      expect(fact(general, "Part paid with points")).toBe("Counted");
      const withdrawal = (await preview("earning", { ...own, action: "withdraw", basis: "", rounding: "", withoutBreakdown: "", paidWithPoints: "", start: "later", startsAt: "2027-01-10T09:00" })).html;
      expect([fact(withdrawal, "Earns points"), fact(withdrawal, "Replaces")]).toEqual(["Withdrawn", "Whole price, down to whole points, without a breakdown: whole price, paid with points: left out"]);
      expect(rows(withdrawal, after)).toEqual([row("Hotels", "Without taxes and fees", "Fractions of a point", "Whole price", "Left out")]);
      expect((await site().post(`${settings}/earning`, hidden(withdrawal))).status).toBe(303);
      const next = (await preview("earning")).html;
      expect(rows(next, "<h2>Scheduled</h2>")).toEqual([{ "Product": "Hotels", "Provider": "Nuitée", "Earns points": "Withdrawn", "Rounding": "–", "Without a breakdown": "–", "Part paid with points": "–", "From": "10 Jan 2027, 09:00 Sydney" }]);
      const history = rows((await site().get(settings)).html, '<h2 id="history">History</h2>').map((change) => change.Change).filter((change) => change!.startsWith("Earning"));
      expect(history).toEqual(["Earning: Hotels, Nuitée, withdrawn From 10 Jan 2027, 09:00 Sydney", "Earning: Hotels, Nuitée, whole price, down to whole points, without a breakdown: whole price, paid with points: left out"]);
    });
  });

  describe("the smallest number of points at checkout", () => {
    const shownNumber = async () => fact((await site().get(settings)).html, "Smallest number of points");
    const withdrawn = { action: "withdraw", minimumPoints: "" };

    it("is not set at first, then set, changed and withdrawn, each with a preview", async () => {
      await value(100);
      expect(await shownNumber()).toBe("Not set");
      const { html } = await preview("checkout");
      expect(["Smallest number of points", "AUD", "Before", "Starts"].map((name) => fact(html, name))).toEqual(["1,000", "AUD 10.00", "Not set", "At once"]);
      expect(await smallestUseAt(database.db, now)).toBeNull();
      await site().post(`${settings}/checkout`, hidden(html));
      expect([await shownNumber(), await smallestUseAt(database.db, now)]).toEqual(["1,000", 1000]);
      later(1);
      const last = (await preview("checkout", withdrawn)).html;
      expect(["Smallest number of points", "AUD", "Before"].map((name) => fact(last, name))).toEqual(["Not set", "–", "1,000"]);
      await site().post(`${settings}/checkout`, hidden(last));
      expect([await shownNumber(), await smallestUseAt(database.db, now)]).toEqual(["Not set", null]);
      expect(rows((await site().get(settings)).html, '<h2 id="history">History</h2>').filter((row) => row.Change!.startsWith("Points at"))).toEqual([
        { "Change": "Points at checkout: withdrawn", "Reason": "Launch <b>", "By": "staff-1", "Time": "28 Dec 2026, 19:01 Sydney" },
        { "Change": "Points at checkout: at least 1,000 points", "Reason": "Launch <b>", "By": "staff-1", "Time": "28 Dec 2026, 19:00 Sydney" },
      ]);
    });

    it("can be set before points are switched on at checkout, and says that they are not", async () => {
      services.pointsAtCheckoutEnabled = false;
      expect((await publish("checkout")).status).toBe(303);
      const { html } = await site().get(settings);
      expect(html).toMatch(/<h2>Points at checkout<\/h2><span class="pill plain">Switched off<\/span>/);
      services.pointsAtCheckoutEnabled = true;
      expect((await site().get(settings)).html).not.toContain("Switched off");
    });
  });

  it("shows what a new point value does to what is owed", async () => {
    await addFixture();
    later(1);
    const { html } = await preview("value", { pointsPerAud: "200" });
    expect([fact(html, "Points for AUD 1"), fact(html, "Before"), fact(html, "Starts")]).toEqual(["200", "100", "At once"]);
    expect(rows(html)).toEqual([
      { "Figure": "Available", "Points": "8,500,000", "Before": "AUD 85,000.00", "After": "AUD 42,500.00" },
      { "Figure": "Pending", "Points": "2,400,000", "Before": "AUD 24,000.00", "After": "AUD 12,000.00" },
      { "Figure": "Reserved", "Points": "125,000", "Before": "AUD 1,250.00", "After": "AUD 1,250.00" },
      { "Figure": "Total owed", "Points": "11,025,000", "Before": "AUD 110,250.00", "After": "AUD 55,750.00" },
    ]);
  });

  it("shows new terms line by line, and who accepted earlier ones", async () => {
    await addFixture();
    const { html } = await preview("terms");
    expect(html).toContain('<span class="body">One &lt;i&gt;\ntwo</span>');
    expect(fact(html, "Members on earlier versions")).toBe("3");
    await publish("terms");
    expect((await exposure(database.db, now)).members).toBe(3);
    expect((await site().get(settings)).html).toContain('<span class="body">One &lt;i&gt;\ntwo</span>');
  });

  describe("a payout channel", () => {
    const listed = async () => rows((await site().get(settings)).html, "<h2>Payout channels</h2>");
    const closed = { minimumPoints: "", fee: "", action: "close" };

    it("is opened, changed and closed, with nothing filled in beforehand", async () => {
      const [paypal, wise, revolut] = ["PayPal", "Wise", "Revolut"].map((channel) => ({ "Channel": channel, "Smallest number of points": "Closed", "Fee": "–" }));
      expect(await listed()).toEqual([paypal, wise, revolut]);
      expect(shown((await site().get(`${settings}/channel`)).html)).toEqual({ minimumPoints: "", fee: "", reason: "" });
      const { html } = await preview("channel");
      expect(["Channel", "Smallest number of points", "Fee", "Before", "Starts"].map((name) => fact(html, name))).toEqual(["Wise", "1,000", "AUD 1.50", "Closed", "At once"]);
      expect((await site().post(`${settings}/channel`, hidden(html))).status).toBe(303);
      expect(await listed()).toEqual([paypal, { "Channel": "Wise", "Smallest number of points": "1,000", "Fee": "AUD 1.50" }, revolut]);
      later(1);
      const free = (await preview("channel", { minimumPoints: "500", fee: "0" })).html;
      expect([fact(free, "Fee"), fact(free, "Before")]).toEqual(["AUD 0.00", "At least 1,000 points, fee AUD 1.50"]);
      await site().post(`${settings}/channel`, hidden(free));
      later(1);
      const last = (await preview("channel", closed)).html;
      expect(["Smallest number of points", "Fee", "Before"].map((name) => fact(last, name))).toEqual(["Closed", "–", "At least 500 points, fee AUD 0.00"]);
      await site().post(`${settings}/channel`, hidden(last));
      expect(await listed()).toEqual([paypal, wise, revolut]);
      expect(rows((await site().get(settings)).html, '<h2 id="history">History</h2>').map((row) => [row.Change, row.Reason, row.By])).toEqual([
        ["Payout channel: Wise, closed", "Launch <b>", "staff-1"], ["Payout channel: Wise, at least 500 points, fee AUD 0.00", "Launch <b>", "staff-1"], ["Payout channel: Wise, at least 1,000 points, fee AUD 1.50", "Launch <b>", "staff-1"],
      ]);
    });

    it("cannot be changed while payouts are switched off", async () => {
      await publish("channel");
      services.payoutsEnabled = false;
      const path = `${settings}/channel`;
      const sent = { ...forms.channel!.form, formId: randomUUID() };
      for (const { status, html } of [await site().get(path), await site().post(path, sent), await site().post(`${path}/preview`, sent), await site().post(`${path}/form`, sent)]) {
        expect([status, html.includes("<h1>Payouts are switched off</h1>")]).toEqual([409, true]);
      }
      const page = (await site().get(settings)).html;
      expect([page.includes(`href="${path}"`), page.includes(`href="${settings}/rule"`), (await listed())[1]!.Fee, await count("payout_channels")]).toEqual([false, true, "AUD 1.50", 1]);
      // With points off, so are payouts.
      services.payoutsEnabled = true;
      services.rewardsEnabled = false;
      expect([(await site().post(path, sent)).status, (await site().get(settings)).html.includes(`href="${path}"`)]).toEqual([409, false]);
    });
  });

  describe("starting and pausing", () => {
    it("names what is missing", async () => {
      const problem = async (path: string) => {
        const { status, html } = await site().post(`${settings}/start${path}`, { reason: "Launch", formId: randomUUID() });
        return [status, /role="alert">(.*?)<\/p>/.exec(html)?.[1], shown(html).reason];
      };
      for (const path of ["", "/preview"]) expect(await problem(path)).toEqual([409, "The programme cannot start. Missing: point value, terms, rule.", "Launch"]);
      expect(fact((await site().get(settings)).html, "Missing")).toBe("Point value, terms, rule");
      await value(100);
      await rule();
      expect(await problem("")).toEqual([409, "The programme cannot start. Missing: terms.", "Launch"]);
      await terms();
      expect(fact((await site().get(settings)).html, "Missing")).toBeUndefined();
      const { html } = await preview("start");
      expect([fact(html, "Programme"), fact(html, "Now"), fact(html, "Starts")]).toEqual(["Running", "Paused", "At once"]);
      await publish("start");
      expect(await count("programme_changes")).toBe(1);
    });

    it("offers the one that changes something", async () => {
      const offered = async () => {
        const page = (await site().get(settings)).html;
        return ["start", "pause"].filter((kind) => page.includes(`href="${settings}/${kind}"`));
      };
      expect(await offered()).toEqual(["start"]);
      await launch();
      expect(await offered()).toEqual(["pause"]);
      const { html } = await preview("pause");
      expect([fact(html, "Programme"), fact(html, "Now")]).toEqual(["Paused", "Running"]);
    });
  });

  it("ignores a result in the address that it does not know", async () => {
    for (const done of ["constructor", "__proto__", "toString", "x"]) {
      const { status, html } = await site().get(`${settings}?done=${done}`);
      expect([status, html.includes('role="status"')], done).toEqual([200, false]);
    }
  });

  describe("a clock that was ahead", () => {
    it("shows from when a change counts", async () => {
      now = new Date(start.getTime() + 30 * minute);
      await launch();
      now = start;
      const before = (await site().get(settings)).html;
      expect([fact(before, "Points for AUD 1"), fact(before, "From 28 Dec 2026, 19:30 Sydney")]).toEqual(["–", "Running"]);
      expect(fact((await preview("value", { pointsPerAud: "50" })).html, "Starts")).toBe("28 Dec 2026, 19:30 Sydney");
      expect(fact((await preview("rule")).html, "Starts")).toBe("28 Dec 2026, 19:30 Sydney");
      await publish("value", { pointsPerAud: "50" });
      await publish("checkout");
      now = new Date(start.getTime() + 31 * minute);
      await publish("checkout", { minimumPoints: "500" });
      now = start;
      await publish("pause");
      const page = (await site().get(`${settings}?done=pause`)).html;
      expect([fact(page, "Smallest number of points"), fact(page, "From 28 Dec 2026, 19:31 Sydney")]).toEqual(["1,000", "500"]);
      expect(page).toMatch(/<dt>From 28 Dec 2026, 19:30 Sydney<\/dt><dd>Paused<\/dd>/);
      expect(page).toMatch(/<dt>From 28 Dec 2026, 19:30 Sydney<\/dt><dd>50 points for AUD 1<\/dd>/);
      now = new Date(start.getTime() + 31 * minute);
      const after = (await site().get(settings)).html;
      expect([fact(after, "Points for AUD 1"), after.includes("<dt>From ")]).toEqual(["50", false]);
    });
  });

  describe("the history of the settings", () => {
    it("says what changed, who did it, when and why, newest first", async () => {
      await addStaff("staff-1", "Ada <Manager>", "ada@example.com");
      await addStaff("staff-2", " ", "bo@example.com");
      await launch();
      later(1);
      // From before rules for Duffel were refused.
      await database.db.run(`insert into rewards.earning_rules (request_id, product, provider, percentage, maximum_points, starts_at, reason, created_by, created_at)
        values ($1, 'Flight', 'Duffel', 0.5, 1000, '2027-01-09T22:00:00Z', 'Why <b>', 'staff-2', $2)`, [randomUUID(), now]);
      later(1);
      await publishRule(services, "gone", { product: "Hotel", provider: null, percentage: null, maximumPoints: null, startsAt: null, reason: "Over" }, randomUUID());
      const { html } = await site().get(settings);
      const history = rows(html, '<h2 id="history">History</h2>');
      expect(history.slice(0, 2)).toEqual([
        { "Change": "Rule: Hotels, any provider, withdrawn", "Reason": "Over", "By": "gone", "Time": "28 Dec 2026, 19:02 Sydney" },
        { "Change": "Rule: Flights, Duffel, 0.5%, at most 1,000 points From 10 Jan 2027, 09:00 Sydney", "Reason": "Why <b>", "By": "bo@example.com", "Time": "28 Dec 2026, 19:01 Sydney" },
      ]);
      expect(new Set(history.slice(2).map((row) => row.Change))).toEqual(new Set(["Programme: running", "Point value: 100 points for AUD 1", "Terms: version 1 Terms", "Rule: Hotels, any provider, 2%"]));
      expect(history.slice(2).every((row) => row.By === "Ada <Manager>")).toBe(true);
      expect(html).not.toMatch(/<b>|<Manager>/);
    });

    it("comes 50 at a time", async () => {
      for (let points = 1; points <= 51; points++) await value(points);
      const one = (await site().get(settings)).html;
      expect([rows(one, '<h2 id="history">History</h2>').length, one.includes(`href="${settings}?page=2"`)]).toEqual([50, true]);
      const two = (await site().get(`${settings}?page=2`)).html;
      expect(rows(two, '<h2 id="history">History</h2>').map((row) => row.Change)).toEqual(["Point value: 1 point for AUD 1"]);
      expect(two).not.toContain("page=3");
    });
  });

  const goodwill = { points: "+500", bookingId: "", belowZero: "", reason: "Late <b>" };
  const members = `${area}/members`;
  const adjusted = (id: string, change: Record<string, string> = {}, roles = manager, subject = "staff-1") =>
    site(roles, subject).post(`${members}/${id}/adjust/preview`, { ...goodwill, formId: randomUUID(), ...change });

  describe("finding a member", () => {
    it("takes an exact email in any case, or a customer ID, and keeps the email out of addresses and logs", async () => {
      const id = await addCustomer("ada@example.com");
      await addCustomer("ada@example.com.au");
      expect((await site().get(members)).html).toMatch(/<form class="lookup" method="post" action="\/staff\/rewards\/members"[^]*<label for="query">Email or customer ID<\/label>/);
      for (const query of ["ada@example.com", " Ada@Example.COM ", id, id.toUpperCase()]) {
        const found = await site().post(members, { query });
        expect([found.status, found.location], query).toEqual([303, `${members}/${id}`]);
      }
      const { html } = await site().get(`${members}/${id}`);
      expect([fact(html, "Email"), html.match(/(href|action)="[^"]*(@|%40)[^"]*"/)]).toEqual(["ada@example.com", null]);
      for (const query of ["ada@example", "example.com", "", "\0", randomUUID(), '"><b>']) {
        const none = await site().post(members, { query });
        expect([none.status, none.html.includes("No customer matches."), none.html.includes("<b>"), shown(none.html).query], query).toEqual([200, true, false, query.replaceAll("\0", "")]);
      }
      expect(logs.length).toBeGreaterThan(15);
      expect(JSON.stringify(logs.flatMap((log) => log.mock.calls)).toLowerCase()).not.toContain("example.com");
    });

    it("shows a customer who never joined as no member, without a form", async () => {
      const id = await addCustomer("ada@example.com");
      const { status, html } = await site().get(`${members}/${id}`);
      expect([status, html.includes("Not a member"), html.includes("/adjust"), html.includes("<textarea")]).toEqual([200, true, false, false]);
      for (const path of ["", "/form", "/preview"]) {
        expect((await site().post(`${members}/${id}/adjust${path}`, { ...goodwill, formId: randomUUID() })).status, path).toBe(404);
      }
      expect((await site().get(`${members}/${id}/adjust`)).status).toBe(404);
    });

    it("is not found under an unknown ID", async () => {
      for (const id of [randomUUID(), "nonsense"]) {
        expect((await site().get(`${members}/${id}`)).status).toBe(404);
        expect((await site().get(`${members}/${id}/adjust`)).status).toBe(404);
      }
    });
  });

  /** A booking of this customer, paid and judged with these results. */
  const addAward = async (customerId: string, subject: string, outcome: string, points: number, { paid = 1_000, ruled = true, currency = "AUD" } = {}) => {
    const { id: checkoutId, componentId } = await startJourney(database.db, { subject }).acceptOffer(true);
    await database.db.run("update booking.checkout_revisions set transaction_currency = $2 where checkout_session_id = $1", [checkoutId, currency]);
    const { id: awardId } = (await database.db.one<{ id: number }>(
      `insert into rewards.awards (component_booking_id, customer_id, outcome, rule_id, value_id, paid, points, created_at)
       values ($1, $2, $3, (select max(id) from rewards.earning_rules where $4), (select max(id) from rewards.point_values), $5, $6, $7) returning id`,
      [componentId, customerId, outcome, ruled, paid, points, now]))!;
    return { checkoutId, componentId, awardId };
  };
  const subjectOf = async (id: string) => (await database.db.one<{ subject: string }>("select subject from consumer.customers where id = $1", [id]))!.subject;

  describe("a member's page", () => {
    it("leaves a note of who opened it, without an email", async () => {
      const id = await addCustomer("ada@example.com");
      await site().get(`${members}/${id}`);
      const calls = logs.flatMap((log) => log.mock.calls);
      expect(calls.map(([line]) => JSON.parse(line as string))).toEqual([{ message: "staff member viewed points member", subject: "staff-1", customerId: id }]);
      await site().get(`${members}/${randomUUID()}`);
      expect(logs.flatMap((log) => log.mock.calls)).toHaveLength(1);
    });

    it("shows who it is, the balance and what it is worth", async () => {
      await launch();
      const id = await addMember("ada@example.com");
      await add(id, "Available", { available: 1_050 });
      await add(id, "Pending", { pending: 2_000 });
      await add(id, "Reserved", { available: -50, reserved: 50 });
      const { html } = await site().get(`${members}/${id}`);
      const facts = {
        "Email": "ada@example.com", "Customer ID": id, "Member since": "28 Dec 2026, 19:00 Sydney", "Available": "1,000 (AUD 10.00)", "Pending": "2,000 (AUD 20.00)", "Reserved": "50 (AUD 0.50)",
      };
      for (const [name, value] of Object.entries(facts)) expect(fact(html, name), name).toBe(value);
      expect(html).toContain('<span class="pill good">Member</span>');
      await add(id, "Reversed", { available: -1_700 });
      expect(fact((await site().get(`${members}/${id}`)).html, "Available")).toBe("−700 (−AUD 7.00)");
    });

    it("shows the membership with the terms of each time", async () => {
      await launch();
      const id = await addMember();
      later(1);
      await leave(services, id);
      await terms("Second");
      const left = (await site().get(`${members}/${id}`)).html;
      expect([left.includes('<span class="pill plain">Left</span>'), fact(left, "Left"), fact(left, "Member since"), left.includes(`action="${members}/${id}/adjust/preview"`)])
        .toEqual([true, "28 Dec 2026, 19:01 Sydney", undefined, true]);
      later(1);
      await join(services, id, 2);
      const { html } = await site().get(`${members}/${id}`);
      expect(rows(html, "<h2>Membership</h2>")).toEqual([
        { "Change": "Joined", "Terms": "Version 2", "Time": "28 Dec 2026, 19:02 Sydney" },
        { "Change": "Left", "Terms": "–", "Time": "28 Dec 2026, 19:01 Sydney" },
        { "Change": "Joined", "Terms": "Version 1", "Time": "28 Dec 2026, 19:00 Sydney" },
      ]);
    });

    it("lists each entry with its amounts, booking, reason and staff member", async () => {
      await addStaff("staff-1", "Ada <Manager>", "ada.staff@example.com");
      await launch();
      const id = await addMember();
      const { checkoutId, componentId, awardId } = await addAward(id, await subjectOf(id), "Earned", 2_000);
      await addEntry(database.db, { customerId: id, kind: "Pending", pending: 2_000, awardId, componentBookingId: componentId, dedupeKey: "a", createdAt: now });
      later(1);
      await addEntry(database.db, { customerId: id, kind: "Available", pending: -2_000, available: 2_000, awardId, componentBookingId: componentId, dedupeKey: "b", createdAt: now });
      await adjust(services, "staff-1", { customerId: id, points: -5, reason: "Typed <b>", componentBookingId: componentId }, randomUUID());
      await add(id, "Reserved", { available: -20, reserved: 20 });
      const { html } = await site().get(`${members}/${id}`);
      const listed = rows(html, '<h2 id="entries">Entries</h2>');
      const title = listed[1]!.Booking!;
      expect(title).toMatch(/\w/);
      const time = { "Time": "28 Dec 2026, 19:01 Sydney" };
      expect(listed).toEqual([
        { "No.": "4", "Kind": "Reserved", "Available": "−20", "Pending": "0", "Reserved": "+20", "Booking": "–", "Details": "–", "By": "–", ...time },
        { "No.": "3", "Kind": "Adjusted", "Available": "−5", "Pending": "0", "Reserved": "0", "Booking": title, "Details": "Typed <b>", "By": "Ada <Manager>", ...time },
        { "No.": "2", "Kind": "Available", "Available": "+2,000", "Pending": "−2,000", "Reserved": "0", "Booking": title, "Details": "2% of AUD 1,000.00", "By": "–", ...time },
        { "No.": "1", "Kind": "Pending", "Available": "0", "Pending": "+2,000", "Reserved": "0", "Booking": title, "Details": "2% of AUD 1,000.00", "By": "–", "Time": "28 Dec 2026, 19:00 Sydney" },
      ]);
      expect(html).not.toMatch(/<b>|<Manager>/);
      expect(html).not.toContain("/staff/bookings");
      expect((await site(both).get(`${members}/${id}`)).html).toContain(`<a href="/staff/bookings/${checkoutId}">`);
    });

    it("says of each paid booking what it earned, or why nothing", async () => {
      await launch();
      const id = await addMember();
      const subject = await subjectOf(id);
      const outcomes = { Earned: "Earned", NotMember: "Not a member", NotRunning: "Programme paused", NoRule: "No points by rule", NoValue: "No point value", NotAud: "Not in AUD", TooSmall: "Amount too small", NoBreakdown: "No breakdown" };
      const made: Awaited<ReturnType<typeof addAward>>[] = [];
      for (const outcome of Object.keys(outcomes)) {
        made.unshift(await addAward(id, subject, outcome, outcome === "Earned" ? 2_000 : 0, { ruled: outcome !== "NoRule", currency: outcome === "NotAud" ? "NZD" : "AUD" }));
      }
      const { html } = await site().get(`${members}/${id}`);
      const listed = rows(html, "<h2>Paid bookings</h2>");
      expect(listed.map((row) => row.Result)).toEqual(Object.values(outcomes).reverse());
      const { Time: _, ...before } = listed.find((row) => row.Result === "Not a member")!;
      expect(before).toEqual({ "Booking": "–", "Booking ID": made.at(-2)!.componentId, "Price": "–", "Taxes": "–", "Fees": "–", "Coupon": "–", "Paid with points": "–", "Paid": "–", "Counted": "–", "Percentage": "–", "Points": "–", "Result": "Not a member" });
      expect(listed.filter((row) => row.Booking === "–")).toHaveLength(1);
      expect(listed.map((row) => row.Paid)).toEqual(listed.map((row) => (row.Result === "Not a member" ? "–" : row.Result === "Not in AUD" ? "NZD 1,000.00" : "AUD 1,000.00")));
      expect(listed.map((row) => row.Percentage)).toEqual(listed.map((row) => (["No points by rule", "Not a member"].includes(row.Result!) ? "–" : "2%")));
      expect([listed.at(-1)!.Points, listed[0]!.Points]).toEqual(["2,000", "0"]);
      expect(listed.map((row) => row["Booking ID"])).toEqual(made.map(({ componentId }) => componentId));
      expect(html).not.toContain("/staff/bookings");
      const linked = (await site(both).get(`${members}/${id}`)).html;
      expect(linked).toContain(`href="/staff/bookings/${made[0]!.checkoutId}"`);
      expect(linked).not.toContain(made.at(-2)!.checkoutId);
    });

    it("shows how the points of a booking came about, here and with the booking", async () => {
      await launch();
      const id = await addMember();
      const { checkoutId, componentId } = await addAward(id, await subjectOf(id), "Earned", 1_338.64);
      await database.db.run("alter table rewards.awards disable trigger reject_change");
      await database.db.run("update rewards.awards set price = 734.81, taxes = 60.5, fees = 4.99, coupon = 0, paid = 734.81, counted = 669.32 where component_booking_id = $1", [componentId]);
      await database.db.run("alter table rewards.awards enable trigger reject_change");
      const found = (html: string) => rows(html, "<h2>Paid bookings</h2>")[0]!;
      const amounts = { "Price": "AUD 734.81", "Taxes": "AUD 60.50", "Fees": "AUD 4.99", "Coupon": "AUD 0.00", "Paid with points": "AUD 0.00", "Paid": "AUD 734.81", "Counted": "AUD 669.32", "Percentage": "2%", "Points": "1,338.64" };
      expect(found((await site().get(`${members}/${id}`)).html)).toMatchObject(amounts);
      const booking = async () => {
        const { html } = await site(["support-agent"]).get(`/staff/bookings/${checkoutId}`);
        return ["Price", "Taxes", "Fees", "Counted for points", "Points"].map((name) => fact(html, name));
      };
      await database.db.run(`update booking.checkout_revision_components set minimum_total = 734.81, breakdown = '{"base":669.32,"taxes":60.5,"fees":4.99}'`);
      expect(await booking()).toEqual(["AUD 734.81", "AUD 60.50", "AUD 4.99", "AUD 669.32", "1,338.64"]);
      await database.db.run("update booking.checkout_revision_components set breakdown = null");
      await database.db.run("alter table rewards.awards disable trigger reject_change");
      await database.db.run("update rewards.awards set outcome = 'NotMember', points = 0, counted = null");
      await database.db.run("alter table rewards.awards enable trigger reject_change");
      expect(await booking()).toEqual(["AUD 734.81", "–", "–", undefined, undefined]);
    });

    it("names no amount for an entry whose award counted nothing", async () => {
      await launch();
      const id = await addMember();
      const { componentId, awardId } = await addAward(id, await subjectOf(id), "NoBreakdown", 0);
      await addEntry(database.db, { customerId: id, kind: "Reversed", available: -5, awardId, componentBookingId: componentId, dedupeKey: "a", createdAt: now });
      expect(rows((await site().get(`${members}/${id}`)).html, '<h2 id="entries">Entries</h2>')[0]!.Details).toBe("–");
    });

    it("never reads what somebody booked who was no member then", async () => {
      await launch();
      const [id, stranger] = [await addMember(), await addCustomer()];
      const { componentId, awardId } = await addAward(id, await subjectOf(id), "NotMember", 0, { paid: 1_234.56 });
      const unseen = await addAward(stranger, await subjectOf(stranger), "NotMember", 0, { paid: 1_234.56 });
      // Staff may name the booking all the same.
      await adjust(services, "staff-1", { customerId: id, points: 5, reason: "Goodwill", componentBookingId: componentId }, randomUUID());
      await addEntry(database.db, { customerId: id, kind: "Reversed", available: -5, awardId, componentBookingId: componentId, dedupeKey: "a", createdAt: now });
      const found: unknown[] = [];
      const watched: Db = {
        ...database.db,
        one: async <T>(sql: string, values?: unknown[]) => { const row = await database.db.one<T>(sql, values); found.push(row); return row; },
        query: async <T>(sql: string, values?: unknown[]) => { const all = await database.db.query<T>(sql, values); found.push(all); return all; },
      };
      services.db = watched;
      const page = (await site(both).get(`${members}/${id}`)).html;
      expect(rows(page, '<h2 id="entries">Entries</h2>').map((row) => [row.Kind, row.Details])).toEqual([["Reversed", "–"], ["Adjusted", "Goodwill"]]);
      expect([rows(page, '<h2 id="entries">Entries</h2>')[0]!.Booking, rows(page, "<h2>Paid bookings</h2>").length]).toEqual([componentId, 1]);
      const other = await site(both).get(`${members}/${stranger}`);
      expect([other.status, other.html.includes("Paid bookings"), other.html.includes("Booking ID")]).toEqual([200, false, false]);
      expect(JSON.stringify(found)).not.toMatch(/1234\.56|Novotel/);
      expect(JSON.stringify(found)).not.toContain(unseen.componentId);
    });

    it("lists entries 50 at a time", async () => {
      await launch();
      const id = await addMember();
      for (let points = 1; points <= 51; points++) await add(id, "Available", { available: points });
      const path = `${members}/${id}`;
      const one = (await site().get(path)).html;
      expect([rows(one, '<h2 id="entries">Entries</h2>').length, one.includes(`href="${path}?entries=2"`)]).toEqual([50, true]);
      const two = (await site().get(`${path}?entries=2`)).html;
      expect(rows(two, '<h2 id="entries">Entries</h2>').map((row) => row["No."])).toEqual(["1"]);
      expect(two).not.toContain("entries=3");
    });

    it("lists bookings 50 at a time", async () => {
      await launch();
      const id = await addMember();
      const path = `${members}/${id}`;
      const subject = await subjectOf(id);
      await addAward(id, subject, "Earned", 1);
      await Promise.all(Array.from({ length: 50 }, () => addAward(id, subject, "NoRule", 0)));
      const bookings = (await site().get(path)).html;
      expect([rows(bookings, "<h2>Paid bookings</h2>").length, bookings.includes(`href="${path}?bookings=2"`)]).toEqual([50, true]);
      expect(rows((await site().get(`${path}?bookings=2`)).html, "<h2>Paid bookings</h2>").map((row) => row.Result)).toEqual(["Earned"]);
    });
  });

  it("names a booking only once it is judged, and its customer was a member then", async () => {
    await launch();
    const [id, early] = [await addMember(), await addCustomer()];
    const booked = async (customerId: string) => (await startJourney(database.db, { subject: await subjectOf(customerId) }).acceptOffer(true)).componentId;
    // Paid before joining, and never judged.
    const before = await booked(early);
    later(1);
    await join(services, early, 1);
    const cancelled = await booked(id);
    await database.db.run("update booking.component_bookings set status = 'Cancelled' where id = $1", [cancelled]);
    const { componentId: judged } = await addAward(id, await subjectOf(id), "Earned", 2_000);
    const named = async (customerId: string) => rows((await site(both).get(`${members}/${customerId}`)).html, '<h2 id="entries">Entries</h2>')[0]!.Booking;
    for (const [customerId, bookingId] of [[early, before], [id, cancelled]] as const) {
      for (const path of ["/preview", ""]) {
        const { status, html } = await site(both).post(`${members}/${customerId}/adjust${path}`, { ...goodwill, bookingId, formId: randomUUID() });
        expect([status, /role="alert">(.*?)<\/p>/.exec(html)?.[1]], path).toEqual([409, "Points for this booking cannot be corrected."]);
        expect(html).not.toContain("Novotel");
      }
      // Saved before that was refused.
      await addEntry(database.db, { customerId, kind: "Adjusted", available: 5, componentBookingId: bookingId, reason: "Old", actorSubject: "staff-1", dedupeKey: randomUUID(), createdAt: now });
      expect(await named(customerId)).toBe(bookingId);
    }
    const title = "Novotel Melbourne South Wharf";
    const { html } = await adjusted(id, { bookingId: judged }, both);
    expect([fact(html, "Booking"), fact(html, "Booking ID")]).toEqual([title, judged]);
    await site().post(`${members}/${id}/adjust`, hidden(html));
    expect(await named(id)).toBe(title);
  });

  describe("a form that was used", () => {
    const paths = async () => {
      await launch();
      later(1);
      const id = await addMember();
      return [...Object.entries(forms).map(([kind, { form }]) => ({ path: `${settings}/${kind}`, form })), { path: `${members}/${id}/adjust`, form: goodwill as Record<string, string> }];
    };

    it("says so at the preview and on confirming, with a link to a new one", async () => {
      for (const { path, form } of await paths()) {
        const sent: Record<string, string> = { ...form, formId: randomUUID() };
        const saved = await site().post(path, sent);
        expect(saved.status, path).toBe(303);
        const other = { ...sent, reason: "Other" };
        for (const [address, values] of [[`${path}/preview`, other], [`${path}/preview`, sent], [path, other]] as const) {
          const { status, html } = await site().post(address, values);
          expect([status, /role="alert">(.*?)<\/p>/.exec(html)?.[1], html.includes(`<a class="button" href="${path}">`)], address)
            .toEqual([409, "This form was already saved. Open a new one for another change.", true]);
          const saves = path.endsWith("/adjust") ? [`${path.replace("/adjust", "")}#entries`, "Entries"] : [`${settings}#history`, "History"];
          expect(html, address).toContain(`<a class="button" href="${saves[0]}">${saves[1]}</a>`);
          expect(shown(html), address).toEqual({ ...form, reason: values.reason });
        }
        const again = await site().post(path, sent);
        expect([again.status, again.location], path).toEqual([303, saved.location]);
        expect((await site().get(path)).status, path).toBe(200);
      }
    });

    it("is still new to a colleague, and before anything is saved", async () => {
      for (const { path, form } of await paths()) {
        const sent = { ...form, formId: randomUUID() };
        for (const _ of [1, 2]) expect((await site().post(`${path}/preview`, sent)).status, path).toBe(200);
        await site().post(path, sent);
        expect((await site(manager, "staff-2").post(`${path}/preview`, sent)).status, path).toBe(200);
      }
    });
  });

  describe("an adjustment", () => {
    it("shows the balance before and after, and is made once", async () => {
      await launch();
      const id = await addMember("ada@example.com");
      const { componentId, awardId } = await addAward(id, await subjectOf(id), "Earned", 200);
      const ofAward = { customerId: id, awardId, componentBookingId: componentId, createdAt: now };
      await addEntry(database.db, { ...ofAward, kind: "Pending", pending: 200, dedupeKey: "a" });
      await addEntry(database.db, { ...ofAward, kind: "Available", available: 1_000, dedupeKey: "b" });
      await database.db.run("insert into rewards.due_awards (award_id, due_at) values ($1, $2)", [awardId, now]);
      const page = (await site().get(`${members}/${id}`)).html;
      expect(shown(page)).toEqual({ points: "", bookingId: "", belowZero: "", reason: "" });
      for (const [, name] of page.matchAll(/<(?:input|textarea) id="(\w+)"/g)) expect(page, name).toContain(`<label for="${name}">`);

      const sent = { ...goodwill, points: "-300", bookingId: componentId, formId: hidden(page).formId! };
      const seen = await site().post(`${members}/${id}/adjust/preview`, sent);
      const facts = {
        "Customer ID": id, "Email": "ada@example.com", "Points": "−300 (−AUD 3.00)", "Pending before": "200 (AUD 2.00)", "Pending after": "0 (AUD 0.00)", "Available before": "1,000 (AUD 10.00)", "Available after": "900 (AUD 9.00)", "Booking ID": componentId, "Reason": "Late <b>",
      };
      for (const [name, value] of Object.entries(facts)) expect(fact(seen.html, name), name).toBe(value);
      expect([hidden(seen.html), seen.html.includes("<b>"), await count("entries")]).toEqual([sent, false, 2]);

      const back = await site().post(`${members}/${id}/adjust/form`, hidden(seen.html));
      expect([shown(back.html), hidden(back.html)]).toEqual([{ points: "-300", bookingId: componentId, belowZero: "", reason: "Late <b>" }, { formId: sent.formId }]);

      const together = await Promise.all([1, 2, 3].map(() => site().post(`${members}/${id}/adjust`, hidden(seen.html))));
      const again = await site().post(`${members}/${id}/adjust`, { ...hidden(seen.html), points: "−300", bookingId: componentId.toUpperCase() });
      for (const { status, location } of [...together, again]) expect([status, location]).toEqual([303, `${members}/${id}?done=adjusted`]);
      expect(await balanceOf(database.db, id)).toEqual({ available: 900, pending: 0, reserved: 0 });
      expect((await site().get(`${members}/${id}?done=adjusted`)).html).toContain('role="status">The balance is corrected.');
      expect(await database.db.one("select reason, actor_subject, component_booking_id from rewards.entries where kind = 'Adjusted'"))
        .toEqual({ reason: "Late <b>", actor_subject: "staff-1", component_booking_id: componentId });
    });

    it("is made once from one form, also with other values", async () => {
      await launch();
      const id = await addMember();
      const formId = randomUUID();
      expect((await site().post(`${members}/${id}/adjust`, { ...goodwill, formId })).status).toBe(303);
      for (const change of [{ points: "+50" }, { reason: "Other" }]) {
        const { status, html } = await site().post(`${members}/${id}/adjust`, { ...goodwill, ...change, formId });
        expect([status, html.includes(messages.rewards_request_reused!)]).toEqual([409, true]);
      }
      expect((await balanceOf(database.db, id)).available).toBe(500);
    });

    it("keeps one form's change to the member it was made for", async () => {
      await launch();
      const [one, two] = [await addMember(), await addMember()];
      const formId = randomUUID();
      const statuses = [];
      for (const id of [one, two]) statuses.push((await site().post(`${members}/${id}/adjust`, { ...goodwill, formId })).status);
      expect([...statuses, (await balanceOf(database.db, one)).available, (await balanceOf(database.db, two)).available]).toEqual([303, 409, 500, 0]);
    });

    it.each([
      [{ points: "" }, 400, "Enter whole points up to 1,000,000, such as +500 or -500."], [{ points: "0" }, 400, "Enter whole points up to 1,000,000, such as +500 or -500."],
      [{ points: "1.5" }, 400, "Enter whole points up to 1,000,000, such as +500 or -500."], [{ points: "1000001" }, 400, "Enter whole points up to 1,000,000, such as +500 or -500."],
      [{ points: "-101" }, 409, "There are not enough available points."], [{ bookingId: randomUUID() }, 400, "This customer has no booking with this ID."],
      [{ bookingId: "nonsense" }, 400, "This customer has no booking with this ID."], [{ reason: " " }, 400, "Enter the reason."], [{ reason: "x".repeat(501) }, 400, "Shorten the reason to 500 characters."],
    ] as [Record<string, string>, number, string][])("refuses the same in the preview and on confirming: %j", async (change, status, message) => {
      await launch();
      const id = await addMember();
      await add(id, "Available", { available: 100 });
      const { formId, ...sent }: Record<string, string> = { ...goodwill, formId: randomUUID(), ...change };
      for (const path of ["/preview", ""]) {
        const refused = await site().post(`${members}/${id}/adjust${path}`, { ...sent, formId: formId! });
        expect([refused.status, /role="alert">(.*?)<\/p>/.exec(refused.html)?.[1]], path).toEqual([status, message]);
        expect([shown(refused.html), hidden(refused.html)]).toEqual([{ ...sent, reason: sent.reason!.trim() }, { formId }]);
      }
      expect(await count("entries")).toBe(1);
    });

    it("goes below zero only when that is ticked, and shows it first", async () => {
      await launch();
      const id = await addMember();
      await add(id, "Available", { available: 100 });
      const path = `${members}/${id}/adjust`;
      const sent = { ...goodwill, points: "-350", formId: randomUUID() };
      for (const belowZero of ["", "no"]) {
        for (const address of ["/preview", ""]) expect((await site().post(path + address, { ...sent, belowZero })).status).toBe(409);
      }
      const { html } = await site().post(`${path}/preview`, { ...sent, belowZero: "yes" });
      expect(["Below zero", "Available before", "Available after"].map((name) => fact(html, name))).toEqual(["Yes", "100 (AUD 1.00)", "−250 (−AUD 2.50)"]);
      expect(shown((await site().post(`${path}/form`, hidden(html))).html).belowZero).toBe("yes");
      expect((await site().post(path, hidden(html))).status).toBe(303);
      expect((await balanceOf(database.db, id)).available).toBe(-250);
      expect(fact((await adjusted(id)).html, "Below zero")).toBe("No");
    });

    it("is refused to whom the points belong, in the preview and on confirming", async () => {
      await launch();
      const id = await addMember();
      const own = site(manager, await subjectOf(id));
      for (const path of ["/preview", ""]) {
        const { status, html } = await own.post(`${members}/${id}/adjust${path}`, { ...goodwill, formId: randomUUID() });
        expect([status, /role="alert">(.*?)<\/p>/.exec(html)?.[1]], path).toEqual([409, "You cannot adjust your own points."]);
      }
      expect(await count("entries")).toBe(0);
    });

    it("is refused once the account is closed, and the entry that took the points is listed", async () => {
      await launch();
      const id = await addMember();
      await add(id, "Available", { available: 800 });
      await add(id, "Pending", { pending: 7 });
      expect((await testClient(database.db, { now: () => now }).as(await subjectOf(id)).send("POST", "/me/close", { pointsLost: 807 })).status).toBe(204);
      for (const change of [{}, { points: "-5", belowZero: "yes" }]) {
        for (const path of ["/preview", ""]) {
          const { status, html } = await site().post(`${members}/${id}/adjust${path}`, { ...goodwill, ...change, formId: randomUUID() });
          expect([status, /role="alert">(.*?)<\/p>/.exec(html)?.[1]], path).toEqual([409, "This account is closed."]);
        }
      }
      const { html } = await site().get(`${members}/${id}`);
      expect(rows(html, '<h2 id="entries">Entries</h2>')[0]).toMatchObject({ "Kind": "Forfeited", "Available": "−800", "Pending": "−7", "Reserved": "0", "Booking": "–", "Details": "Account closed", "By": "–" });
      expect(["Available", "Pending", "Reserved"].map((name) => fact(html, name))).toEqual(["0 (AUD 0.00)", "0 (AUD 0.00)", "0 (AUD 0.00)"]);
      expect(await count("entries")).toBe(3);
      expect([html.includes('<span class="pill plain">Closed</span>'), html.includes("Adjust points"), html.includes("/adjust")]).toEqual([true, false, false]);
    });

    it("takes no more than the named booking holds", async () => {
      await launch();
      const id = await addMember();
      await add(id, "Available", { available: 1_000 });
      const { componentId } = await addAward(id, await subjectOf(id), "NoRule", 0);
      for (const path of ["/preview", ""]) {
        const { status, html } = await site().post(`${members}/${id}/adjust${path}`, { ...goodwill, points: "-1", bookingId: componentId, formId: randomUUID() });
        expect([status, /role="alert">(.*?)<\/p>/.exec(html)?.[1]], path).toEqual([409, "This booking does not have that many points."]);
      }
      expect(await count("entries")).toBe(1);
    });

    it("cannot use a form without its ID", async () => {
      await launch();
      const id = await addMember();
      for (const path of ["", "/preview", "/form"]) {
        const { status, html } = await site().post(`${members}/${id}/adjust${path}`, goodwill);
        expect([status, html.includes("This form cannot be used. Open a new one."), hidden(html)], path).toEqual([400, true, {}]);
      }
      expect(await count("entries")).toBe(0);
    });
  });

  describe("who may use them", () => {
    const pages = (id: string) => [area, members, `${members}/${id}`, `${members}/${id}/adjust`, settings, ...Object.keys(forms).map((kind) => `${settings}/${kind}`)];
    const posts = (id: string) => [members, ...[`${members}/${id}/adjust`, ...Object.keys(forms).map((kind) => `${settings}/${kind}`)].flatMap((path) => [path, `${path}/preview`, `${path}/form`])];
    const everything = { ...forms.earning!.form, ...ruleForm, pointsPerAud: "50", channel: "PayPal", minimumPoints: "5", fee: "1", belowZero: "yes", terms: "x", points: "5", bookingId: "", formId: randomUUID(), query: "ada@example.com" };
    const saved = async () => Promise.all(["earning_rules", "earning_settings", "point_values", "terms", "payout_channels", "redemption_settings", "programme_changes", "entries"].map(count));

    it("is only a rewards manager, on every page and form", async () => {
      await launch();
      const id = await addMember("ada@example.com");
      const before = await saved();
      const statuses = async (roles: string[] | null) => {
        const seen = new Set<number>();
        for (const path of pages(id)) seen.add((await site(roles).get(path)).status);
        for (const path of posts(id)) seen.add((await site(roles).post(path, everything)).status);
        return [...seen];
      };
      for (const roles of [["support-agent"], ["legal-hold-officer"], []]) expect(await statuses(roles)).toEqual([403]);
      expect(await statuses(null)).toEqual([303]);
      expect(await saved()).toEqual(before);
      for (const path of pages(id)) expect((await site().get(path)).status, path).toBe(200);
    });

    it("needs two-step sign-in first", async () => {
      await launch();
      const id = await addMember();
      const before = await saved();
      const app = createAdminApp({ ...services, authenticate: async () => ({ subject: "staff-1", email: null, roles: manager, needsTwoStep: true }) }, {} as StaffSignIn);
      for (const path of pages(id)) expect((await app.request(origin + path)).headers.get("location"), path).toBe("/set-up-two-step");
      for (const path of posts(id)) {
        const sent = await app.request(origin + path, { method: "POST", headers: { origin }, body: new URLSearchParams(everything) });
        expect([sent.status, sent.headers.get("location")], path).toEqual([303, "/set-up-two-step"]);
      }
      expect(await saved()).toEqual(before);
    });

    it("refuses what another website sends", async () => {
      await launch();
      const id = await addMember();
      const before = await saved();
      for (const path of posts(id)) {
        for (const from of [null, "https://evil.example"]) expect((await site().post(path, everything, from)).status, path).toBe(403);
      }
      expect(await saved()).toEqual(before);
    });

    it("keeps to the limit of requests", async () => {
      services.allow = async (name) => name !== "SUPPORT";
      expect((await site().get(area)).status).toBe(429);
    });
  });

  describe("while points are switched off", () => {
    it("can be read, corrected and paused, and nothing is published or started", async () => {
      await launch();
      const id = await addMember("ada@example.com");
      services.rewardsEnabled = false;
      for (const path of [area, members, settings, `${members}/${id}`, `${settings}/pause`]) expect((await site().get(path)).status, path).toBe(200);
      const page = (await site().get(settings)).html;
      expect(["rule", "earning", "value", "terms", "checkout", "start", "pause"].filter((kind) => page.includes(`href="${settings}/${kind}"`))).toEqual(["pause"]);

      const kinds = ["rule", "earning", "value", "terms", "checkout", "start"];
      const counts = () => Promise.all(kinds.map((kind) => count(forms[kind]!.table)));
      const before = await counts();
      for (const kind of kinds) {
        const sent = { ...forms[kind]!.form, formId: randomUUID() };
        const path = `${settings}/${kind}`;
        for (const { status, html } of [await site().get(path), await site().post(path, sent), await site().post(`${path}/preview`, sent), await site().post(`${path}/form`, sent)]) {
          expect([status, html.includes("<h1>Points are switched off</h1>")], kind).toEqual([409, true]);
        }
      }
      expect(await counts()).toEqual(before);

      expect((await site().post(members, { query: "ada@example.com" })).location).toBe(`${members}/${id}`);
      expect((await site().post(`${members}/${id}/adjust`, hidden((await adjusted(id)).html))).status).toBe(303);
      expect((await balanceOf(database.db, id)).available).toBe(500);
      later(1);
      expect((await publish("pause")).status).toBe(303);
      expect(await isRunningAt(database.db, now)).toBe(false);
      // Then there is nothing to pause, and starting has to wait.
      const paused = (await site().get(settings)).html;
      expect(paused).not.toMatch(/settings\/(start|pause)"/);
    });
  });

  it("has words for every code of the points functions", () => {
    const source = ["settings.ts", "earning-settings.ts", "ledger.ts", "staff.ts"].map((name) => readFileSync(joinPath(import.meta.dirname, "../src/rewards", name), "utf8")).join("\n")
      + readFileSync(joinPath(import.meta.dirname, "../src/admin/rewards.ts"), "utf8").replace(/export const messages[^]*?\n};/, "");
    const codes = [...source.replaceAll(/`rewards_\$\{name\}(_\w+)`/g, '"rewards_reason$1" "rewards_terms$1"').matchAll(/"(rewards_[a-z_]+)"/g)].map(([, code]) => code!);
    expect(new Set(codes).size).toBeGreaterThan(22);
    expect([...new Set(codes)].filter((code) => !Object.hasOwn(messages, code))).toEqual([]);
    // And none that nothing answers.
    expect(Object.keys(messages).filter((code) => code.startsWith("rewards_") && !codes.includes(code) && code !== "rewards_off")).toEqual([]);
  });
});
