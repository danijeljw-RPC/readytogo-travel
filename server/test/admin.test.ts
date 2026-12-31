import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { words } from "../src/admin/layout.ts";
import { time } from "../src/lib/dates.ts";
import { authenticateCookie, createAuth, staffSignIn } from "../src/auth.ts";
import { listProblemCases, openCase } from "../src/booking/cases.ts";
import { openRecoveryCase } from "../src/booking/checkout.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { recordBounces } from "../src/email/bounces.ts";
import type { LimitName, Services } from "../src/lib/api.ts";
import { deliverSupportMessages, type SupportMessage } from "../src/support/notifications.ts";
import { appCode, authSettings, createAccount, mailbox } from "./accounts.ts";
import { MemoryFiles, samples } from "./files.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";

vi.spyOn(console, "info").mockImplementation(() => {});

const origin = "https://admin.example.test";

describe("the staff site", () => {
  const database = useDatabase();
  beforeEach(() => database.db.run(
    "truncate support.support_tickets, support.support_audit_events, retention.legal_holds, booking.checkout_sessions, booking.supplier_prebooks cascade"));

  const site = (roles: string[] | null, overrides: Partial<Services> = {}) => {
    const app = createAdminApp({
      ...testServices(database.db), authenticate: async () => roles && { subject: "staff-1", email: "staff@example.com", roles }, ...overrides,
    }, {} as StaffSignIn);
    const read = async (response: Response) =>
      ({ status: response.status, location: response.headers.get("location"), html: await response.text(), headers: response.headers });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}, from: string | null = origin) => read(await app.request(origin + path, {
        method: "POST", body: new URLSearchParams(form), headers: from === null ? {} : { origin: from },
      })),
    };
  };
  const agent = (overrides?: Partial<Services>) => site(["support-agent"], overrides);
  const officer = () => site(["legal-hold-officer"]);
  const ticket = async (change: object = {}): Promise<string> => (await testClient(database.db).send("POST", "/support/tickets", {
    contactName: "Gale <b>Guest</b>", contactEmail: "gale@example.com", category: "TravellerSafety", message: "Help <script>alert(1)</script>", ...change,
  })).body.id;

  describe("signing in", () => {
    const password = " a long enough password ";
    const email = "agent@example.com";
    let mail: ReturnType<typeof mailbox>;
    let isAllowed: (limit: LimitName) => boolean;
    beforeEach(async () => {
      mail = mailbox();
      isAllowed = () => true;
      await database.db.run(`truncate auth."user" cascade`);
      await createAccount(database, email, password, "support-agent");
    });
    /** A browser that keeps its cookies. */
    const browser = () => {
      const auth = createAuth(database.pool, { ...authSettings, baseURL: origin, sendEmail: mail.sendEmail });
      const app = createAdminApp({
        ...testServices(database.db), authenticate: (headers) => authenticateCookie(auth, headers), allow: async (limit) => isAllowed(limit),
      }, staffSignIn(auth));
      const cookies = new Map<string, string>();
      const request = async (path: string, form?: Record<string, string>) => {
        const headers = { origin, cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") };
        const response = await app.request(origin + path, form ? { method: "POST", headers, body: new URLSearchParams(form) } : { headers });
        for (const cookie of response.headers.getSetCookie()) {
          const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
          if (value && !/max-age=0/i.test(cookie)) cookies.set(name!, value);
          else cookies.delete(name!);
        }
        return { status: response.status, location: response.headers.get("location"), html: await response.text(), cookies: response.headers.getSetCookie() };
      };
      return {
        cookies, get: (path: string) => request(path), post: request,
        signIn: (secret = password, next = "") => request("/sign-in", { email, password: secret, next }),
      };
    };
    const setUp = async () => {
      const me = browser();
      expect((await me.signIn()).location).toBe("/");
      const { html } = await me.post("/set-up-two-step", { password });
      const key = /key: <code>(\w+)/.exec(html)![1]!;
      const backupCodes = [...html.matchAll(/<li><code>([\w-]+)/g)].map((match) => match[1]!);
      return { me, html, key, backupCodes, confirm: () => me.post("/set-up-two-step/confirm", { code: appCode(key) }) };
    };

    it("makes staff set up two-step sign-in before anything else", async () => {
      const { me, html, backupCodes, confirm } = await setUp();
      for (const path of ["/", "/staff/support", "/staff/legal-holds"]) expect((await me.get(path)).location).toBe("/set-up-two-step");
      expect(html).toContain("<svg");
      expect(html).not.toMatch(/<script|style="/);
      expect(backupCodes).toHaveLength(10);
      expect((await me.post("/set-up-two-step", { password: "wrong" })).status).toBe(401);
      expect((await me.post("/set-up-two-step/confirm", { code: "12345" })).status).toBe(401);
      expect((await me.get("/staff/support")).status).toBe(303);
      expect((await confirm()).location).toBe("/");
      expect((await me.get("/staff/support")).status).toBe(200);
      expect((await me.get("/set-up-two-step")).location).toBe("/");
    });

    it("signs out sessions opened with the password alone when two-step sign-in is turned on", async () => {
      const other = browser();
      await other.signIn();
      const { me, confirm } = await setUp();
      await confirm();
      expect((await other.get("/staff/support")).location).toMatch(/^\/\?next=/);
      expect((await me.get("/staff/support")).status).toBe(200);
    });

    it("asks for a code every time, then opens the page that was asked for", async () => {
      const { key, me: first, confirm } = await setUp();
      await confirm();
      expect(first.cookies.size).toBeGreaterThan(0);
      const me = browser();
      const asked = await me.get("/staff/bookings?query=X");
      expect(asked.location).toBe("/?next=%2Fstaff%2Fbookings%3Fquery%3DX");
      for (const _ of [1, 2]) {
        const { location } = await me.signIn(password, "/staff/bookings?query=X");
        expect(location).toBe("/two-step?next=%2Fstaff%2Fbookings%3Fquery%3DX");
        expect((await me.get("/staff/support")).status).toBe(303);
        expect((await me.get(location!)).html).toContain('value="/staff/bookings?query=X"');
        expect((await me.post("/two-step", { code: "nonsense" })).status).toBe(401);
        const done = await me.post("/two-step", { code: ` ${appCode(key).slice(0, 3)} ${appCode(key).slice(3)}`, next: "/staff/bookings?query=X" });
        expect([done.status, done.location]).toEqual([303, "/staff/bookings?query=X"]);
        expect(done.cookies.find((cookie) => cookie.includes("session_token"))).toMatch(/^__Secure-.*HttpOnly.*Secure.*SameSite=Lax/i);
        expect((await me.get("/staff/support")).status).toBe(200);
        await me.post("/sign-out", {});
        expect((await me.get("/staff/support")).status).toBe(303);
      }
    });

    it("emails staff when two-step sign-in is turned on and when a backup code is used", async () => {
      const { key, backupCodes, confirm } = await setUp();
      expect(mail.emails).toEqual([]);
      await confirm();
      expect(mail.emails).toMatchObject([{ to: email, subject: "Two-step sign-in is on" }]);
      const me = browser();
      await me.signIn();
      await me.post("/two-step", { code: appCode(key) });
      await me.post("/sign-out", {});
      await me.signIn();
      await me.post("/two-step", { code: "wrong-code" });
      expect(mail.emails).toHaveLength(1);
      await me.post("/two-step", { code: backupCodes[0]! });
      expect(mail.emails.slice(1)).toMatchObject([{ to: email, subject: "A backup code was used" }]);
      expect(JSON.stringify(mail.emails)).not.toContain(backupCodes[0]);
    });

    it("takes each backup code once", async () => {
      const { backupCodes, confirm } = await setUp();
      await confirm();
      for (const [code, status] of [[backupCodes[0]!, 303], [backupCodes[0]!, 401], [backupCodes[1]!, 303]] as const) {
        const me = browser();
        await me.signIn();
        expect((await me.post("/two-step", { code })).status).toBe(status);
      }
    });

    it("stops guessing", async () => {
      const { key, confirm } = await setUp();
      await confirm();
      const wrong = [1, 2, 3].map((steps) => appCode(key, 100 + steps)).find((code) => ![-1, 0, 1].some((near) => appCode(key, near) === code))!;
      const statuses = [];
      for (let round = 0; round < 2; round++) {
        const me = browser();
        await me.signIn();
        for (let attempt = 0; attempt < 5; attempt++) statuses.push((await me.post("/two-step", { code: wrong })).status);
        expect((await me.post("/two-step", { code: appCode(key) })).status).not.toBe(303);
      }
      expect(statuses).toEqual(Array(10).fill(401));
      const me = browser();
      await me.signIn();
      expect((await me.post("/two-step", { code: appCode(key) })).html).toContain("Try again in 15 minutes");
      expect((await browser().post("/two-step", { code: appCode(key) })).html).toContain("Sign in again");
    });

    it("resets a password by email, and still asks for the code from the app", async () => {
      const { key, confirm, me: before } = await setUp();
      await confirm();
      mail.emails.length = 0;
      const me = browser();
      expect((await me.get("/")).html).toContain('href="/forgot-password"');
      const unknown = await me.post("/forgot-password", { email: "nobody@example.com" });
      const asked = await me.post("/forgot-password", { email });
      expect(asked.html.replaceAll(email, "X")).toBe(unknown.html.replaceAll("nobody@example.com", "X"));
      expect(mail.emails).toHaveLength(1);
      const code = mail.emails[0]!.code!;
      const reset = (change: object) => me.post("/reset-password", { email, code, password: "another long password", ...change });
      expect((await reset({ password: "short" })).html).toContain("Use at least 12 characters.");
      expect((await reset({ code: "1" })).html).toContain("That code is wrong or too old.");
      expect((await reset({})).location).toBe("/?done=password");
      expect((await me.get("/?done=password")).html).toContain("Your password is changed.");
      expect((await before.get("/staff/support")).status).toBe(303);
      expect((await me.signIn()).status).toBe(401);
      expect((await me.signIn("another long password")).location).toMatch(/^\/two-step/);
      expect((await me.post("/two-step", { code: appCode(key) })).status).toBe(303);
    });

    it("explains a wrong password without saying which part is wrong", async () => {
      for (const address of [email, "nobody@example.com", "not an email"]) {
        const response = await browser().post("/sign-in", { email: address, password: "wrong password here" });
        expect(response.status).toBe(401);
        expect(response.html).toContain("The email or password is wrong.");
      }
    });

    it("limits attempts and never leads to another website", async () => {
      isAllowed = () => false;
      for (const path of ["/sign-in", "/two-step", "/forgot-password", "/reset-password"]) {
        expect((await browser().post(path, { email, password, code: "123456" })).status, path).toBe(429);
      }
      isAllowed = (limit) => limit !== "EMAIL_CODE";
      expect((await browser().post("/forgot-password", { email })).status).toBe(429);
      expect(mail.emails).toEqual([]);
      for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
        for (const path of ["/", "/two-step"]) expect((await browser().get(`${path}?next=${encodeURIComponent(next)}`)).html).toContain('name="next" value="/"');
      }
    });
  });

  it("shows each person only their own areas", async () => {
    const paths = ["/staff/support", "/staff/bookings", "/staff/problem-cases", "/staff/legal-holds"];
    const statuses = async (roles: string[] | null) => {
      const seen = [];
      for (const path of paths) seen.push((await site(roles).get(path)).status);
      return seen;
    };
    expect(await statuses(null)).toEqual([303, 303, 303, 303]);
    expect(await statuses([])).toEqual([403, 403, 403, 403]);
    expect(await statuses(["support-agent"])).toEqual([200, 200, 200, 403]);
    expect(await statuses(["legal-hold-officer"])).toEqual([403, 403, 403, 200]);
    expect((await agent().get("/")).html).not.toContain("Legal holds");
    expect((await site([]).get("/")).status).toBe(403);
  });

  it("refuses a change that another website asks for", async () => {
    const id = await ticket();
    for (const from of [null, "https://evil.example", "null"]) {
      expect((await agent().post(`/staff/support/${id}/close`, {}, from)).status).toBe(403);
    }
    expect((await agent().get(`/staff/support/${id}`)).html).toContain("Waiting on support");
  });

  it("keeps pages out of caches, frames and search results, and runs no scripts", async () => {
    const { headers, html } = await agent().get("/");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("content-security-policy")).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
    expect(headers.get("x-robots-tag")).toBe("noindex");
    expect(html).not.toMatch(/<script|style="/);
  });

  it("answers and closes a ticket", async () => {
    const id = await ticket({ bookingReference: "RZ/1 2" });
    expect((await agent().get("/staff/support")).html).toContain(`<a href="/staff/support/${id}">Traveller safety</a>`);
    const { html } = await agent().get(`/staff/support/${id}`);
    expect((await agent().get(`/staff/support/${id}?done=constructor`)).status).toBe(200);
    expect(html).toContain("Help &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Gale &lt;b&gt;");
    expect(html).toContain("/staff/bookings?query=RZ%2F1%202");

    const path = `/staff/support/${id}`;
    const long = await agent().post(`${path}/reply`, { body: "x".repeat(4001) });
    expect([long.status, long.html.includes("x".repeat(4001))]).toEqual([400, true]);
    expect((await agent().post(`${path}/reply`, { body: " " })).status).toBe(400);
    const replied = await agent().post(`${path}/reply`, { body: "We are on it." });
    expect([replied.status, replied.location]).toEqual([303, `${path}?done=replied`]);
    expect((await agent().get(replied.location!)).html).toMatch(/Your reply was added\.[\s\S]*We are on it\./);
    await agent().post(`${path}/close`);
    expect((await agent().post(`${path}/reply`, { body: "Too late" })).location).toBe(`${path}?done=already-closed`);
    const closed = (await agent().get(path)).html;
    expect(closed).not.toContain("Too late");
    expect(closed).not.toContain('name="body"');

    expect((await agent().get((await agent().post(`${path}/lock`)).location!)).html).toMatch(/Locked<\/span>[\s\S]*The ticket is locked\./);
    expect((await agent().get(path)).html).not.toContain("Lock ticket");
    const open = `/staff/support/${await ticket()}`;
    expect((await agent().get(open)).html).not.toContain("Lock ticket");
    expect((await agent().get((await agent().post(`${open}/lock`)).location!)).html).toContain("The ticket was opened again, so it was not locked.");
  });

  it("splits open and closed tickets, with the stars customers gave", async () => {
    const customer = testClient(database.db).as("rater");
    const body = { contactName: "Sam", category: "General", message: "Hi" };
    const [open, first, second] = [(await customer.send("POST", "/support/tickets", body)).body.id,
      (await customer.send("POST", "/support/tickets", body)).body.id, (await customer.send("POST", "/support/tickets", body)).body.id];
    for (const [id, stars] of [[first, 5], [second, 4]] as const) {
      await agent().post(`/staff/support/${id}/close`);
      await customer.send("PUT", `/support/tickets/${id}/rating`, { stars });
      await customer.send("POST", `/support/tickets/${id}/archive`);
    }
    const openView = (await agent().get("/staff/support")).html;
    expect(openView).toContain(open);
    expect(openView).not.toContain(first);
    const closedView = (await agent().get("/staff/support?view=closed")).html;
    expect(closedView).not.toContain(open);
    expect(closedView).toContain(first);
    expect(closedView).toContain("4.5 out of 5");
    expect(closedView).toContain("5 stars");
    expect((await agent().get(`/staff/support/${first}`)).html).toContain("5 stars");
  });

  it("keeps two tags apart, however narrow the page", async () => {
    const together = /<div class="pills"><span class="pill wait">Waiting on support<\/span><span class="pill bad">Urgent<\/span><\/div>/;
    const id = await ticket();
    for (const path of ["/staff/support", `/staff/support/${id}`]) expect((await agent().get(path)).html, path).toMatch(together);
    const app = startJourney(database.db);
    const { id: checkoutId } = await app.acceptOffer(true);
    await database.db.run(
      "insert into booking.booking_recovery_cases (id, checkout_session_id, dedupe_key, reason, created_at) values ($1, $2, 'one', 'refund_required', now())",
      [randomUUID(), checkoutId]);
    expect((await agent().get("/staff/bookings")).html)
      .toMatch(/<div class="pills"><span class="pill plain">Ready for payment<\/span><span class="pill bad">Has a problem<\/span><\/div>/);
  });

  describe("problem cases", () => {
    const raise = (key = "one") => openCase(database.db, new Date(), { scope: "test", key: [key], componentId: null, category: "Reconciliation", reason: "supplier_state_unavailable" });
    const ids = async () => (await database.db.query<{ id: string }>("select id from booking.operational_cases order by created_at, id")).map(({ id }) => id);
    beforeEach(() => database.db.run(`truncate booking.operational_cases, booking.problem_case_events, auth."user" cascade`));

    it("can be assigned, discussed and resolved, with who did it and when", async () => {
      await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values
        ('staff-1', 'Ada Agent', 'ada@example.com', true, 'support-agent'), ('staff-2', 'Bo Agent', 'bo@example.com', true, 'support-agent,legal-hold-officer'),
        ('customer', 'Cy Customer', 'cy@example.com', true, '')`);
      await raise();
      const path = `/staff/problem-cases/${(await ids())[0]}`;
      expect((await agent().get(`${path}?done=constructor`)).status).toBe(200);
      const first = (await agent().get(path)).html;
      expect(first).toContain("Bo Agent");
      expect(first).not.toContain("Cy Customer");
      expect((await agent().post(`${path}/assign`, { to: "staff-2" })).location).toBe(`${path}?done=assigned`);
      expect((await agent().get("/staff/problem-cases")).html).toContain("Bo Agent");
      expect((await agent().post(`${path}/assign`, { to: "customer" })).status).toBe(400);
      expect((await agent().post(`${path}/comment`, { note: "Called <b>them</b>" })).location).toBe(`${path}?done=commented`);
      expect((await agent().post(`${path}/resolve`, { note: "" })).status).toBe(400);
      expect((await agent().post(`${path}/resolve`, { note: "x".repeat(2001) })).html).toContain("x".repeat(2001));
      expect((await agent().post(`${path}/resolve`, { note: "Booked by phone" })).location).toBe(`${path}?done=resolved`);
      const { html } = await agent().get(path);
      for (const text of ["Assigned to Bo Agent, Ada Agent, ", "Commented, Ada Agent, ", "Called &lt;b&gt;them&lt;/b&gt;", "Resolved, Ada Agent, ", "Booked by phone"]) expect(html).toContain(text);
      expect(html).not.toContain("Resolve case");
      expect((await agent().get("/staff/problem-cases")).html).not.toContain(path);
      expect((await agent().get("/staff/problem-cases?view=resolved")).html).toContain(path);
      expect((await agent().post(`${path}/resolve`, { note: "Again" })).location).toBe(`${path}?done=already-resolved`);
      expect((await agent().post(`${path}/assign`, { to: "" })).location).toBe(`${path}?done=already-resolved`);
    });

    it("come back when the same problem happens again after it was resolved", async () => {
      await raise();
      await raise();
      expect(await ids()).toHaveLength(1);
      await agent().post(`/staff/problem-cases/${(await ids())[0]}/resolve`, { note: "Done" });
      await raise();
      await raise();
      const [resolved, open] = await ids();
      expect(await ids()).toHaveLength(2);
      const { html } = await agent().get("/staff/problem-cases");
      expect(html).toContain(open);
      expect(html).not.toContain(resolved);
    });

    it("on a checkout leave the booking once resolved, and come back too", async () => {
      const app = startJourney(database.db);
      const { id: checkoutId } = await app.acceptOffer(true);
      const reopen = async () => {
        const checkout = (await loadCheckout(database.db, checkoutId))!;
        openRecoveryCase(checkout, null, "payment_outcome_unknown", new Date());
        await saveCheckout(database.db, checkout);
        return checkout.recoveryCases.length;
      };
      expect(await reopen()).toBe(1);
      expect(await reopen()).toBe(1);
      const [item] = await listProblemCases(database.db, { checkoutId });
      expect((await agent().get(`/staff/bookings/${checkoutId}`)).html).toContain("Needs attention");
      await agent().post(`/staff/problem-cases/${item!.id}/resolve`, { note: "Refunded" });
      expect((await agent().get(`/staff/bookings/${checkoutId}`)).html).not.toContain("Needs attention");
      expect((await agent().get("/staff/bookings")).html).not.toContain("Has a problem");
      expect(await reopen()).toBe(2);
      expect((await agent().get("/staff/bookings")).html).toContain("Has a problem");
    });

    it("are only for support agents, and unknown ones are not found", async () => {
      await raise();
      const path = `/staff/problem-cases/${(await ids())[0]}`;
      expect((await officer().post(`${path}/resolve`, { note: "x" })).status).toBe(403);
      expect((await agent().post(`${path}/delete`)).status).toBe(404);
      expect((await agent().get(`/staff/problem-cases/${randomUUID()}`)).status).toBe(404);
      expect((await agent().post(`/staff/problem-cases/${randomUUID()}/comment`, { note: "x" })).status).toBe(404);
    });
  });

  it("makes web addresses clickable, and shows where they really lead", async () => {
    const message = "See https://example.com/a?b=1&c=2. Not https://bank.example@evil.example/ or https://b\u0430nk.example/ or javascript:alert(1)";
    const { html } = await agent().get(`/staff/support/${await ticket({ message })}`);
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer nofollow">https://example.com/a?b=1&amp;c=2</a>. Not');
    expect(html).not.toMatch(/href="[^"]*(evil|\u0430|javascript)/);
  });

  it("shows on a ticket which email did not arrive", async () => {
    const id = await ticket();
    const send = async () => ({ sent: true as const, reference: "ref-1" });
    await deliverSupportMessages({ db: database.db, now: () => new Date(Date.now() + 1000), support: { linkKeys: ["k"], send } });
    expect((await agent().get(`/staff/support/${id}`)).html).not.toContain("Email not delivered");
    const body = { type: "cf.email.sending.message.bounced", payload: { messageId: "ref-1", delivery: { smtpStatusCode: "551", smtpResponse: "<script>" } } };
    await recordBounces({ db: database.db, now: () => new Date() }, [{ body, attempts: 1, ack: () => {}, retry: () => {} }]);
    expect((await agent().get(`/staff/support/${id}`)).html).toContain("Email not delivered: Bounced 551");
  });

  it("shows a customer's own booking on their ticket, and nobody else's", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const mine = (await app.everyone.as(app.subject).send("POST", "/support/tickets", { contactName: "M", category: "General", message: "Hi", bookingReference: checkout.id })).body.id;
    const theirs = (await app.everyone.as("stranger").send("POST", "/support/tickets", { contactName: "S", category: "General", message: "Hi", bookingReference: checkout.id })).body.id;
    const { html } = await agent().get(`/staff/support/${mine}`);
    expect(html).toContain("Novotel Melbourne South Wharf");
    expect(html).toContain("<dt>Check-in</dt><dd>11 Feb 2027</dd>");
    expect((await agent().get(`/staff/support/${theirs}`)).html).not.toContain("Novotel");
  });

  it("offers a customer's files as downloads, from their own ticket only", async () => {
    const files = new MemoryFiles();
    const customer = testClient(database.db, { files }).as("sender");
    const send = async () => (await customer.send("POST", "/support/tickets", { contactName: "S", category: "General", message: "Hi" })).body;
    const [mine, other] = [await send(), await send()];
    const { id } = (await customer.send("POST", `/support/tickets/${mine.id}/messages/${mine.messages[0].id}/attachments`, samples["pdf"]!, { "x-file-name": "<b>pass.pdf" })).body;
    const { html } = await agent().get(`/staff/support/${mine.id}`);
    expect(html).toContain(`<a href="/staff/support/${mine.id}/files/${id}">&lt;b&gt;pass.pdf</a> 1 KB`);
    for (const path of [`${other.id}/files/${id}`, `${mine.id}/files/${other.id}`, `${mine.id}/files/x`]) expect((await agent({ files }).get(`/staff/support/${path}`)).status).toBe(404);
    const file = await agent({ files }).get(`/staff/support/${mine.id}/files/${id}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment; /);
    expect(file.html).toContain("%PDF-");
  });

  it("replaces a guest's link without showing it", async () => {
    const id = await ticket();
    const sent: SupportMessage[] = [];
    const support = { linkKeys: ["k"] as const, send: async (message: SupportMessage) => { sent.push(message); return { sent: true as const, reference: "m" }; } };
    const done = await agent({ support }).post(`/staff/support/${id}/new-link`);
    expect(done.location).toBe(`/staff/support/${id}?done=link-sent`);
    expect((await agent().get(done.location!)).html).not.toContain(sent[0]!.payload.guestToken);
    expect((await agent().post(`/staff/support/${id}/new-link`)).location).toContain("link-not-sent");
    expect((await agent().post(`/staff/support/${id}/revoke-link`)).location).toContain("link-revoked");
  });

  it("finds a booking and shows how it went", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    for (const query of ["", "hotel-booking-1", checkout.id]) {
      expect((await agent().get(`/staff/bookings?query=${query}`)).html).toContain(`/staff/bookings/${checkout.id}`);
    }
    expect((await agent().get("/staff/bookings?query=nothing")).html).toContain("Nothing matches exactly");
    const { html } = await agent().get(`/staff/bookings/${checkout.id}`);
    for (const text of ["AUD 734.81", "Marlowe Pemberton", "hotel-booking-1", "Captured", "LiteAPI"]) expect(html).toContain(text);
    expect(html).not.toMatch(/traveller@example\.com|1990-04-12/);
    expect((await agent().get(`/staff/bookings/${randomUUID()}`)).status).toBe(404);
    expect((await agent().get("/staff/bookings/nonsense")).status).toBe(404);
  });

  it("shows where the hotel is, how to reach it and what it asks of guests", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const page = `/staff/bookings/${checkout.id}`;
    const staff = agent({ suppliers: app.services.suppliers });
    expect((await staff.get(page)).html).not.toContain("connect.nuitee.com");
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    const { html } = await staff.get(page);
    for (const text of ['<a href="https://connect.nuitee.com/booking/hotel-booking-1/"', "7 Convention Centre Place, South Wharf 3006, Australia", 'href="tel:+61390000000"',
      'href="mailto:stay@example.com"', "14:00 to 23:30", "By 10:00", "security deposit of AUD 1", "By the river.", "<li>Free WiFi</li>"]) expect(html).toContain(text);

    app.supplier.fail("GET /v3.0/bookings/hotel-booking-1");
    const without = await staff.get(page);
    expect(without.status).toBe(200);
    expect(without.html).toContain("The supplier did not answer");
    expect(without.html).toContain("hotel-booking-1");
  });

  it("records a refund as paid, once", async () => {
    const app = startJourney(database.db);
    const checkout = await app.acceptOffer(true);
    const page = await app.openPayment(checkout);
    app.supplier.reply("POST /v3.0/rates/book", { error: { code: 2001, description: "sold out" } }, 400);
    await app.ok("POST", `${page}/complete`);
    const path = `/staff/bookings/${checkout.id}`;
    const pay = (amount: string, as = agent()) => as.post(`${path}/refunds/${checkout.componentId}`, { amount });
    expect((await agent().get(`${path}?done=constructor`)).status).toBe(200);
    expect((await agent().get(path)).html).toMatch(/Refund owed[\s\S]*AUD 734\.81[\s\S]*name="amount" value="734\.81"/);
    expect((await pay("734.81", officer())).status).toBe(403);
    for (const amount of ["", "abc", "0", "734.82", "1.234", "1e2"]) {
      const refused = await pay(amount);
      expect([refused.status, refused.html.includes('role="alert"')], amount).toEqual([400, true]);
    }
    expect((await pay("734.81")).location).toBe(`${path}?done=refund-paid`);
    const { html } = await agent().get(`${path}?done=refund-paid`);
    expect(html).toMatch(/The refund is recorded as paid\.[\s\S]*Refund paid[\s\S]*AUD 734\.81/);
    expect(html).toContain("Refunded");
    expect(html).not.toContain('name="amount"');
    expect((await pay("734.81")).status).toBe(409);
    expect(await database.db.query("select paid_by, paid_amount from booking.refunds")).toEqual([{ paid_by: "staff-1", paid_amount: 734.81 }]);
    expect((await agent().post(`${path}/refunds/${randomUUID()}`, { amount: "1" })).status).toBe(404);
  });

  it("places and releases a legal hold", async () => {
    expect((await officer().get("/staff/legal-holds?done=constructor")).status).toBe(200);
    const subject = randomUUID();
    const form = { matter: "M-1", reason: "Dispute", review: "2027-06-01", records: "AbandonedCheckoutState", subject };
    for (const change of [{ matter: "" }, { subject: "123" }, { records: "CanonicalBookingEvidence" }, { records: "toString" }, { review: "soon" }]) {
      const refused = await officer().post("/staff/legal-holds", { ...form, ...change });
      expect([refused.status, refused.html.includes('role="alert"')]).toEqual([400, true]);
    }
    expect((await officer().post("/staff/legal-holds", form)).location).toBe("/staff/legal-holds?done=placed");
    const [hold] = await database.db.query<{ id: string; customer_id: string; owner: string }>(
      "select l.id, s.customer_id, l.authorized_owner_subject as owner from retention.legal_holds l join retention.legal_hold_scopes s on s.legal_hold_id = l.id");
    expect(hold).toMatchObject({ customer_id: subject, owner: "staff-1" });
    expect((await officer().get("/staff/legal-holds")).html).toContain("Unfinished checkouts");
    const payouts = randomUUID();
    expect((await officer().post("/staff/legal-holds", { ...form, records: "PayoutRecipient", subject: payouts })).location).toBe("/staff/legal-holds?done=placed");
    expect(await database.db.query("select customer_id from retention.legal_hold_scopes where record_class = 'PayoutRecipient'")).toEqual([{ customer_id: payouts }]);
    expect((await officer().get("/staff/legal-holds")).html).toContain("Recipients of points payouts");
    expect((await officer().post(`/staff/legal-holds/${hold!.id}/release`, { reason: "" })).status).toBe(400);
    await officer().post(`/staff/legal-holds/${hold!.id}/release`, { reason: "Settled" });
    expect((await officer().get("/staff/legal-holds")).html).toMatch(/Released .* Sydney: Settled/);
  });

  it("writes codes and times for people", () => {
    expect(words("TravelWithin24Hours")).toBe("Travel within 24 hours");
    expect(words("HasAProblem")).toBe("Has a problem");
    expect([words("BookingPending"), words("supplier_declined_booking"), words(null)]).toEqual(["Booking pending", "Supplier declined booking", ""]);
    expect(time("2026-12-28T08:05:00Z")).toBe("28 Dec 2026, 19:05 Sydney");
  });
});
