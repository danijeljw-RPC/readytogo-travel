import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/admin/app.ts";
import { time, words } from "../src/admin/layout.ts";
import { authenticateCookie, createAuth, staffSignIn } from "../src/auth.ts";
import type { Services } from "../src/lib/api.ts";
import type { SupportMessage } from "../src/support/notifications.ts";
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
    }, { signIn: async () => null, signOut: async () => [] });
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
    const settings = { secret: randomBytes(32).toString("hex"), baseURL: origin };
    const real = () => {
      const auth = createAuth(database.pool, settings);
      return createAdminApp({ ...testServices(database.db), authenticate: (headers) => authenticateCookie(auth, headers) }, staffSignIn(auth));
    };
    const signIn = (form: Record<string, string>) =>
      real().request(`${origin}/sign-in`, { method: "POST", headers: { origin }, body: new URLSearchParams(form) });

    it("opens the page that was asked for, until signing out", async () => {
      await createAuth(database.pool, { ...settings, allowSignUp: true }).api.signUpEmail({ body: { email: "agent@example.com", password, name: "Agent" } });
      await database.db.run(`update auth."user" set roles = 'support-agent' where email = 'agent@example.com'`);
      const asked = await real().request(`${origin}/staff/bookings?query=X`);
      expect(asked.headers.get("location")).toBe("/?next=%2Fstaff%2Fbookings%3Fquery%3DX");
      const response = await signIn({ email: "agent@example.com", password, next: "/staff/bookings?query=X" });
      expect([response.status, response.headers.get("location")]).toEqual([303, "/staff/bookings?query=X"]);
      const cookies = response.headers.getSetCookie();
      expect(cookies[0]).toMatch(/^__Secure-.*HttpOnly.*Secure.*SameSite=Lax/i);
      const cookie = cookies.map((value) => value.split(";")[0]).join("; ");
      expect((await real().request(`${origin}/staff/support`, { headers: { cookie } })).status).toBe(200);

      await real().request(`${origin}/sign-out`, { method: "POST", headers: { origin, cookie } });
      expect((await real().request(`${origin}/staff/support`, { headers: { cookie } })).status).toBe(303);
    });

    it("explains a wrong password without saying which part is wrong", async () => {
      for (const email of ["agent@example.com", "nobody@example.com", "not an email"]) {
        const response = await signIn({ email, password: "wrong password here" });
        expect(response.status).toBe(401);
        expect(await response.text()).toContain("The email or password is wrong.");
      }
    });

    it("limits attempts and never leads to another website", async () => {
      expect((await site(null, { allow: async () => false }).post("/sign-in", { email: "a@example.com", password })).status).toBe(429);
      for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
        expect((await site(null).get(`/?next=${encodeURIComponent(next)}`)).html).toContain('name="next" value="/"');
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
  });

  it("replaces a guest's link without showing it", async () => {
    const id = await ticket();
    const sent: SupportMessage[] = [];
    const support = { linkKey: "k", send: async (message: SupportMessage) => { sent.push(message); return { sent: true as const, reference: "m" }; } };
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

  it("places and releases a legal hold", async () => {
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
    expect((await officer().post(`/staff/legal-holds/${hold!.id}/release`, { reason: "" })).status).toBe(400);
    await officer().post(`/staff/legal-holds/${hold!.id}/release`, { reason: "Settled" });
    expect((await officer().get("/staff/legal-holds")).html).toMatch(/Released .* Sydney: Settled/);
  });

  it("writes codes and times for people", () => {
    expect([words("BookingPending"), words("supplier_declined_booking"), words(null)]).toEqual(["Booking pending", "Supplier declined booking", ""]);
    expect(time("2026-12-28T08:05:00Z")).toBe("28 Dec 2026, 19:05 Sydney");
  });
});
