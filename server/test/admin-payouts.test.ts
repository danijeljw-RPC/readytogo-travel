import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { messages } from "../src/admin/rewards.ts";
import type { Services } from "../src/lib/api.ts";
import { fromCents, toCents } from "../src/lib/money.ts";
import { settlePoints } from "../src/rewards/earn.ts";
import { addEntry, balanceOf } from "../src/rewards/ledger.ts";
import { join } from "../src/rewards/members.ts";
import { maskRecipient } from "../src/rewards/payout-recipient.ts";
import type { Channel } from "../src/rewards/payout-settings.ts";
import { addEvent, approve, claim, correctPaid, markUnclear, recordFailed, recordPaid, reject, sealRecipient, takeOver } from "../src/rewards/payouts.ts";
import { publishRule, publishTerms, publishValue, setRunning } from "../src/rewards/settings.ts";
import { testClient, testPayments, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";

/** Every way to write to the log. */
const logs = (Object.keys(console) as (keyof Console)[]).filter((name) => typeof console[name] === "function" && name !== "Console")
  .map((name) => vi.spyOn(console, name as "log").mockImplementation(() => {}));
const logged = () => JSON.stringify(logs.flatMap((log) => log.mock.calls));

const origin = "https://admin.example.test";
const area = "/staff/payouts";
const officer = ["payout-officer"];
const manager = ["rewards-manager"];
const [ana, ben] = ["staff-ana", "staff-ben"];
const start = new Date("2027-01-10T00:00:00.000Z");
const minute = 60_000;
const own = { name: "Marlowe Pemberton", account: "marlowe@pemberton.example" };
const secret = /pemberton|marlowe/i;

describe("the staff payout pages", () => {
  const database = useDatabase();
  let services: Services;
  let now = start;
  const later = (minutes: number) => { now = new Date(now.getTime() + minutes * minute); };
  beforeEach(async () => {
    now = start;
    for (const log of logs) log.mockClear();
    await database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.notification_outbox, rewards.programme_changes, rewards.point_values, rewards.terms,
      rewards.earning_rules, rewards.payout_channels, rewards.members, consumer.customers, auth."user" cascade`);
    services = { ...testServices(database.db), now: () => now };
    for (const [id, name] of [[ana, "Ana <Staff>"], [ben, "Ben"]]) {
      await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, $2, $3, true, 'payout-officer')`, [id, name, `${id}@example.com`]);
    }
    for (const result of [
      await publishRule(services, ana, { product: "Hotel", provider: null, percentage: 2, maximumPoints: null, startsAt: null, reason: "Test" }, randomUUID()),
      await publishValue(services, ana, { pointsPerAud: 100, reason: "Test" }, randomUUID()), await publishTerms(services, ana, { body: "Terms", reason: "Test" }, randomUUID()),
      await setRunning(services, ana, { isRunning: true, reason: "Test" }, randomUUID()),
    ]) expect(result).toMatchObject({ ok: true });
  });

  const site = (subject = ana, roles: string[] | null = officer, needsTwoStep = false) => {
    const app = createAdminApp({ ...services, authenticate: async () => roles && { subject, email: "staff@example.com", roles, needsTwoStep } }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), stored: response.headers.get("cache-control"), refresh: response.headers.get("refresh"), html: await response.text() });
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
    ...[...page.matchAll(/<textarea id="(\w+)"[^>]*>([^<]*)<\/textarea>/g)].map(([, name, value]) => [name!, plain(value!)]),
  ]);
  const text = (html: string) => plain(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  const fact = (page: string, name: string) => {
    const found = new RegExp(`<dt>${name.replaceAll("'", "&#39;").replace(/[()]/g, "\\$&")}</dt><dd>(.*?)</dd>`, "s").exec(page)?.[1];
    return found === undefined ? undefined : text(found);
  };
  /** The rows of the table under this heading, or of the first one, each as heading and text. */
  const rows = (page: string, heading = "") => {
    if (!page.includes(heading)) return [];
    const table = page.slice(page.indexOf(heading)).split("</table>")[0]!;
    return [...table.matchAll(/<tr>(<td.*?)<\/tr>/gs)].map(([, cells]) =>
      Object.fromEntries([...cells!.matchAll(/<td data-label="([^"]*)"><div>(.*?)<\/div><\/td>/gs)].map(([, name, value]) => [plain(name!), text(value!)])));
  };
  const alert = (page: string) => { const found = /role="alert">(.*?)<\/p>/.exec(page)?.[1]; return found && plain(found); };
  const status = (page: string) => /role="status">(.*?)<\/p>/.exec(page)?.[1];

  const addMember = async (email: string | null = null, points = 5000) => {
    const [id, subject] = [randomUUID(), `customer-${randomUUID()}`];
    await database.db.run(
      `insert into consumer.customers (id, subject, status, preferred_locale, display_currency, adult_confirmed_at, adult_policy_version, created_at, updated_at)
       values ($1, $2, 'Active', 'en-AU', 'AUD', $3, 'x', $3, $3)`, [id, subject, now]);
    if (email) await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, 'Marlowe Pemberton', $2, true, '')`, [subject, email]);
    expect(await join(services, id, 1)).toEqual({ ok: true });
    if (points) await give(id, points);
    return { id, subject };
  };
  const give = (customerId: string, available: number) =>
    addEntry(database.db, { customerId, kind: available < 0 ? "Reversed" : "Available", available, dedupeKey: randomUUID(), createdAt: now });
  interface Asked { email?: string | null; channel?: Channel; points?: number; recipient?: typeof own }
  /** A payout as `requestPayout` saves it, of 1,234 points that are worth AUD 12.34, less a fee of 1.00. */
  const request = async ({ email = null, channel = "PayPal", points = 1234, recipient = own }: Asked = {}) => {
    const customer = await addMember(email, Math.max(5000, points));
    const id = randomUUID();
    const masked = maskRecipient(recipient);
    await database.db.transaction(async (tx) => {
      await tx.run(
        `insert into rewards.payouts (id, customer_id, request_key, status, channel, points, points_per_aud, fee, amount, terms_version, requested_at, masked_name, masked_account, recipient)
         values ($1, $2, 'key', 'Requested', $3, $4, 100, 1, $5, 1, $6, $7, $8, $9)`,
        [id, customer.id, channel, points, fromCents(points - 100), now, masked.name, masked.account, sealRecipient(testPayments.dataKeys, id, recipient)]);
      await addEvent(tx, { payoutId: id, action: "Requested", actorSubject: customer.subject, at: now });
      await addEntry(tx, { customerId: customer.id, kind: "Reserved", available: -points, reserved: points, payoutId: id, dedupeKey: `payout:${id}:reserved`, createdAt: now });
    });
    return { id, customer, amount: fromCents(toCents(points / 100) - 100) };
  };
  type Situation = "Requested" | "Approved" | "Paying" | "Unclear" | "Paid" | "Rejected" | "Failed";
  /** Brings a new payout there. Ben approves it and Ana pays it. */
  const inSituation = async (situation: Situation, asked: Asked = {}, reference = `Ref-${randomUUID()}`) => {
    const payout = await request(asked);
    const { id, amount } = payout;
    const ok = async (result: Promise<{ ok: boolean }>) => { expect(await result).toMatchObject({ ok: true }); };
    if (situation === "Rejected") await ok(reject(services, ben, id, { seen: "Requested", reason: "Test" }, randomUUID()));
    if (situation === "Requested" || situation === "Rejected") return payout;
    await ok(approve(services, ben, id, randomUUID()));
    if (situation === "Approved") return payout;
    await ok(claim(services, ana, id, randomUUID()));
    if (situation === "Unclear") await ok(markUnclear(services, ana, id, "No answer", randomUUID()));
    if (situation === "Paid") await ok(recordPaid(services, ana, id, { reference, amount, paidOn: "2027-01-10" }, randomUUID()));
    if (situation === "Failed") await ok(recordFailed(services, ana, id, "Refused", randomUUID()));
    return payout;
  };

  describe("the queue", () => {
    const list = async (show: string) => {
      const { status, html } = await site().get(`${area}?status=${show}`);
      expect(status).toBe(200);
      return { html, rows: rows(html) };
    };

    it("shows the open ones oldest first, with who is paying and what is unclear, and no recipient", async () => {
      await inSituation("Paying", { email: "one@example.com" });
      later(1);
      const second = await inSituation("Unclear", { email: "two@example.com", channel: "Wise", points: 200_000 });
      later(24 * 60 - 1);
      const { html, rows: listed } = await list("paying");
      expect(listed).toEqual([
        { "Requested": "10 Jan 2027, 11:00 Sydney", "Customer's email": "one@example.com", "Channel": "PayPal", "Amount": "AUD 11.34", "Status": "Paying", "Claimed by": "Ana <Staff>", "Open for": "1 day" },
        { "Requested": "10 Jan 2027, 11:01 Sydney", "Customer's email": "two@example.com", "Channel": "Wise", "Amount": "AUD 1,999.00", "Status": "Paying Unclear", "Claimed by": "Ana <Staff>", "Open for": "0 days" },
      ]);
      expect(html).toContain(`<a href="${area}/${second.id}">`);
      expect(html).not.toMatch(secret);
      expect(html).not.toMatch(/•|<Staff>/);
    });

    it("counts each status, and starts with what waits for a decision", async () => {
      for (const situation of ["Requested", "Requested", "Approved", "Paying", "Paid", "Failed"] as const) await inSituation(situation);
      const { html } = await site().get(area);
      const views = [...html.matchAll(/<a href="\/staff\/payouts\?status=(\w+)"( aria-current="page")?>([^<]+)<\/a>/g)].map(([, name, current, label]) => [name, label, current !== undefined]);
      expect(views).toEqual([
        ["requested", "Requested (2)", true], ["approved", "Approved (1)", false], ["paying", "Paying (1)", false],
        ["paid", "Paid (1)", false], ["cancelled", "Cancelled (0)", false], ["rejected", "Rejected (0)", false], ["failed", "Failed (1)", false],
      ]);
      expect(rows(html)).toHaveLength(2);
      expect((await list("cancelled")).html).toContain("No payouts.");
    });

    it("shows the ended ones newest first, without a mark that no longer matters", async () => {
      const first = await inSituation("Unclear", { email: "one@example.com" });
      later(1);
      const second = await inSituation("Paying", { email: "two@example.com" });
      later(1);
      expect(await recordFailed(services, ana, first.id, "Refused", randomUUID())).toMatchObject({ ok: true });
      later(1);
      expect(await recordFailed(services, ana, second.id, "Refused", randomUUID())).toMatchObject({ ok: true });
      expect((await list("failed")).rows.map((row) => [row["Customer's email"], row.Status])).toEqual([["two@example.com", "Failed"], ["one@example.com", "Failed"]]);
    });

    it("keeps one order when times are the same", async () => {
      // Read without an index, whose own order would hide what the query leaves open.
      const links = (show: string) => database.db.transaction(async (tx) => {
        await tx.run("set local enable_indexscan = off");
        await tx.run("set local enable_indexonlyscan = off");
        await tx.run("set local enable_bitmapscan = off");
        const { db } = services;
        services.db = tx;
        const { html } = await list(show);
        services.db = db;
        return [...html.matchAll(/<a href="\/staff\/payouts\/([0-9a-f-]{36})">/g)].map(([, id]) => id);
      });
      const ids = [];
      for (let count = 0; count < 6; count++) ids.push((await request()).id);
      expect(await links("requested")).toEqual([...ids].sort());
      const older = await inSituation("Paying");
      later(1);
      const newer = [await inSituation("Paying"), await inSituation("Paying"), await inSituation("Paying"), await inSituation("Paying")].map(({ id }) => id);
      later(1);
      for (const id of [...newer, older.id]) expect(await recordFailed(services, ana, id, "Refused", randomUUID())).toMatchObject({ ok: true });
      expect(await links("failed")).toEqual([older.id, ...newer.sort()]);
    });

    it("comes 50 at a time, and not under another name", async () => {
      for (let index = 0; index <= 50; index++) { await request({ points: 1000 + index }); later(1); }
      const one = (await site().get(area)).html;
      expect([rows(one).length, one.includes(`href="${area}?status=requested&amp;page=2"`)]).toEqual([50, true]);
      const two = (await site().get(`${area}?status=requested&page=2`)).html;
      expect([rows(two).map((row) => row.Amount), two.includes("page=3")]).toEqual([["AUD 9.50"], false]);
      for (const query of ["status=Requested", "status=", "status=toString", "status=paid&page=0", "status=paid&page=x"]) expect((await site().get(`${area}?${query}`)).status, query).toBe(404);
    });

    it("is in the menu of payout officers", async () => {
      expect((await site().get("/")).html).toContain(`<a href="${area}">Payouts</a>`);
      expect((await site(ana, [...manager, "support-agent"]).get("/")).html).not.toContain(area);
    });
  });

  describe("finding a payout", () => {
    it("takes its ID or the payment reference, however it is written, and keeps both out of the address", async () => {
      const { id } = await inSituation("Paid", {}, "9AB777xyz");
      expect((await site().get(area)).html).toMatch(/<form class="lookup" method="post" action="\/staff\/payouts\/find"[^]*<label for="query">Payout ID or payment reference<\/label>/);
      for (const query of [id, ` ${id.toUpperCase()} `, "9AB777xyz", "#9ab 777 XYZ"]) {
        const found = await site().post(`${area}/find`, { query });
        expect([found.status, found.location], query).toEqual([303, `${area}/${id}`]);
      }
      for (const query of ["9AB777", "", "#", "%", "\0", "ü", randomUUID(), '"><b>']) {
        const none = await site().post(`${area}/find`, { query });
        expect([none.status, none.html.includes("No payout matches."), none.html.includes("<b>"), shown(none.html).query], query).toEqual([200, true, false, query.replaceAll("\0", "")]);
      }
      expect(logged()).not.toMatch(/9AB/i);
    });

    it("lists all that have the reference on different channels", async () => {
      await inSituation("Paid", {}, "SAME-1");
      await inSituation("Paid", { channel: "Wise" }, "same-1");
      const { status: answered, html } = await site().post(`${area}/find`, { query: "SAME-1" });
      expect([answered, new Set(rows(html).map((row) => row.Channel))]).toEqual([200, new Set(["PayPal", "Wise"])]);
    });
  });

  /** What can be done from this page, by the links and forms on it. */
  const offered = (html: string, id: string) => [
    ...[...html.matchAll(new RegExp(`href="${area}/${id}/([a-z-]+)"`, "g"))].map(([, step]) => step!), ...(html.includes(`<form class="actions" method="post" action="${area}/${id}">`) ? ["show"] : [])];
  const events = async (id: string) => (await database.db.query<{ action: string; actor_subject: string }>("select action, actor_subject from rewards.payout_events where payout_id = $1 order by id", [id]))
    .map(({ action, actor_subject: actor }) => [action, actor]);
  /** A paid booking of this customer whose points are in the balance. */
  const addBooking = async ({ id, subject }: { id: string; subject: string }, points: number) => {
    const { id: checkoutId, componentId } = await startJourney(database.db, { subject }).acceptOffer(true);
    const { id: awardId } = (await database.db.one<{ id: number }>(
      `insert into rewards.awards (component_booking_id, customer_id, outcome, rule_id, value_id, paid, points, created_at)
       values ($1, $2, 'Earned', (select max(id) from rewards.earning_rules), (select max(id) from rewards.point_values), 1000, $3, $4) returning id`, [componentId, id, points, now]))!;
    await addEntry(database.db, { customerId: id, kind: "Available", available: points, awardId, componentBookingId: componentId, dedupeKey: randomUUID(), createdAt: now });
    return { checkoutId, componentId, stop: () => database.db.run("update booking.component_bookings set status = 'Cancelled' where id = $1", [componentId]) };
  };

  describe("a payout's page", () => {
    it("shows what was asked, by whom and what it is worth, with the recipient masked", async () => {
      const { id, customer } = await inSituation("Requested", { email: "one@example.com" });
      const { status: answered, stored, html } = await site().get(`${area}/${id}`);
      expect([answered, stored]).toEqual([200, "no-store"]);
      const expected = {
        "Points": "1,234", "Points for AUD 1": "100", "Value": "AUD 12.34", "Fee": "AUD 1.00", "Amount": "AUD 11.34", "Channel": "PayPal", "Recipient": "M••• P•••", "Account": "m•••@pemberton.example",
        "Customer's email": "one@example.com", "Customer ID": customer.id, "Payout ID": id, "Terms": "Version 1", "Requested": "10 Jan 2027, 11:00 Sydney", "Available": "3,766", "Pending": "0", "Reserved": "1,234",
      };
      expect(Object.fromEntries(Object.keys(expected).map((name) => [name, fact(html, name)]))).toEqual(expected);
      for (const name of ["Claimed by", "First claimed", "Marked unclear", "Payment reference", "Date paid", "Ended"]) expect(fact(html, name), name).toBeUndefined();
      expect(html).toContain('<span class="pill wait">Requested</span>');
      expect(html).not.toMatch(/marlowe/i);
      expect(html).not.toContain("/staff/rewards");
      expect((await site(ana, [...officer, ...manager]).get(`${area}/${id}`)).html).toContain(`<a href="/staff/rewards/members/${customer.id}">`);
      expect(logs.flatMap((log) => log.mock.calls).map(([line]) => JSON.parse(line as string))).toEqual(Array(2).fill({ message: "staff member viewed payout", subject: ana, payoutId: id }));
    });

    it("has the start of its ID in the browser's title, as its steps have", async () => {
      const { id } = await inSituation("Paying");
      const title = async (path: string) => /<title>(.*?) \|/.exec((await site().get(`${area}/${id}${path}`)).html)?.[1];
      expect([await title(""), await title("/paid")]).toEqual([`Payout ${id.slice(-8)}`, `Record as paid, ${id.slice(-8)}`]);
      const { html } = await site().post(`${area}/${id}/paid/preview`, await opened("paid", id));
      expect(html).toContain(`<title>Check the payment, ${id.slice(-8)} |`);
    });

    it("warns whoever opens it that a payment may have been made, once it was taken over or is unclear", async () => {
      const warning = '<p class="notice error" role="alert">A payment may already have been made</p>';
      const [plainly, unclear, taken] = [await inSituation("Paying"), await inSituation("Unclear"), await inSituation("Paying")];
      expect(await takeOver(services, ben, taken.id, { from: ana, reason: "On leave" }, randomUUID())).toMatchObject({ ok: true });
      for (const subject of [ana, ben, "staff-cam", unclear.customer.subject]) {
        expect((await site(subject).get(`${area}/${plainly.id}`)).html).not.toContain(warning);
        for (const { id } of [unclear, taken]) {
          const { html } = await site(subject).get(`${area}/${id}`);
          const panel = html.slice(html.indexOf('<section class="panel">')).split("</section>")[0]!;
          expect(panel.indexOf(warning)).toBeGreaterThan(panel.indexOf("Claimed by"));
          if (panel.includes("Show recipient")) expect(panel.indexOf(warning)).toBeLessThan(panel.indexOf("Show recipient"));
        }
      }
      for (const [subject, { id }] of [[ana, unclear], [ben, taken]] as const) {
        const { html } = await site(subject).post(`${area}/${id}`, { formId: randomUUID() });
        expect([fact(html, "Account"), html.includes(warning)]).toEqual([own.account, true]);
      }
      // Once it ended, what became of it is known.
      expect(await recordFailed(services, ana, unclear.id, "Refused", randomUUID())).toMatchObject({ ok: true });
      expect(await recordFailed(services, ben, taken.id, "Refused", randomUUID())).toMatchObject({ ok: true });
      for (const { id } of [unclear, taken]) expect((await site().get(`${area}/${id}`)).html).not.toContain(warning);
    });

    it("shows how it was paid", async () => {
      const { id } = await inSituation("Paid", {}, "Ref-1");
      const { html } = await site(ben).get(`${area}/${id}`);
      const time = "10 Jan 2027, 11:00 Sydney";
      expect(["Claimed by", "First claimed", "Payment reference", "Date paid", "Ended", "Reserved"].map((name) => fact(html, name))).toEqual(["Ana <Staff>", time, "Ref-1", "10 Jan 2027", time, "0"]);
    });

    it("tells its history with who, when and why, and does not name the customer", async () => {
      const { id } = await request();
      later(1);
      await approve(services, ben, id, randomUUID());
      await claim(services, "gone", id, randomUUID());
      later(1);
      await takeOver(services, ana, id, { from: "gone", reason: "On <b>leave</b>\nToday" }, randomUUID());
      const { html } = await site(ben).get(`${area}/${id}`);
      const history = [...html.slice(html.indexOf("History")).matchAll(/<article>(.*?)<\/article>/gs)].map(([, article]) => text(article!));
      expect(history).toEqual([
        "Requested, Customer, 10 Jan 2027, 11:00 Sydney", "Approved, Ben, 10 Jan 2027, 11:01 Sydney", "Claimed, gone, 10 Jan 2027, 11:01 Sydney", "Taken over, Ana <Staff>, 10 Jan 2027, 11:02 Sydney On <b>leave</b> Today",
      ]);
      expect(html).not.toMatch(/<b>|<Staff>/);
      expect(fact(html, "Claimed by")).toBe("Ana <Staff>");
    });

    it("keeps the reference in the history when it was corrected, and is found by it", async () => {
      const { id } = await inSituation("Paid", {}, "Ref-1");
      expect(await correctPaid(services, ben, id, "Another payout", randomUUID())).toMatchObject({ ok: true });
      const { html } = await site().get(`${area}/${id}`);
      const last = [...html.slice(html.indexOf("History")).matchAll(/<article>(.*?)<\/article>/gs)].map(([, article]) => text(article!)).at(-1);
      expect(last).toBe("Corrected, Ben, 10 Jan 2027, 11:00 Sydney Payment reference Ref-1 Date paid 10 Jan 2027 Another payout");
      expect(offered(html, id)).toEqual([]);
      expect((await site().post(`${area}/find`, { query: "ref-1" })).location).toBe(`${area}/${id}`);
    });

    it("is not found under an unknown ID", async () => {
      for (const id of [randomUUID(), "nonsense"]) {
        expect((await site().get(`${area}/${id}`)).status).toBe(404);
        expect((await site().post(`${area}/${id}`, { formId: randomUUID() })).status).toBe(404);
      }
    });

    it.each([
      ["Requested", ["approve", "reject"], ["approve", "reject"]], ["Approved", ["claim", "reject"], ["claim", "reject"]],
      ["Paying", ["paid", "unclear", "failed", "show"], ["take-over"]], ["Unclear", ["paid", "failed", "show"], ["take-over"]],
      ["Paid", ["correct"], ["correct"]], ["Rejected", [], []], ["Failed", [], []],
    ] as [Situation, string[], string[]][])("offers only what is possible now for this person: %s", async (situation, forAna, forBen) => {
      const { id, customer } = await inSituation(situation);
      const seen = async (subject: string) => offered((await site(subject).get(`${area}/${id}`)).html, id);
      expect([await seen(ana), await seen(ben), await seen(customer.subject)]).toEqual([forAna, forBen, []]);
    });

    it("takes nothing back for a cancelled booking once the account is closed", async () => {
      const { id, customer } = await request();
      const { componentId, stop } = await addBooking(customer, 200);
      const { available, reserved } = await balanceOf(database.db, customer.id);
      expect((await testClient(database.db, { now: () => now }).as(customer.subject).send("POST", "/me/close", { pointsLost: available + reserved })).status).toBe(204);
      await stop();
      const { html } = await site().get(`${area}/${id}`);
      expect(["Available", "Cancelled bookings", "Available after cancelled bookings"].map((name) => fact(html, name))).toEqual(["0", undefined, undefined]);
      expect(html).not.toContain(componentId);
      expect(html).not.toContain("Below zero");
    });

    it("shows cancelled bookings behind the points, and offers no approval below zero", async () => {
      const payout = await request();
      const { id, customer } = payout;
      const path = `${area}/${id}`;
      const [gone, going, standing] = [await addBooking(customer, 100), await addBooking(customer, 200), await addBooking(customer, 50)];
      const heading = "<h2>Cancelled bookings</h2>";
      expect((await site().get(path)).html).not.toContain(heading);
      await gone.stop();
      await settlePoints(services);
      await going.stop();
      const { html } = await site().get(path);
      expect(["Available", "Cancelled bookings", "Available after cancelled bookings"].map((name) => fact(html, name))).toEqual(["4,016", "−200", "3,816"]);
      expect(rows(html, heading)).toEqual([
        { "Booking": "Novotel Melbourne South Wharf", "Booking ID": going.componentId, "Status": "Cancelled", "Points taken back": "0", "Points to take back": "200" },
        { "Booking": "Novotel Melbourne South Wharf", "Booking ID": gone.componentId, "Status": "Cancelled", "Points taken back": "100", "Points to take back": "0" },
      ]);
      expect(html).not.toContain(standing.componentId);
      expect(html).not.toContain("/staff/bookings");
      expect((await site(ana, [...officer, "support-agent"]).get(path)).html).toContain(`<a href="/staff/bookings/${going.checkoutId}">`);
      expect([html.includes("Below zero"), offered(html, id)]).toEqual([false, ["approve", "reject"]]);
      // The supplier took the cancellation, and has not finished it.
      const at = now.toISOString();
      const cancellation = { id: randomUUID(), requestedAt: at, acceptedAt: at, lastAcceptedAt: at, refundAmount: null, cancellationFee: null, currency: null, isEstimate: true };
      await database.db.run("update booking.component_bookings set status = 'Confirmed', cancellation_request = $2 where id = $1", [going.componentId, JSON.stringify(cancellation)]);
      const accepted = (await site().get(path)).html;
      expect([rows(accepted, heading)[0], fact(accepted, "Cancelled bookings")]).toEqual([
        { "Booking": "Novotel Melbourne South Wharf", "Booking ID": going.componentId, "Status": "Cancellation accepted", "Points taken back": "0", "Points to take back": "200" }, "−200"]);

      await give(customer.id, -3817);
      const below = (await site().get(path)).html;
      expect([fact(below, "Available after cancelled bookings"), below.includes('<span class="pill bad">Below zero</span>'), offered(below, id)]).toEqual(["−1", true, ["reject"]]);
      await give(customer.id, 1);
      await approve(services, ben, id, randomUUID());
      await give(customer.id, -1);
      expect(offered((await site().get(path)).html, id)).toEqual(["reject"]);
    });
  });

  describe("the recipient in full", () => {
    const show = (id: string, formId: string = randomUUID(), subject = ana) => site(subject).post(`${area}/${id}`, { formId });
    const views = async (id: string) => (await events(id)).filter(([action]) => action === "RecipientViewed");

    it("is shown to who claimed it, at the page's own address, and is saved as an event each time", async () => {
      const { id } = await inSituation("Paying");
      const path = `${area}/${id}`;
      const page = (await site().get(path)).html;
      expect(page).not.toMatch(/marlowe/i);
      const { status: answered, stored, html } = await show(id, hidden(page).formId!);
      expect([answered, stored, fact(html, "Recipient"), fact(html, "Account")]).toEqual([200, "no-store", own.name, own.account]);
      expect(offered(html, id)).toEqual(["paid", "unclear", "failed"]);
      expect(html).toContain(`<a class="button" href="${path}">Hide recipient</a>`);
      expect(html).not.toMatch(/(href|action|value)="[^"]*(marlowe|pemberton)/i);
      // Refreshing sends the form again. Going to the address does not.
      expect(fact((await show(id, hidden(page).formId!)).html, "Account")).toBe(own.account);
      expect((await site().get(path)).html).not.toMatch(/marlowe/i);
      expect(await views(id)).toEqual(Array(2).fill(["RecipientViewed", ana]));
      expect(logged()).not.toMatch(secret);
    });

    it("goes from an open page after 2 minutes, and no other page is loaded again", async () => {
      const { id } = await inSituation("Paying");
      const path = `${area}/${id}`;
      const shown = await show(id);
      expect([fact(shown.html, "Account"), shown.refresh]).toEqual([own.account, `120; url=${path}`]);
      const masked = await site().get(path);
      expect([masked.status, /marlowe/i.test(masked.html), masked.refresh]).toEqual([200, false, null]);
      const others = [await site().get(area), await site().get(`${path}/paid`), await site().get(`${path}?done=claim`), await show(id, "1"), await show(id, randomUUID(), ben)];
      expect(others.map(({ status: answered, refresh }) => [answered, refresh])).toEqual([[200, null], [200, null], [200, null], [400, null], [409, null]]);
    });

    it("says that the key is gone, and saves no view", async () => {
      const { id } = await inSituation("Paying");
      services.payments = { ...testPayments, dataKeys: ["another-key"] };
      for (const log of logs) log.mockClear();
      const { status: answered, html, refresh } = await show(id);
      expect([answered, alert(html), fact(html, "Account"), refresh]).toEqual([409, "The recipient cannot be opened with the present key.", "m•••@pemberton.example", null]);
      expect(await views(id)).toEqual([]);
      expect(vi.mocked(console.error).mock.calls).toEqual([[JSON.stringify({ message: "payout recipient could not be opened", payoutId: id })]]);
      services.payments = { ...testPayments, dataKeys: ["another-key", testPayments.dataKeys[0]] };
      expect(fact((await show(id)).html, "Account")).toBe(own.account);
    });

    it("is not shown any more once somebody else took over, also by refreshing", async () => {
      const { id } = await inSituation("Paying");
      const formId = randomUUID();
      expect(fact((await show(id, formId)).html, "Account")).toBe(own.account);
      expect(await takeOver(services, ben, id, { from: ana, reason: "On leave" }, randomUUID())).toMatchObject({ ok: true });
      const { status: answered, html } = await show(id, formId);
      expect([answered, alert(html), fact(html, "Claimed by"), offered(html, id)]).toEqual([409, "Somebody else is paying this payout.", "Ben", ["take-over"]]);
      expect(html).not.toMatch(/marlowe/i);
      expect(await views(id)).toHaveLength(1);
    });

    it("is shown to nobody else, and in no other status", async () => {
      const { id, customer } = await inSituation("Paying");
      for (const subject of [ben, customer.subject]) {
        const { status: answered, html } = await show(id, randomUUID(), subject);
        expect([answered, alert(html) !== undefined, /marlowe/i.test(html)]).toEqual([409, true, false]);
      }
      for (const situation of ["Requested", "Approved", "Paid", "Failed"] as const) {
        const other = await inSituation(situation);
        const { status: answered, html } = await show(other.id);
        expect([answered, alert(html), /marlowe/i.test(html)], situation).toEqual([409, "The payout has changed. Check it before you go on.", false]);
      }
      for (const formId of ["", "1"]) expect((await show(id, formId)).status).toBe(400);
      expect(await views(id)).toEqual([]);
    });

    it("is not shown when a colleague takes over while the page is made", async () => {
      const { id } = await inSituation("Paying");
      const { db } = services;
      services.db = { ...db, transaction: async (work) => {
        const result = await db.transaction(work);
        services.db = db;
        await takeOver(services, ben, id, { from: ana, reason: "On leave" }, randomUUID());
        return result;
      } };
      const { html, refresh } = await show(id);
      expect([fact(html, "Claimed by"), /marlowe/i.test(html), refresh]).toEqual(["Ben", false, null]);
    });
  });

  type Step = "approve" | "claim" | "reject" | "paid" | "unclear" | "failed" | "take-over" | "correct";
  const why = "Why <b>\nThen";
  const settled = { reference: "# 9AB 777", amount: "11.34", paidOn: "2027-01-10", note: "By <b>Ana" };
  /** From where each step is taken and by whom, what is typed, and what comes of it. */
  const steps: Record<Step, { from: Situation; by: string; typed: Record<string, string>; facts: Record<string, string>; status: string; event: string; done: string }> = {
    "approve": { from: "Requested", by: ben, typed: {}, facts: { "Available": "3,766" }, status: "Approved", event: "Approved", done: "The payout is approved." },
    "claim": { from: "Approved", by: ana, typed: {}, facts: { "Available": "3,766" }, status: "Paying", event: "Claimed", done: "The payout is yours to pay." },
    "reject": { from: "Approved", by: ben, typed: { reason: why }, facts: { "Points given back": "1,234", "Reason": "Why <b> Then" }, status: "Rejected", event: "Rejected", done: "The payout is rejected." },
    "paid": { from: "Unclear", by: ana, typed: settled, facts: { "Amount": "AUD 11.34", "Payment reference": "9AB777", "Date paid": "10 Jan 2027", "Note": "By <b>Ana" }, status: "Paid", event: "Paid", done: "The payout is recorded as paid." },
    "unclear": { from: "Paying", by: ana, typed: { reason: why }, facts: { "Reason": "Why <b> Then" }, status: "Paying", event: "MarkedUnclear", done: "The payout is marked as unclear." },
    "failed": { from: "Unclear", by: ana, typed: { reason: why }, facts: { "Money sent": "None", "Points given back": "1,234", "Reason": "Why <b> Then" }, status: "Failed", event: "Failed", done: "The payout is recorded as failed." },
    "take-over": { from: "Unclear", by: ben, typed: { reason: why }, facts: { "Claimed by": "Ana <Staff>", "Reason": "Why <b> Then" }, status: "Paying", event: "TakenOver", done: "You took over the payout." },
    "correct": { from: "Paid", by: ben, typed: { reason: why }, facts: { "Payment reference": "Ref-1", "Date paid": "10 Jan 2027", "Money sent to this customer": "None", "Points given back": "1,234", "Reason": "Why <b> Then" }, status: "Failed", event: "Corrected", done: "The payout is corrected to not paid." },
  };
  const each = Object.keys(steps) as Step[];
  const withText = each.filter((step) => Object.keys(steps[step].typed).length > 0);
  const count = async (table: string) => (await database.db.one<{ count: number }>(`select count(*) as count from ${table}`))!.count;
  const saved = () => Promise.all(["rewards.payout_events", "rewards.entries", "booking.notification_outbox", "rewards.payout_channels"].map(count));
  const statusOf = async (id: string) => (await database.db.one<{ status: string }>("select status from rewards.payouts where id = $1", [id]))!.status;
  /** Opens a step's form and fills it in. */
  const opened = async (step: Step, id: string, change: Record<string, string> = {}, by = steps[step].by) => {
    const { status: answered, html } = await site(by).get(`${area}/${id}/${step}`);
    expect(answered, text(html)).toBe(200);
    return { ...hidden(html), ...steps[step].typed, ...change };
  };

  describe("a step", () => {
    it.each(each)("is shown in full, confirmed and saved once: %s", async (step) => {
      const { from, by, typed, facts, status: after, event, done } = steps[step];
      const { id } = await inSituation(from, { email: "one@example.com" }, "Ref-1");
      const path = `${area}/${id}/${step}`;
      const before = await saved();
      const first = await site(by).get(path);
      expect(first.status).toBe(200);
      for (const [, name] of first.html.matchAll(/<(?:input|textarea|select) id="(\w+)"/g)) expect(first.html, name).toContain(`<label for="${name}">`);
      // Nothing is filled in for them, not even the amount.
      expect(shown(first.html)).toEqual(Object.fromEntries(Object.keys(typed).map((name) => [name, ""])));
      const sent = { ...hidden(first.html), ...typed };
      const seen = await site(by).post(`${path}/preview`, sent);
      expect([seen.status, hidden(seen.html)]).toEqual([200, sent]);
      const all = { "Amount": "AUD 11.34", "Channel": "PayPal", "Customer's email": "one@example.com", "Recipient": "M••• P•••", ...facts };
      expect(Object.fromEntries(Object.keys(all).map((name) => [name, fact(seen.html, name)]))).toEqual(all);
      expect(seen.html).not.toMatch(/<b>|<Staff>|<script|style="|marlowe/i);
      expect(seen.html.includes("formaction")).toBe(withText.includes(step));
      expect(await saved()).toEqual(before);
      if (withText.includes(step)) {
        const back = await site(by).post(`${path}/form`, hidden(seen.html));
        expect([back.status, { ...hidden(back.html), ...shown(back.html) }]).toEqual([200, sent]);
      }

      const together = await Promise.all([1, 2, 3].map(() => site(by).post(path, hidden(seen.html))));
      later(5);
      const again = await site(by).post(path, hidden(seen.html));
      for (const { status: answered, location } of [...together, again]) expect([answered, location]).toEqual([303, `${area}/${id}?done=${step}`]);
      expect([await statusOf(id), (await events(id)).at(-1), (await saved())[0]]).toEqual([after, [event, by], before[0]! + 1]);
      const result = (await site(by).get(`${area}/${id}?done=${step}`)).html;
      expect([status(result), result.includes("<b>")]).toEqual([done, false]);
      if (typed.reason) expect(result).toContain('<p class="body">Why &lt;b&gt;\nThen</p>');
    });

    it.each(each)("says so when its form was already saved, at the preview and with other values: %s", async (step) => {
      const { from, by, typed } = steps[step];
      const { id } = await inSituation(from);
      const path = `${area}/${id}/${step}`;
      const sent = await opened(step, id);
      expect((await site(by).post(path, sent)).status).toBe(303);
      const before = await saved();
      for (const [address, values] of [[`${path}/preview`, sent], ...("reason" in typed ? [[path, { ...sent, reason: "Other" }] as const] : [])] as [string, Record<string, string>][]) {
        const { status: answered, html } = await site(by).post(address, values);
        expect([answered, alert(html), html.includes("<h2>History</h2>"), html.includes("Not saved")], address).toEqual([409, "This form was already saved. Open a new one for another change.", true, false]);
      }
      expect(await saved()).toEqual(before);
    });

    /** Something else happens to the payout while the form is open. */
    const meanwhile: Record<Step, (id: string, customerId: string) => Promise<unknown>> = {
      "approve": (id) => reject(services, ana, id, { seen: "Requested", reason: "Test" }, randomUUID()), "claim": (id) => claim(services, ben, id, randomUUID()),
      "reject": (id) => claim(services, ana, id, randomUUID()), "paid": (id) => takeOver(services, ben, id, { from: ana, reason: "On leave" }, randomUUID()),
      "unclear": (id) => markUnclear(services, ana, id, "First", randomUUID()), "failed": (id) => takeOver(services, ben, id, { from: ana, reason: "On leave" }, randomUUID()),
      "take-over": (id) => takeOver(services, "gone", id, { from: ana, reason: "On leave" }, randomUUID()), "correct": (id) => correctPaid(services, ana, id, "First", randomUUID()),
    };
    const answers: Record<Step, string> = {
      "approve": "The payout has changed. Check it before you go on.", "claim": "The payout has changed. Check it before you go on.", "reject": "The payout has changed. Check it before you go on.",
      "paid": "Somebody else is paying this payout.", "unclear": "This payout is already marked as unclear.", "failed": "Somebody else is paying this payout.", "take-over": "Somebody else took over this payout.", "correct": "The payout has changed. Check it before you go on.",
    };
    it.each(each)("changes nothing when the payout changed since the form was opened, and shows how it is now: %s", async (step) => {
      const { from, by, typed } = steps[step];
      const { id, customer } = await inSituation(from);
      const sent = await opened(step, id);
      expect(await meanwhile[step](id, customer.id)).toMatchObject({ ok: true });
      const before = await saved();
      for (const path of ["/preview", ""]) {
        const { status: answered, html } = await site(by).post(`${area}/${id}/${step}${path}`, sent);
        expect([answered, alert(html), html.includes("<h2>History</h2>")], path).toEqual([409, answers[step], true]);
        // What they typed may be the only note of a payment.
        expect(html.includes("<h2>Not saved</h2>")).toBe(withText.includes(step));
        if (step === "paid") expect(["Payment reference", "Amount paid (AUD)", "Date paid in Sydney", "Note"].map((name) => fact(html, name))).toEqual(Object.values(settled));
        if (typed.reason) expect([fact(html, "Reason"), html.includes("<b>")]).toEqual(["Why <b> Then", false]);
      }
      expect(await saved()).toEqual(before);
    });

    it("is refused when the payout went on and came back to the same person", async () => {
      const { id } = await inSituation("Paying");
      const sent = await opened("failed", id);
      expect(await takeOver(services, ben, id, { from: ana, reason: "On leave" }, randomUUID())).toMatchObject({ ok: true });
      expect(await takeOver(services, ana, id, { from: ben, reason: "Back" }, randomUUID())).toMatchObject({ ok: true });
      const { status: answered, html } = await site().post(`${area}/${id}/failed`, sent);
      expect([answered, alert(html), await statusOf(id)]).toEqual([409, "The payout has changed. Check it before you go on.", "Paying"]);
    });

    it("goes on after the recipient was looked at", async () => {
      const { id } = await inSituation("Paying");
      const sent = await opened("paid", id);
      expect((await site().post(`${area}/${id}`, { formId: randomUUID() })).status).toBe(200);
      expect((await site().post(`${area}/${id}/paid`, sent)).status).toBe(303);
    });

    it.each(["approve", "claim"] as const)("is refused below zero, also when that came after the preview: %s", async (step) => {
      const { from, by } = steps[step];
      const { id, customer } = await inSituation(from);
      const sent = await opened(step, id);
      await give(customer.id, -3767);
      for (const answer of [await site(by).get(`${area}/${id}/${step}`), await site(by).post(`${area}/${id}/${step}/preview`, sent), await site(by).post(`${area}/${id}/${step}`, sent)]) {
        expect([answer.status, alert(answer.html), fact(answer.html, "Available")]).toEqual([409, "The customer's balance is below zero.", "−1"]);
      }
      expect(await statusOf(id)).toBe(from);
    });

    it("shows the cancelled bookings again before approving", async () => {
      const { id, customer } = await request();
      const { componentId, stop } = await addBooking(customer, 200);
      await stop();
      const { html } = await site(ben).get(`${area}/${id}/approve`);
      expect(rows(html, "<h2>Cancelled bookings</h2>").map((row) => row["Booking ID"])).toEqual([componentId]);
    });

    it.each(each)("cannot be opened or sent by anybody it is not for: %s", async (step) => {
      const { id, customer } = await inSituation(steps[step].from);
      const sent = await opened(step, id);
      const before = await saved();
      // Anybody may approve, claim or reject; only the claimer records, and only others take over.
      const others = [customer.subject, ...(["paid", "unclear", "failed"].includes(step) ? [ben] : step === "take-over" ? [ana] : [])];
      for (const other of others) {
        for (const answer of [await site(other).get(`${area}/${id}/${step}`), await site(other).post(`${area}/${id}/${step}/preview`, sent), await site(other).post(`${area}/${id}/${step}`, sent)]) {
          expect([answer.status, alert(answer.html)]).toEqual([409, other === customer.subject ? "You cannot handle your own payout." : step === "take-over" ? "You are already paying this payout." : "Somebody else is paying this payout."]);
        }
      }
      expect(await saved()).toEqual(before);
    });

    it.each(each)("needs its form's ID and state: %s", async (step) => {
      const { from, by } = steps[step];
      const { id } = await inSituation(from);
      const sent = await opened(step, id);
      const before = await saved();
      for (const path of ["", "/preview", "/form"]) {
        const { status: answered, html } = await site(by).post(`${area}/${id}/${step}${path}`, { ...sent, formId: "1" });
        expect([answered, alert(html)], path).toEqual([400, "This form cannot be used. Open a new one."]);
      }
      const { status: answered, html } = await site(by).post(`${area}/${id}/${step}`, { ...sent, version: "" });
      expect([answered, alert(html)]).toEqual([409, "The payout has changed. Check it before you go on."]);
      expect(await saved()).toEqual(before);
    });

    describe("tells only what is true of the payout now, also at an old address", () => {
      type Case = [name: string, make: () => Promise<{ id: string }>, forAna: Step[], forBen: Step[]];
      const taken = async (...by: string[]) => {
        const payout = await inSituation("Paying");
        let from = ana;
        for (const who of by) {
          expect(await takeOver(services, who, payout.id, { from, reason: "On leave" }, randomUUID())).toMatchObject({ ok: true });
          from = who;
        }
        return payout;
      };
      it.each([
        ["Requested", () => inSituation("Requested"), [], []], ["Approved", () => inSituation("Approved"), ["approve"], ["approve"]],
        ["Paying", () => inSituation("Paying"), ["claim"], []], ["Unclear", () => inSituation("Unclear"), ["unclear"], ["unclear"]],
        ["taken over", () => taken(ben), [], ["take-over"]], ["taken over and back", () => taken(ben, ana), ["take-over"], []],
        ["Paid", () => inSituation("Paid"), ["paid"], ["paid"]], ["Rejected", () => inSituation("Rejected"), ["reject"], ["reject"]], ["Failed", () => inSituation("Failed"), ["failed"], ["failed"]],
        ["corrected", async () => {
          const payout = await inSituation("Paid");
          expect(await correctPaid(services, ben, payout.id, "Another payout", randomUUID())).toMatchObject({ ok: true });
          return payout;
        }, ["correct"], ["correct"]],
      ] as Case[])("%s", async (_, make, forAna, forBen) => {
        const { id } = await make();
        for (const [subject, isTrue] of [[ana, forAna], [ben, forBen]] as const) {
          for (const step of each) {
            const { html } = await site(subject).get(`${area}/${id}?done=${step}`);
            const found = isTrue.includes(step) ? [steps[step].done, false] : [undefined, true];
            expect([status(html), alert(html) === "The payout has changed. Check it before you go on."], `${subject} ${step}`).toEqual(found);
          }
        }
      });
    });

    const goneAndBack = async (id: string) => {
      expect(await takeOver(services, ben, id, { from: ana, reason: "On leave" }, randomUUID())).toMatchObject({ ok: true });
      return takeOver(services, ana, id, { from: ben, reason: "Back" }, randomUUID());
    };
    it.each([
      ...each.map((step) => [step, "changed", meanwhile[step]] as const), ...(["paid", "unclear", "failed", "take-over"] as const).map((step) => [step, "went on and came back", goneAndBack] as const),
    ])("is refused when the payout changed just before it was saved: %s, %s", async (step, _, change) => {
      const { from, by } = steps[step];
      const { id, customer } = await inSituation(from);
      const sent = await opened(step, id);
      const { db } = services;
      let before: number[] = [];
      services.db = { ...db, transaction: async (work) => {
        services.db = db;
        expect(await change(id, customer.id)).toMatchObject({ ok: true });
        before = await saved();
        return db.transaction(work);
      } };
      const { status: answered, html } = await site(by).post(`${area}/${id}/${step}`, sent);
      expect([answered, alert(html) !== undefined, html.includes("<h2>History</h2>"), await saved()]).toEqual([409, true, true, before]);
      if (change === goneAndBack) expect(alert(html)).toBe("The payout has changed. Check it before you go on.");
    });

    it.each(["", "/preview"])("knows its own form when that is saved at any moment meanwhile: '%s'", async (path) => {
      const { db } = services;
      for (const step of ["claim", "failed"] as const) {
        for (let after = 1; after <= 8; after++) {
          const { id } = await inSituation(steps[step].from);
          const sent = await opened(step, id);
          const { by } = steps[step];
          let reads = 0;
          const counted = <T extends unknown[], R>(read: (...values: T) => Promise<R>) => async (...values: T): Promise<R> => {
            const found = await read(...values);
            if (++reads === after) {
              services.db = db;
              expect((await site(by).post(`${area}/${id}/${step}`, sent)).status).toBe(303);
            }
            return found;
          };
          services.db = { ...db, one: counted(db.one) as typeof db.one, query: counted(db.query) as typeof db.query };
          const { status: answered, html } = await site(by).post(`${area}/${id}/${step}${path}`, sent);
          services.db = db;
          if (path === "") expect([answered, alert(html)], `${step} ${after}`).toEqual([303, undefined]);
          else expect([200, 409], `${step} ${after}`).toContain(answered);
          if (answered === 409) expect(alert(html), `${step} ${after}`).toBe("This form was already saved. Open a new one for another change.");
        }
      }
    });

    it("tells who is paying from the payout, not from the answer", async () => {
      const { id } = await inSituation("Paying");
      const sent = await opened("take-over", id);
      expect((await site(ben).post(`${area}/${id}/take-over`, sent)).status).toBe(303);
      expect(await takeOver(services, ana, id, { from: ben, reason: "Back" }, randomUUID())).toMatchObject({ ok: true });
      // Sent again, it gets the first answer. The page still knows better.
      const again = await site(ben).post(`${area}/${id}/take-over`, sent);
      const { html } = await site(ben).get(again.location!);
      expect([status(html), alert(html), fact(html, "Claimed by")]).toEqual([undefined, "The payout has changed. Check it before you go on.", "Ana <Staff>"]);
      for (const done of ["constructor", "__proto__", "x"]) {
        const page = (await site().get(`${area}/${id}?done=${done}`)).html;
        expect([status(page), alert(page)], done).toEqual([undefined, "A payment may already have been made"]);
      }
    });

    it("warns before taking over, with the history and the mark", async () => {
      const { id } = await inSituation("Unclear");
      const { html } = await site(ben).post(`${area}/${id}/take-over/preview`, await opened("take-over", id));
      expect([alert(html), html.includes('<span class="pill bad">Unclear</span>'), html.includes("No answer"), fact(html, "Marked unclear")]).toEqual(["A payment may already have been made", true, true, "10 Jan 2027, 11:00 Sydney"]);
    });
  });

  describe("recording a payment", () => {
    it.each([
      [{ reference: " # " }, 400, "Enter the payment reference."], [{ reference: "Réf" }, 400, "Enter the reference in plain letters, numbers and signs, up to 100."], [{ reference: "x".repeat(101) }, 400, "Enter the reference in plain letters, numbers and signs, up to 100."],
      [{ amount: "" }, 400, "Enter the exact amount of the payout, such as 1234.50."], [{ amount: "11.35" }, 400, "Enter the exact amount of the payout, such as 1234.50."], [{ amount: "11.340" }, 400, "Enter the exact amount of the payout, such as 1234.50."],
      [{ paidOn: "" }, 400, "Enter the date it was paid."], [{ paidOn: "2027-02-30" }, 400, "Enter the date it was paid."],
      [{ paidOn: "2027-01-09" }, 400, "The date is before the payout was claimed."], [{ paidOn: "2027-01-11" }, 400, "The date is in the future."], [{ reference: "used-1" }, 409, "This reference was already used for another payout."],
    ] as [Record<string, string>, number, string][])("refuses the same in the preview and on confirming, and keeps what was typed: %j", async (change, answered, message) => {
      await inSituation("Paid", {}, "USED-1");
      const { id } = await inSituation("Paying");
      const sent: Record<string, string> = await opened("paid", id, change);
      const before = await saved();
      for (const path of ["/preview", ""]) {
        const { status: got, html } = await site().post(`${area}/${id}/paid${path}`, sent);
        expect([got, alert(html)], path).toEqual([answered, message]);
        expect(shown(html)).toEqual(Object.fromEntries(Object.keys(settled).map((name) => [name, sent[name]!.trim()])));
      }
      expect(await saved()).toEqual(before);
      expect(logged()).not.toMatch(/used-1|Réf/i);
    });

    it("takes the amount as the channel shows it, and the reference of another channel", async () => {
      await inSituation("Paid", { channel: "Wise" }, "USED-1");
      const { id } = await inSituation("Paying", { points: 200_100 });
      const seen = await site().post(`${area}/${id}/paid/preview`, await opened("paid", id, { reference: "USED-1", amount: "2000" }));
      expect(seen.status).toBe(200);
      const { status: answered } = await site().post(`${area}/${id}/paid`, hidden(seen.html));
      expect([answered, await statusOf(id)]).toEqual([303, "Paid"]);
    });
  });

  it.each(["reject", "unclear", "failed", "take-over", "correct"] as const)("needs a reason of at most 500 characters: %s", async (step) => {
    const { from, by } = steps[step];
    const { id } = await inSituation(from);
    for (const [reason, message] of [[" ", "Enter the reason."], ["x".repeat(501), "Shorten the reason to 500 characters."]] as const) {
      const sent = await opened(step, id, { reason });
      for (const path of ["/preview", ""]) {
        const { status: answered, html } = await site(by).post(`${area}/${id}/${step}${path}`, sent);
        expect([answered, alert(html), shown(html).reason], path).toEqual([400, message, reason.trim()]);
      }
    }
  });

  it("goes on while payouts and points are switched off", async () => {
    const { id } = await inSituation("Requested");
    services.rewardsEnabled = services.payoutsEnabled = false;
    for (const step of ["approve", "claim"] as const) expect((await site().post(`${area}/${id}/${step}`, await opened(step, id, {}, ana))).status).toBe(303);
    expect(await statusOf(id)).toBe("Paying");
  });

  describe("who may use them", () => {
    const pages = (id: string) => [area, `${area}/report`, `${area}/${id}`, ...each.map((step) => `${area}/${id}/${step}`)];
    const posts = (id: string) => [`${area}/find`, `${area}/${id}`, ...each.flatMap((step) => ["", "/preview", "/form"].map((path) => `${area}/${id}/${step}${path}`))];
    const everything = { formId: randomUUID(), query: "x", reason: "x", seen: "Requested", from: ana, version: "1", ...settled };

    it("is only a payout officer, on every page and form", async () => {
      const { id } = await inSituation("Paying");
      const before = await saved();
      for (const roles of [manager, ["support-agent"], ["legal-hold-officer"], [], null]) {
        const answers = [...await Promise.all(pages(id).map((path) => site(ana, roles).get(path))), ...await Promise.all(posts(id).map((path) => site(ana, roles).post(path, everything)))];
        expect(new Set(answers.map((answer) => answer.status)), String(roles)).toEqual(new Set([roles ? 403 : 303]));
        expect(answers.map((answer) => answer.html).join("")).not.toMatch(/pemberton|•|11\.34/i);
      }
      expect(await saved()).toEqual(before);
      // And the role opens nothing else.
      for (const path of ["/staff/rewards", "/staff/rewards/settings", "/staff/coupons", "/staff/bookings", "/staff/legal-holds"]) expect((await site().get(path)).status, path).toBe(403);
    });

    it("needs two-step sign-in first", async () => {
      const { id } = await inSituation("Paying");
      const before = await saved();
      const half = site(ana, officer, true);
      for (const path of pages(id)) expect((await half.get(path)).location, path).toBe("/set-up-two-step");
      for (const path of posts(id)) expect((await half.post(path, everything)).location, path).toBe("/set-up-two-step");
      expect(await saved()).toEqual(before);
    });

    it("refuses what another website sends", async () => {
      const { id } = await inSituation("Paying");
      const before = await saved();
      for (const path of posts(id)) for (const from of [null, "https://evil.example"]) expect((await site().post(path, everything, from)).status, path).toBe(403);
      expect(await saved()).toEqual(before);
    });

    it("finds no step of an unknown payout, and keeps to the limit of requests", async () => {
      for (const id of [randomUUID(), "nonsense"]) {
        for (const path of pages(id).slice(2)) expect((await site().get(path)).status, path).toBe(404);
        for (const path of posts(id).slice(1)) expect((await site().post(path, everything)).status, path).toBe(404);
      }
      services.allow = async (name) => name !== "SUPPORT";
      expect((await site().get(area)).status).toBe(429);
    });

    it("is a role that accounts can be given", () => {
      // Every name it does not know is in its answer, before it opens a database.
      const { stderr } = spawnSync(process.execPath, ["db/create-account.ts", "a@example.com", "A", "payout-officer,other"], { cwd: joinPath(import.meta.dirname, ".."), encoding: "utf8" });
      expect(/Error: (.*)/.exec(stderr)?.[1]).toBe("Unknown role: other");
    });
  });

  describe("the report", () => {
    const report = async (query = "") => {
      const { status: answered, html } = await site().get(`${area}/report${query}`);
      return { status: answered, html, paid: rows(html, "<h2>By date paid</h2>"), others: rows(html, "<h2>By date requested</h2>") };
    };
    const line = (channel: string, name: string, payouts: number, points: string, fees: string, amount: string) =>
      ({ "Channel": channel, "Status": name, "Payouts": String(payouts), "Points": points, "Fees": `AUD ${fees}`, "Amount": `AUD ${amount}` });
    const held = (html: string) => { const part = html.slice(html.indexOf("Held now")); return ["Payouts", "Points", "Fees", "Amount"].map((name) => fact(part, name)); };

    it("adds up those paid by the day they were paid, and others by the day of the request, in Sydney", async () => {
      // Still the 10th there. Paid on the 11th.
      now = new Date("2027-01-10T12:59:00Z");
      const late = await inSituation("Paying", { email: "one@example.com" });
      await inSituation("Requested", { points: 2000 });
      now = new Date("2027-01-10T13:00:00Z");
      expect(await recordPaid(services, ana, late.id, { reference: "Ref-1", amount: late.amount, paidOn: "2027-01-11" }, randomUUID())).toMatchObject({ ok: true });
      await inSituation("Failed", { channel: "Wise" });
      await inSituation("Unclear", { channel: "Wise" });
      const all = await report();
      expect(all.status).toBe(200);
      expect(all.paid).toEqual([line("PayPal", "Paid", 1, "1,234", "1.00", "11.34"), line("Total", "–", 1, "1,234", "1.00", "11.34")]);
      expect(all.others).toEqual([line("PayPal", "Requested", 1, "2,000", "1.00", "19.00"), line("Wise", "Paying", 1, "1,234", "1.00", "11.34"), line("Wise", "Failed", 1, "1,234", "1.00", "11.34"), line("Total", "–", 3, "4,468", "3.00", "41.68")]);
      const holding = ["2", "3,234", "AUD 2.00", "AUD 30.34"];
      expect([held(all.html), fact(all.html, "As at")]).toEqual([holding, "11 Jan 2027, 00:00 Sydney"]);
      expect(all.html).not.toMatch(/one@example|pemberton|•|Ref-1/i);

      const tenth = await report("?channel=&status=&from=2027-01-10&to=2027-01-10");
      expect([tenth.paid, tenth.others.map((row) => row.Status)]).toEqual([[], ["Requested", "–"]]);
      const eleventh = await report("?from=2027-01-11&to=2027-01-11");
      expect([eleventh.paid.length, eleventh.others.map((row) => row.Status)]).toEqual([2, ["Paying", "Failed", "–"]]);
      const wise = await report("?channel=Wise&status=Failed");
      expect([wise.paid, wise.others.map((row) => row.Payouts)]).toEqual([[], ["1", "1"]]);
      // What is held now does not depend on what is asked for.
      for (const { html } of [tenth, eleventh, wise]) expect(held(html)).toEqual(holding);
      expect(wise.html).toMatch(/<option value="Wise" selected>/);
      expect(shown(eleventh.html)).toEqual({ from: "2027-01-11", to: "2027-01-11" });
    });

    it("says what is wrong with a date, and knows no other channel or status", async () => {
      for (const [query, message] of [["from=2027-02-30", "Enter both dates as days, or leave them empty."], ["to=x", "Enter both dates as days, or leave them empty."], ["from=2027-01-11&to=2027-01-10", "The last day is before the first."]] as const) {
        const { status: answered, html, paid, others } = await report(`?${query}`);
        expect([answered, alert(html), paid, others], query).toEqual([400, message, [], []]);
      }
      for (const query of ["channel=Bank", "status=paid", "status=toString"]) expect((await report(`?${query}`)).status, query).toBe(404);
      const { status: answered, html } = await report();
      expect([answered, html.includes("No payouts."), held(html)[0]]).toEqual([200, true, "0"]);
      expect((await site().get(area)).html).toContain(`<a class="button" href="${area}/report">Report</a>`);
    });
  });

  it("keeps the recipient, the reference and what was typed out of addresses and logs", async () => {
    const { id } = await inSituation("Paying");
    const answers = [await site().post(`${area}/${id}`, { formId: randomUUID() })];
    const sent = await opened("paid", id, { reference: "Hidden-1" });
    answers.push(await site().post(`${area}/${id}/paid/preview`, sent), await site().post(`${area}/${id}/paid`, sent), await site().post(`${area}/find`, { query: "Hidden-1" }));
    const other = await inSituation("Paying");
    const failed = await opened("failed", other.id, { reason: "Hidden-1" });
    const { db } = services;
    services.db = { ...db, transaction: async () => { throw new Error("no connection"); } };
    answers.push(await site().post(`${area}/${other.id}/failed`, failed), await site().post(`${area}/${other.id}`, { formId: randomUUID() }));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 303, 303, 500, 500]);
    const addresses = answers.map(({ location, html }) => [location, ...[...html.matchAll(/(?:href|action|formaction)="([^"]*)"/g)].map(([, address]) => address)]);
    expect(JSON.stringify(addresses) + logged()).not.toMatch(/hidden-1|pemberton|marlowe/i);
    expect(answers.at(-1)!.html).not.toMatch(secret);
  });

  it("has words for every code of the staff functions", () => {
    const source = ["rewards/payouts.ts", "admin/payouts.ts"].map((name) => readFileSync(joinPath(import.meta.dirname, "../src", name), "utf8")).map((file) => file.slice(Math.max(0, file.indexOf("export type StaffRefused")))).join("\n");
    const codes = new Set([...source.matchAll(/"(payout_[a-z_]+)"/g)].map(([, code]) => code!).filter((code) => !["payout_not_found", "payout_events_request_id_key", "payout_codes", "payout_code_sends"].includes(code)));
    expect(codes.size).toBeGreaterThan(11);
    expect([...codes].filter((code) => !Object.hasOwn(messages, code))).toEqual([]);
  });
});
