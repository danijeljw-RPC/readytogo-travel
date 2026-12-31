import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { messages, supplierReasons } from "../src/admin/coupons.ts";
import { authenticateCookie, createAuth, staffSignIn } from "../src/auth.ts";
import { type CouponInput, issueCoupon } from "../src/coupons/coupons.ts";
import type { Services } from "../src/lib/api.ts";
import { authSettings, createAccount } from "./accounts.ts";
import { testClient, testServices, useDatabase } from "./harness.ts";
import { startJourney } from "./journey.ts";
import { SupplierStub } from "./supplier-stub.ts";

vi.spyOn(console, "info").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "warn").mockImplementation(() => {});

const origin = "https://admin.example.test";
const area = "/staff/coupons";
const manager = ["rewards-manager"];
const both = ["support-agent", "rewards-manager"];

describe("the staff coupon pages", () => {
  const database = useDatabase();
  let stub: SupplierStub;
  let services: Services;
  beforeEach(async () => {
    await database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.coupons,
      support.support_tickets, support.support_audit_events, auth."user" cascade`);
    stub = new SupplierStub();
    stub.reply("POST /vouchers", { voucher: { id: 115904 } });
    services = { ...testServices(database.db), suppliers: stub.suppliers(), now: () => new Date("2026-12-28T08:00:00Z") };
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
  const addCustomer = async (subject = `customer-${randomUUID()}`): Promise<string> => {
    await testClient(database.db).as(subject).send("PUT", "/me", { preferredLocale: "en-AU", adultConfirmed: true });
    const { id } = (await database.db.one<{ id: string }>("select id from consumer.customers where subject = $1", [subject]))!;
    return id;
  };
  const issue = async (change: Partial<CouponInput> = {}) => {
    const issued = await issueCoupon(services, "staff-1", {
      customerId: null, benefit: { kind: "fixed_amount", value: 20 }, minimumSpend: 100, startsOn: "2026-12-01", endsOn: "2027-06-30", usageLimit: 2, budget: null,
      reason: "Late check-in", terms: "One per stay.", checkoutId: null, supportTicketId: null, ...change,
    }, randomUUID());
    if (!issued.ok) throw new Error(issued.code);
    return issued.coupon;
  };

  const valid = {
    who: "customer", customerId: "", kind: "fixed_amount", amount: "20", percentage: "", maximum: "", minimumSpend: "100", startsOn: "2026-12-28", endsOn: "2027-06-30",
    usageLimit: "3", budget: "", terms: "One per stay.", reason: "Late <check-in>", checkoutId: "", supportTicketId: "",
  };
  /** A complete form for a real customer. */
  const filled = async (change: Partial<typeof valid> = {}) => ({ ...valid, formId: randomUUID(), customerId: await addCustomer(), ...change });
  const plain = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  const hidden = (page: string): Record<string, string> =>
    Object.fromEntries([...page.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map(([, name, value]) => [name!, plain(value!)]));
  /** What a form shows in its fields, chosen options included. */
  const shown = (page: string): Record<string, string> => Object.fromEntries([
    ...[...page.matchAll(/<input id="(\w+)" name="\1"[^>]*? value="([^"]*)"/g)].map(([, name, value]) => [name!, plain(value!)]),
    ...[...page.matchAll(/<input type="radio" name="(\w+)" value="(\w+)" checked>/g)].map(([, name, value]) => [name!, value!]),
    ...[...page.matchAll(/<textarea id="(\w+)"[^>]*>([^<]*)<\/textarea>/g)].map(([, name, value]) => [name!, plain(value!)]),
  ]);
  const couponCount = async () => (await database.db.one<{ count: number }>("select count(*) as count from booking.coupons"))!.count;
  const fact = (page: string, name: string) => new RegExp(`<dt>${name.replace(/[()]/g, "\\$&")}</dt><dd>(.*?)</dd>`, "s").exec(page)?.[1]?.replace(/<[^>]+>/g, "");

  describe("who may open them", () => {
    it("is only a rewards manager, and nobody else sees that they exist", async () => {
      const { id } = await issue();
      const statuses = async (roles: string[] | null) => {
        const seen = [];
        for (const path of [area, `${area}/new`, `${area}/${id}`]) seen.push((await site(roles).get(path)).status);
        for (const path of [`${area}/new`, `${area}/preview`, area, `${area}/${id}/check`, `${area}/${id}/deactivate`, `${area}/${id}/reactivate`]) {
          seen.push((await site(roles).post(path, { reason: "x" })).status);
        }
        return seen;
      };
      expect(await statuses(["support-agent"])).toEqual(Array(9).fill(403));
      expect(await statuses(["legal-hold-officer"])).toEqual(Array(9).fill(403));
      expect(await statuses(null)).toEqual(Array(9).fill(303));
      expect((await site(["support-agent"]).get("/")).html).not.toContain("Coupons");
      expect(await database.db.query("select status from booking.coupons")).toEqual([{ status: "Active" }]);

      const home = await site().get("/");
      expect(home.html).toContain(`<a href="${area}">Coupons</a>`);
      expect(home.html).not.toMatch(/Bookings|Support queue/);
      expect((await site().get(area)).status).toBe(200);
      expect((await site().get("/staff/bookings")).status).toBe(403);
    });

    it("needs two-step sign-in first", async () => {
      await createAccount(database, "manager@example.com", "a long enough password", "rewards-manager");
      const auth = createAuth(database.pool, { ...authSettings, baseURL: origin });
      const app = createAdminApp({ ...services, authenticate: (headers) => authenticateCookie(auth, headers) }, staffSignIn(auth));
      const signedIn = await app.request(`${origin}/sign-in`, {
        method: "POST", headers: { origin }, body: new URLSearchParams({ email: "manager@example.com", password: "a long enough password" }),
      });
      const cookie = signedIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
      expect((await app.request(origin + area, { headers: { cookie } })).headers.get("location")).toBe("/set-up-two-step");
      const posted = await app.request(origin + area, { method: "POST", headers: { origin, cookie }, body: new URLSearchParams(await filled({ who: "anyone", customerId: "" })) });
      expect([posted.status, posted.headers.get("location"), await couponCount()]).toEqual([303, "/set-up-two-step", 0]);
    });

    it("can be given to a new account", () => {
      const create = (role: string) => spawnSync(process.execPath, [join(import.meta.dirname, "../db/create-account.ts"), "a@example.com", "A", role], {
        env: { ...process.env, RTGT_ACCOUNT_PASSWORD: "a long enough password", PLANETSCALE_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" }, encoding: "utf8",
      }).stderr;
      expect(create("reward-manager")).toContain("Unknown role: reward-manager");
      expect(create("rewards-manager")).not.toContain("Unknown role");
    });
  });

  describe("the list", () => {
    it("finds coupons by code and by customer", async () => {
      const customerId = await addCustomer();
      const [theirs, open] = [await issue({ customerId, benefit: { kind: "percentage", value: 12.5, maximum: 50 } }), await issue()];
      const all = (await site().get(area)).html;
      for (const text of [`href="${area}/${theirs.id}"`, theirs.code, open.code, customerId, "Any customer", "12.5% off, up to AUD 50.00", "AUD 20.00 off", "2 of 2", "30 Jun 2027"]) {
        expect(all).toContain(text);
      }
      for (const query of [theirs.code, theirs.code.slice(5).toLowerCase(), customerId]) {
        const { html } = await site().get(`${area}?query=${query}`);
        expect([html.includes(theirs.id), html.includes(open.id)], query).toEqual([true, false]);
      }
      const none = await site().get(`${area}?query=${encodeURIComponent('"><b>')}`);
      expect(none.html).toContain("No coupon matches.");
      expect(none.html).toContain('value="&quot;&gt;&lt;b&gt;"');
      expect((await site().get(`${area}?query=%00`)).status).toBe(200);
    });

    it("is empty at first", async () => {
      expect((await site().get(area)).html).toContain("No coupons yet.");
    });
  });

  describe("a new coupon", () => {
    it("starts with a form where every field has a label", async () => {
      const { status, html } = await site().get(`${area}/new`);
      expect(status).toBe(200);
      expect(shown(html)).toEqual({ ...valid, amount: "", minimumSpend: "0.00", endsOn: "", usageLimit: "1", terms: "", reason: "" });
      expect(hidden(html).formId).toMatch(/^[0-9a-f-]{36}$/);
      expect(hidden((await site().get(`${area}/new`)).html).formId).not.toBe(hidden(html).formId);
      const ids = [...html.matchAll(/<(?:input|textarea) id="(\w+)"/g)].map(([, id]) => id!);
      for (const id of ids) expect(html, id).toContain(`<label for="${id}">`);
      expect(html).toContain('<label for="reason">Reason (no personal details)</label>');
      expect(html.match(/<legend>/g)).toHaveLength(2);
      expect(html).not.toMatch(/<script|style="/);
    });

    it("is shown in full before it is issued", async () => {
      const form = await filled();
      const { status, html } = await site().post(`${area}/preview`, form);
      expect(status).toBe(200);
      const facts = {
        "Customer": form.customerId, "Benefit": "AUD 20.00 off", "Minimum spend": "AUD 100.00", "Starts": "28 Dec 2026", "Ends": "30 Jun 2027", "Number of uses": "3",
        "Budget": "None", "Greatest cost": "AUD 60.00", "Terms": "One per stay.", "Reason": "Late &lt;check-in&gt;",
      };
      for (const [name, value] of Object.entries(facts)) expect(fact(html, name), name).toBe(value);
      // The form's own ID and nothing else, however often it is previewed.
      expect(hidden(html)).toEqual(form);
      expect(hidden((await site().post(`${area}/preview`, form)).html)).toEqual(form);
      expect([await couponCount(), stub.calls.length]).toEqual([0, 0]);
    });

    it.each([
      [{ kind: "percentage", amount: "", percentage: "12.5", maximum: "50", usageLimit: "3" }, "12.5% off, up to AUD 50.00", "AUD 150.00"],
      [{ amount: "20", usageLimit: "3", budget: "59.99" }, "AUD 20.00 off", "AUD 59.99"],
      [{ amount: "20", usageLimit: "3", budget: "60.01" }, "AUD 20.00 off", "AUD 60.00"],
      [{ amount: "0.07", usageLimit: "3" }, "AUD 0.07 off", "AUD 0.21"],
    ])("costs %j at most", async (change, benefit, cost) => {
      const { html } = await site().post(`${area}/preview`, await filled(change));
      expect([fact(html, "Benefit"), fact(html, "Greatest cost")]).toEqual([benefit, cost]);
    });

    it("is for everyone only when that was chosen", async () => {
      const refused = async (change: Partial<typeof valid>, text: string) => {
        const form = { ...valid, formId: randomUUID(), ...change };
        const { status, html } = await site().post(`${area}/preview`, form);
        expect([status, html.includes(text), html.includes("Greatest cost")], text).toEqual([400, true, false]);
      };
      await refused({}, "Enter the customer ID.");
      await refused({ who: "" }, "Choose who can use the coupon.");
      await refused({ who: "everyone" }, "Choose who can use the coupon.");
      await refused({ who: "anyone", customerId: await addCustomer() }, "Remove the customer ID, or choose one customer.");
      const { html } = await site().post(`${area}/preview`, { ...valid, formId: randomUUID(), who: "anyone" });
      expect(fact(html, "Customer")).toBe("Any customer");
    });

    it.each([
      [{ kind: "" }, "Choose a fixed amount or a percentage."],
      [{ amount: "" }, "Enter an amount above zero"],
      [{ amount: "1e2" }, "Enter an amount above zero"],
      [{ amount: "20.001" }, "Enter an amount above zero"],
      [{ kind: "percentage", amount: "", percentage: "101", maximum: "5" }, "Enter a percentage above 0"],
      [{ kind: "percentage", amount: "", percentage: "10" }, "Enter the most a percentage may take off."],
      [{ percentage: "10" }, "Remove the percentage and its maximum, or choose a percentage."],
      [{ maximum: "50" }, "Remove the percentage and its maximum, or choose a percentage."],
      [{ kind: "percentage", percentage: "10", maximum: "50" }, "Remove the fixed amount, or choose a fixed amount."],
      [{ amount: "100000.01" }, "Enter at most AUD 100,000 for each amount."],
      [{ usageLimit: "100001" }, "Enter at most 100,000 uses."],
      [{ minimumSpend: "" }, "Enter the minimum spend"],
      [{ startsOn: "soon" }, "Enter both dates."],
      [{ endsOn: "2026-12-01" }, "The end date is before the start date."],
      [{ startsOn: "2026-12-01", endsOn: "2026-12-27" }, "The end date has passed."],
      [{ usageLimit: "1.5" }, "Enter the number of uses"],
      [{ budget: "none" }, "Enter a budget above zero"],
      [{ terms: " " }, "Enter the terms."],
      [{ reason: "" }, "Enter the reason."],
      [{ reason: "x".repeat(501) }, "Shorten the reason to 500 characters."],
      [{ customerId: "nonsense" }, "No customer has this ID."],
      [{ checkoutId: randomUUID() }, "No checkout has this ID."],
      [{ supportTicketId: randomUUID() }, "No support ticket has this ID."],
    ])("keeps what was typed when refusing %j", async (change, text) => {
      const form = await filled({ reason: "Two\r\nlines", ...change });
      const { status, html } = await site().post(`${area}/preview`, form);
      expect(status).toBe(400);
      expect(html).toMatch(new RegExp(`role="alert">${text}`));
      const { who, kind, formId, ...typed } = form;
      expect(hidden(html)).toEqual({ formId });
      expect(shown(html)).toEqual({ ...typed, who, ...(kind ? { kind } : {}), reason: form.reason.trim().replaceAll("\r\n", "\n"), terms: form.terms.trim() });
      expect(await couponCount()).toBe(0);
    });

    it("can be changed after the preview", async () => {
      const form = await filled({ kind: "percentage", amount: "", percentage: "10", maximum: "50" });
      const preview = (await site().post(`${area}/preview`, form)).html;
      expect(preview).toContain(`formaction="${area}/new"`);
      const { status, html } = await site().post(`${area}/new`, hidden(preview));
      expect(status).toBe(200);
      const { formId, ...typed } = form;
      expect([shown(html), hidden(html)]).toEqual([typed, { formId }]);
      expect(html).not.toContain('role="alert"');
    });
  });

  const preview = async (change: Partial<typeof valid> = {}) => hidden((await site().post(`${area}/preview`, await filled(change))).html);

  describe("confirming", () => {
    it("issues what was shown and leads to its page", async () => {
      const values = await preview({ kind: "percentage", amount: "", percentage: "12.5", maximum: "50", budget: "75" });
      const { status, location } = await site().post(area, values);
      const [saved] = await database.db.query<{ id: string }>(`select id, customer_id, kind, value, maximum_discount, minimum_spend, starts_on, ends_on, usage_limit,
        budget, status, reason, terms, created_by from booking.coupons`);
      const { id, ...rest } = saved!;
      expect(rest).toEqual({
        customer_id: values.customerId, kind: "percentage", value: 12.5, maximum_discount: 50, minimum_spend: 100, starts_on: "2026-12-28", ends_on: "2027-06-30",
        usage_limit: 3, budget: 75, status: "Active", reason: "Late <check-in>", terms: "One per stay.", created_by: "staff-1",
      });
      expect([status, location]).toEqual([303, `${area}/${id}?done=created`]);
      expect((await site().get(location!)).html).toContain("The coupon is issued.");
    });

    it("issues once, however often it is pressed", async () => {
      const values = await preview();
      const together = await Promise.all([1, 2, 3].map(() => site().post(area, values)));
      const later = await site().post(area, values);
      expect(new Set([...together, later].map(({ status, location }) => `${status} ${location}`)).size).toBe(1);
      expect(later.location).toMatch(/\?done=created$/);
      expect([await couponCount(), stub.count("POST /vouchers")]).toEqual([1, 1]);
      services.couponsEnabled = false;
      expect((await site().post(area, values)).location).toBe(later.location);
    });

    it("leads one form to one coupon, however often it is previewed and confirmed", async () => {
      const form = await filled({ amount: "20", reason: "Two\r\nlines" });
      const [first, again] = [hidden((await site().post(`${area}/preview`, form)).html), hidden((await site().post(`${area}/preview`, form)).html)];
      const one = await site().post(area, first);
      expect(one.location).toMatch(/\?done=created$/);
      // The same values written another way are the same.
      for (const values of [again, { ...again, amount: "20.00", minimumSpend: "100.0", customerId: form.customerId.toUpperCase(), reason: " Two\nlines " }]) {
        expect((await site().post(area, values)).location).toBe(one.location);
      }
      expect([await couponCount(), stub.count("POST /vouchers")]).toEqual([1, 1]);
      // A budget nobody can read is not the same as none.
      expect((await site().post(area, { ...first, budget: "none" })).status).toBe(400);

      const changed = await site().post(area, { ...first, amount: "21" });
      const other = await site().post(area, { ...first, formId: randomUUID() });
      const colleague = await site(manager, "staff-2").post(area, first);
      expect(new Set([one, changed, other, colleague].map(({ location }) => location)).size).toBe(4);
      expect(await couponCount()).toBe(4);
    });

    it("ignores a request ID sent by a browser", async () => {
      const values = await preview();
      const { location } = await site().post(area, { ...values, requestId: randomUUID() });
      expect((await site().post(area, { ...values, requestId: randomUUID() })).location).toBe(location);
    });

    it("refuses a form without its ID, and does not give it a new one", async () => {
      const { formId: _, ...values } = await preview();
      for (const path of [area, `${area}/preview`, `${area}/new`]) {
        for (const change of [{}, { formId: "" }, { formId: "1" }] as Record<string, string>[]) {
          const { status, html } = await site().post(path, { ...values, ...change });
          expect([status, html.includes("This form cannot be used. Open a new one."), hidden(html)], path).toEqual([400, true, {}]);
          expect(html).toContain(`href="${area}/new"`);
        }
      }
      expect([await couponCount(), stub.calls.length]).toEqual([0, 0]);
    });

    it("finds its coupon again after our own database failed halfway", async () => {
      const form = await filled();
      const values = hidden((await site().post(`${area}/preview`, form)).html);
      const { db } = services;
      let writes = 0;
      services.db = { ...db, transaction: (work) => (++writes === 2 ? Promise.reject(new Error("connection lost")) : db.transaction(work)) };
      const lost = await site().post(area, values);
      expect([lost.status, lost.html.includes("Go back and try again.")]).toEqual([500, true]);
      services.db = db;
      const retried = await site().post(area, hidden((await site().post(`${area}/preview`, form)).html));
      expect((await site().get(retried.location!)).html).toContain("The coupon is still being created. Check it with the supplier before giving another.");
      expect([await couponCount(), stub.count("POST /vouchers")]).toEqual([1, 1]);
    });

    it("does not issue for a support ticket of another customer", async () => {
      await addCustomer("writer");
      const supportTicketId = (await testClient(database.db).as("writer").send("POST", "/support/tickets",
        { contactName: "W", contactEmail: "w@example.com", category: "General", message: "Hi" })).body.id;
      const { status, html } = await site().post(area, { ...await preview(), supportTicketId });
      expect([status, html.includes("The support ticket belongs to another customer.")]).toEqual([400, true]);
    });

    it.each([
      [{ who: "anyone" }, "Remove the customer ID"], [{ who: "" }, "Choose who can use"], [{ customerId: "" }, "Enter the customer ID."], [{ customerId: randomUUID() }, "No customer has this ID."],
      [{ kind: "free" }, "Choose a fixed amount"], [{ amount: "-20" }, "Enter an amount"], [{ usageLimit: "0" }, "Enter the number of uses"], [{ reason: "" }, "Enter the reason."],
      [{ endsOn: "2026-12-27", startsOn: "2026-12-01" }, "The end date has passed."],
      [{ percentage: "10" }, "Remove the percentage"], [{ budget: "x" }, "Enter a budget"],
    ])("checks everything again: %j", async (change: Record<string, string>, text) => {
      const { status, html } = await site().post(area, { ...await preview(), ...change });
      expect([status, html.includes(text)]).toEqual([400, true]);
      expect(shown(html)).toMatchObject({ endsOn: change.endsOn ?? "2027-06-30", minimumSpend: "100" });
      expect([await couponCount(), stub.calls.length]).toEqual([0, 0]);
    });

    it("does not issue a checkout's coupon to another customer", async () => {
      const checkout = await startJourney(database.db).acceptOffer(true);
      const { status, html } = await site().post(area, { ...await preview(), checkoutId: checkout.id });
      expect([status, html.includes("The checkout belongs to another customer.")]).toEqual([400, true]);
    });

    it("says what really happened", async () => {
      const outcome = async () => {
        const { location } = await site().post(area, await preview());
        const { html } = await site().get(location!);
        return { status: /<span class="pill \w+">(.*?)<\/span>/.exec(html)![1], html };
      };
      stub.reply("POST /vouchers", { message: "no" }, 400);
      const refused = await outcome();
      expect(refused.status).toBe("Refused");
      expect(refused.html).toContain('role="alert">The supplier refused the coupon.');
      stub.fail("POST /vouchers");
      const unconfirmed = await outcome();
      expect(unconfirmed.status).toBe("Unconfirmed");
      expect(unconfirmed.html).toContain('role="alert">The supplier has not confirmed the coupon. Check it with the supplier before giving another.');
      for (const { html } of [refused, unconfirmed]) expect(html).not.toMatch(/issued/i);

      const { id } = await issue();
      await database.db.run("update booking.coupons set status = 'Creating' where id = $1", [id]);
      const creating = (await site().get(`${area}/${id}?done=created`)).html;
      expect(creating).toContain("The coupon is still being created.");
      expect(creating).not.toMatch(/issued/i);
    });

    it("says when the supplier is not connected", async () => {
      const values = await preview();
      services.suppliers = new SupplierStub().suppliers({});
      const { status, html } = await site().post(area, values);
      expect([status, html.includes("The supplier is not connected."), shown(html).terms]).toEqual([409, true, "One per stay."]);
    });
  });

  describe("a coupon's page", () => {
    const addStaff = () => database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ('staff-1', 'Ada <Manager>', 'ada@example.com', true, 'rewards-manager')`);

    it("shows its terms, uses and history", async () => {
      await addStaff();
      const journey = startJourney(database.db);
      const checkout = await journey.acceptOffer(true);
      const { id: customerId } = (await database.db.one<{ id: string }>("select customer_id as id from booking.checkout_sessions where id = $1", [checkout.id]))!;
      const supportTicketId = (await testClient(database.db).send("POST", "/support/tickets", { contactName: "G", contactEmail: "g@example.com", category: "General", message: "Hi" })).body.id;
      const { id, code } = await issue({ customerId, checkoutId: checkout.id, supportTicketId, budget: 40, reason: "Late <b>", terms: "One <i>\nper stay." });
      await database.db.run(`insert into booking.coupon_uses (checkout_session_id, coupon_id, discount, status, created_at, updated_at)
        values ($1, $2, 20, 'Reserved', $3, $3)`, [checkout.id, id, new Date("2026-12-28T08:05:00Z")]);

      const { html } = await site().get(`${area}/${id}`);
      expect(html).toContain(`<h1>${code}</h1>`);
      const facts = {
        "Benefit": "AUD 20.00 off", "Minimum spend": "AUD 100.00", "Starts": "1 Dec 2026", "Ends": "30 Jun 2027", "Uses": "1", "Uses left": "1 of 2", "Budget": "AUD 40.00",
        "Terms": "One &lt;i&gt;\nper stay.", "Reason": "Late &lt;b&gt;", "Customer": customerId, "Checkout ID": checkout.id, "Support ticket ID": supportTicketId,
        "Created by": "Ada &lt;Manager&gt;", "Created": "28 Dec 2026, 19:00 Sydney",
      };
      for (const [name, value] of Object.entries(facts)) expect(fact(html, name), name).toBe(value);
      expect(html).toMatch(/<td data-label="Discount"><div>AUD 20\.00<\/div><\/td><td data-label="Status"><div><span class="pill wait">Reserved<\/span><\/div><\/td><td data-label="Updated"><div>28 Dec 2026, 19:05 Sydney/);
      expect(html).toMatch(/Created, Ada &lt;Manager&gt;, 28 Dec 2026, 19:00 Sydney[\s\S]*Late &lt;b&gt;[\s\S]*Activated, Ada &lt;Manager&gt;[\s\S]*Created by the supplier/);
      expect(html).not.toContain("voucher_");

      expect(html).not.toMatch(/href="\/staff\/(bookings|support)/);
      const linked = (await site(both).get(`${area}/${id}`)).html;
      expect(linked.match(new RegExp(`href="/staff/bookings/${checkout.id}"`, "g"))).toHaveLength(2);
      expect(linked).toContain(`href="/staff/support/${supportTicketId}"`);
    });

    it("counts uses that were released as not used", async () => {
      const journey = startJourney(database.db);
      const checkout = await journey.acceptOffer(true);
      const { id } = await issue();
      expect((await site().get(`${area}/${id}`)).html).toContain("Not used yet.");
      await database.db.run(`insert into booking.coupon_uses (checkout_session_id, coupon_id, discount, status, created_at, updated_at) values ($1, $2, 20, 'Released', now(), now())`, [checkout.id, id]);
      const { html } = await site().get(`${area}/${id}`);
      expect([fact(html, "Uses"), fact(html, "Uses left"), html.includes("Released")]).toEqual(["0", "2 of 2", true]);
    });

    it("says when it lists only the newest uses", async () => {
      const journey = startJourney(database.db);
      const checkout = await journey.acceptOffer(true);
      const { id } = await issue({ usageLimit: 60 });
      const use = (count: number) => database.db.run(`with made as (
          insert into booking.checkout_sessions (id, customer_id, trip_id, status, customer_locale, notification_time_zone_id, created_at, updated_at, expires_at)
          select gen_random_uuid(), s.customer_id, s.trip_id, s.status, s.customer_locale, s.notification_time_zone_id, now(), now(), now()
            from booking.checkout_sessions s, generate_series(1, $3::int) where s.id = $1 returning id)
        insert into booking.coupon_uses (checkout_session_id, coupon_id, discount, status, created_at, updated_at) select id, $2, 20, 'Used', now(), now() from made`, [checkout.id, id, count]);
      await use(50);
      const full = (await site().get(`${area}/${id}`)).html;
      expect([full.match(/data-label="Discount"/g)!.length, full.includes("Newest 50 of")]).toEqual([50, false]);
      await use(3);
      const { html } = await site().get(`${area}/${id}`);
      expect(html.match(/data-label="Discount"/g)).toHaveLength(50);
      expect([fact(html, "Uses"), html.includes("Newest 50 of 53")]).toEqual(["53", true]);
    });

    it("does not exist for an unknown ID", async () => {
      for (const id of [randomUUID(), "nonsense"]) expect((await site().get(`${area}/${id}`)).status).toBe(404);
    });
  });

  const setStatus = (id: string, status: string) => database.db.run("update booking.coupons set status = $2 where id = $1", [id, status]);
  const voucherStatus = "PUT /vouchers/115904/status";

  describe("changing a coupon", () => {
    beforeEach(() => stub.reply(voucherStatus, {}));

    it("offers what its status allows", async () => {
      const { id } = await issue();
      const offered = async (status: string) => {
        await setStatus(id, status);
        const { html } = await site().get(`${area}/${id}`);
        return ["/deactivate", "/reactivate", "/check", "new?copy="].filter((part) => html.includes(part.startsWith("/") ? `action="${area}/${id}${part}"` : `href="${area}/${part}${id}"`));
      };
      const table = { Active: ["/deactivate"], Inactive: ["/reactivate"], Unconfirmed: ["/check"], Creating: ["/check"], Refused: [] };
      for (const [status, actions] of Object.entries(table)) expect(await offered(status), status).toEqual([...actions, "new?copy="]);
      services.couponsEnabled = false;
      for (const status of Object.keys(table)) expect(await offered(status), status).toEqual(status === "Active" ? ["/deactivate"] : []);
    });

    it("switches it off and on again, with who did it and why", async () => {
      const path = `${area}/${(await issue()).id}`;
      expect((await site().get(path)).html).toContain('<label for="reason">Reason (no personal details)</label>');
      const off = await site().post(`${path}/deactivate`, { reason: "Sent <twice>" });
      expect([off.status, off.location]).toEqual([303, `${path}?done=changed`]);
      expect((await site().get(off.location!)).html).toMatch(/role="status">The coupon is inactive\.[\s\S]*Deactivated, staff-1, [\s\S]*Sent &lt;twice&gt;/);
      const on = await site().post(`${path}/reactivate`, { reason: "Needed after all" });
      expect((await site().get(on.location!)).html).toMatch(/role="status">The coupon is active\.[\s\S]*Activated, staff-1, [\s\S]*Needed after all/);
      expect(stub.count(voucherStatus)).toBe(2);
    });

    it("needs a reason, and keeps it when the change fails", async () => {
      const path = `${area}/${(await issue()).id}`;
      for (const [reason, text] of [[" ", "Enter the reason."], ["y".repeat(501), "Shorten the reason to 500 characters."]] as const) {
        const { status, html } = await site().post(`${path}/deactivate`, { reason });
        expect([status, html.includes(text), shown(html).reason]).toEqual([400, true, reason.trim()]);
      }
      expect(stub.count(voucherStatus)).toBe(0);
      stub.fail(voucherStatus);
      const { status, html } = await site().post(`${path}/deactivate`, { reason: "Sent twice" });
      expect([status, html.includes("The supplier did not confirm the change. Try again."), shown(html).reason]).toEqual([409, true, "Sent twice"]);
      expect(html).toContain('<span class="pill good">Active</span>');
    });

    it("tells staff what to do when someone else is at it", async () => {
      const { id } = await issue();
      await database.db.run("update booking.coupons set claimed_at = $2 where id = $1", [id, services.now()]);
      const busy = await site().post(`${area}/${id}/deactivate`, { reason: "x" });
      expect([busy.status, busy.html.includes("This coupon is being changed. Try again in 5 minutes.")]).toEqual([409, true]);
      await database.db.run("update booking.coupons set claimed_at = null, status = 'Inactive' where id = $1", [id]);
      const late = await site().post(`${area}/${id}/deactivate`, { reason: "x" });
      expect([late.status, late.html.includes("The status has changed. Check it, then try again.")]).toEqual([409, true]);
      expect((await site().post(`${area}/${randomUUID()}/deactivate`, { reason: "x" })).status).toBe(404);
    });

    it("checks an unconfirmed coupon with the supplier", async () => {
      stub.fail("POST /vouchers");
      const { id, code } = await issue();
      stub.fail("GET /vouchers");
      const unsure = await site().post(`${area}/${id}/check`);
      expect([unsure.status, unsure.location]).toEqual([303, `${area}/${id}?done=changed`]);
      expect((await site().get(unsure.location!)).html).toContain('role="alert">The supplier has not confirmed the coupon.');
      stub.reply("GET /vouchers", {
        vouchers: [{ id: 7, voucher_code: code, status: "active", remaining_uses: 1, budget_used: 0 }], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
      });
      const { html } = await site().get((await site().post(`${area}/${id}/check`)).location!);
      expect(html).toMatch(/role="status">The coupon is active\.[\s\S]*Not confirmed by the supplier[\s\S]*Found at the supplier/);
      expect((await site().post(`${area}/${id}/check`)).status).toBe(409);
    });

    it("refuses what another website asks for", async () => {
      const { id } = await issue();
      const values = await preview();
      for (const from of [null, "https://evil.example"]) {
        expect((await site().post(`${area}/${id}/deactivate`, { reason: "x" }, from)).status).toBe(403);
        expect((await site().post(area, values, from)).status).toBe(403);
      }
      expect(await database.db.query("select status from booking.coupons")).toEqual([{ status: "Active" }]);
    });

    it("has words for every refusal and every answer of the supplier", () => {
      const source = readFileSync(join(import.meta.dirname, "../src/coupons/coupons.ts"), "utf8").replaceAll(/`coupon_\$\{name\}(_\w+)`/g, '"coupon_reason$1" "coupon_terms$1"');
      const codes = [...source.matchAll(/"(coupons?_[a-z_]+)"/g)].map(([, code]) => code!).filter((code) => !["coupon_events", "coupon_uses"].includes(code));
      expect(codes.length).toBeGreaterThan(24);
      expect(codes.filter((code) => !Object.hasOwn(messages, code))).toEqual([]);
      const reasons = [...source.matchAll(/"(voucher_[a-z_]+)"/g)].map(([, code]) => code!);
      expect(new Set(reasons)).toEqual(new Set(Object.keys(supplierReasons)));
    });
  });

  describe("while coupons are switched off", () => {
    it("still opens the list, a coupon and Deactivate, and nothing else", async () => {
      stub.reply(voucherStatus, {});
      const { id, code } = await issue();
      const values = await preview();
      expect((await site().get(area)).html).toContain(`href="${area}/new"`);
      services.couponsEnabled = false;
      const list = await site().get(area);
      expect([list.status, list.html.includes(code), list.html.includes(`${area}/new`)]).toEqual([200, true, false]);
      const off = [
        await site().get(`${area}/new`), await site().get(`${area}/new?copy=${id}`), await site().post(`${area}/new`, values), await site().post(`${area}/preview`, values),
        await site().post(area, values), await site().post(area, { ...values, who: "" }), await site().post(`${area}/${id}/check`), await site().post(`${area}/${id}/reactivate`, { reason: "x" }),
      ];
      for (const { status, html } of off) expect([status, html.includes("<h1>Coupons are switched off</h1>")]).toEqual([409, true]);
      expect((await site().post(`${area}/${id}/deactivate`, { reason: "x" })).location).toBe(`${area}/${id}?done=changed`);
      expect(await database.db.query("select status from booking.coupons")).toEqual([{ status: "Inactive" }]);
    });
  });

  describe("a form that is filled in", () => {
    it("copies a coupon without its reason", async () => {
      const journey = startJourney(database.db);
      const checkout = await journey.acceptOffer(true);
      const { id: customerId } = (await database.db.one<{ id: string }>("select customer_id as id from booking.checkout_sessions where id = $1", [checkout.id]))!;
      const { id } = await issue({ customerId, checkoutId: checkout.id, benefit: { kind: "percentage", value: 12.5, maximum: 50 }, budget: 40, startsOn: "2026-12-01" });
      const { html } = await site().get(`${area}/new?copy=${id}`);
      expect(shown(html)).toEqual({
        who: "customer", customerId, kind: "percentage", amount: "", percentage: "12.50", maximum: "50.00", minimumSpend: "100.00", startsOn: "2026-12-28", endsOn: "2027-06-30",
        usageLimit: "2", budget: "40.00", terms: "One per stay.", reason: "", checkoutId: checkout.id, supportTicketId: "",
      });
      const confirmed = await site().post(area, hidden((await site().post(`${area}/preview`, { ...hidden(html), ...shown(html), reason: "Again" })).html));
      expect(confirmed.location).toMatch(/\?done=created$/);
      expect(confirmed.location).not.toContain(id);
      expect(await couponCount()).toBe(2);

      const later = await issue({ startsOn: "2027-01-05" });
      expect(shown((await site().get(`${area}/new?copy=${later.id}`)).html)).toMatchObject({ who: "anyone", customerId: "", kind: "fixed_amount", amount: "20.00", startsOn: "2027-01-05" });
    });

    it("starts from a booking, for its customer", async () => {
      const checkout = await startJourney(database.db).acceptOffer(true);
      const { id: customerId } = (await database.db.one<{ id: string }>("select customer_id as id from booking.checkout_sessions where id = $1", [checkout.id]))!;
      const link = `href="${area}/new?booking=${checkout.id}"`;
      expect((await site(both).get(`/staff/bookings/${checkout.id}`)).html).toContain(link);
      expect((await site(["support-agent"]).get(`/staff/bookings/${checkout.id}`)).html).not.toContain(area);
      expect(shown((await site().get(`${area}/new?booking=${checkout.id}`)).html)).toMatchObject({ who: "customer", customerId, checkoutId: checkout.id, supportTicketId: "" });
      services.couponsEnabled = false;
      expect((await site(both).get(`/staff/bookings/${checkout.id}`)).html).not.toContain(`${area}/new`);
    });

    it("starts from a support request, for its customer or for nobody", async () => {
      const customerId = await addCustomer("writer");
      const ticket = async (from: string | null) => (await testClient(database.db).as(from).send("POST", "/support/tickets",
        { contactName: "W", contactEmail: "w@example.com", category: "General", message: "Hi" })).body.id;
      const [theirs, guest, stranger] = [await ticket("writer"), await ticket(null), await ticket("no-profile")];
      expect((await site(both).get(`/staff/support/${theirs}`)).html).toContain(`href="${area}/new?request=${theirs}"`);
      expect((await site(["support-agent"]).get(`/staff/support/${theirs}`)).html).not.toContain(area);
      const form = (await site().get(`${area}/new?request=${theirs}`)).html;
      expect(shown(form)).toMatchObject({ who: "customer", customerId, checkoutId: "", supportTicketId: theirs });
      expect(form).not.toContain("No customer account");
      for (const id of [guest, stranger]) {
        const { html } = await site().get(`${area}/new?request=${id}`);
        expect(shown(html)).toMatchObject({ who: "customer", customerId: "", supportTicketId: id });
        expect(html).toContain("No customer account");
        const refused = await site().post(`${area}/preview`, { ...valid, ...hidden(html), ...shown(html), amount: "20", endsOn: "2027-06-30", terms: "x", reason: "x" });
        expect([refused.status, refused.html.includes("Enter the customer ID.")]).toEqual([400, true]);
      }
      services.couponsEnabled = false;
      expect((await site(both).get(`/staff/support/${theirs}`)).html).not.toContain(`${area}/new`);
    });

    it("is not found for something that is not there", async () => {
      for (const name of ["copy", "booking", "request"]) {
        for (const id of [randomUUID(), "nonsense"]) expect((await site().get(`${area}/new?${name}=${id}`)).status, name).toBe(404);
      }
    });
  });

  it("shows on a booking what a coupon took off", async () => {
    const journey = startJourney(database.db);
    const checkout = await journey.acceptOffer(true);
    const path = `/staff/bookings/${checkout.id}`;
    expect((await site(both).get(path)).html).not.toContain("<dt>Discount</dt>");
    const { id, code } = await issue();
    await journey.ok("PUT", `/checkouts/${checkout.id}/coupon`, { code });
    const { html } = await site(["support-agent"]).get(path);
    expect(["Price", "Discount", "Total", "Coupon"].map((name) => fact(html, name))).toEqual(["AUD 734.81", "−AUD 20.00", "AUD 714.81", code]);
    expect(html).not.toContain(area);
    expect((await site(both).get(path)).html).toContain(`<a href="${area}/${id}">`);
  });
});
