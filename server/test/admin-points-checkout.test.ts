import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import type { Db } from "../src/lib/db.ts";
import { sweepRedemptions } from "../src/rewards/redemptions.ts";
import { testServices, useDatabase } from "./harness.ts";
import { cancelByHotel, emptyTables, giveUp, loseAnswer, type MemberOptions, Nuitee, type OpenMember, openWithPoints, setUpProgramme } from "./points-at-checkout.ts";

const origin = "https://admin.example.test";
const area = "/staff/rewards";
const manager = ["rewards-manager"];
const both = ["support-agent", "rewards-manager"];

describe("the staff pages about points at checkout", () => {
  const database = useDatabase();
  let nuitee: Nuitee;
  let now: Date;
  let logged: unknown[][];
  beforeEach(async () => {
    await database.db.run(`${emptyTables}; truncate auth."user" cascade`);
    await setUpProgramme(database.db);
    nuitee = new Nuitee();
    now = new Date("2027-01-01T02:00:00Z");
    logged = [];
    for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...line) => { logged.push(line); });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const { code } of await database.db.query<{ code: string }>("select voucher_code as code from rewards.redemptions")) expect(JSON.stringify(logged)).not.toContain(code);
  });

  const open = (options?: MemberOptions) => openWithPoints(database.db, nuitee, 2000, options);
  /** The staff site, with the suppliers of this member's journey. */
  const site = (roles: string[] = manager, { subject = "staff-1", member }: { subject?: string; member?: OpenMember } = {}) => {
    const app = createAdminApp({
      ...testServices(database.db), ...(member ? { suppliers: member.app.services.suppliers } : {}), rewardsEnabled: true, pointsAtCheckoutEnabled: true, now: () => now,
      authenticate: async () => ({ subject, email: "staff@example.com", roles }),
    }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), headers: response.headers, html: new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer()) });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}) => read(await app.request(origin + path, { method: "POST", body: new URLSearchParams(form), headers: { origin } })),
    };
  };
  const plain = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  const text = (html: string) => plain(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  const hidden = (page: string): Record<string, string> =>
    Object.fromEntries([...page.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map(([, name, value]) => [name!, plain(value!)]));
  const fact = (page: string, name: string) => {
    const found = new RegExp(`<dt>${name}</dt><dd>(.*?)</dd>`, "s").exec(page)?.[1];
    return found === undefined ? undefined : text(found);
  };
  const rows = (page: string, heading: string) => {
    expect(page).toContain(heading);
    const table = page.slice(page.indexOf(heading)).split("</table>")[0]!;
    return [...table.matchAll(/<tr>(<td.*?)<\/tr>/gs)].map(([, cells]) =>
      Object.fromEntries([...cells!.matchAll(/<td data-label="([^"]*)"><div>(.*?)<\/div><\/td>/gs)].map(([, name, value]) => [name!, text(value!)])));
  };
  const alert = (page: string) => text(/role="alert">(.*?)<\/p>/s.exec(page)?.[1] ?? "");
  const pointsUsed = '<h2 id="redemptions">Points used</h2>';
  const memberPath = ({ customerId }: OpenMember) => `${area}/members/${customerId}`;
  const settlePath = (member: OpenMember) => `${memberPath(member)}/redemptions/${member.redemptionId}/settle`;
  const codeUsed = async ({ redemptions }: OpenMember) => (await redemptions()).at(-1)!.voucher_code as string;
  const unknown = async () => {
    const member = await giveUp(await open());
    now = member.app.services.now();
    return member;
  };

  describe("the points used", () => {
    it("are on the booking's page and the member's, from held to returned", async () => {
      const member = await open();
      const code = await codeUsed(member);
      const pages = async () => [await site(both, { member }).get(`/staff/bookings/${member.checkout.id}`), await site(both, { member }).get(memberPath(member))].map(({ html }) => html);
      const states = async () => (await pages()).map((html) => rows(html, pointsUsed)[0]);
      for (const row of await states()) expect(row).toMatchObject({ "Points": "2,000", "AUD": "AUD 20.00", "State": "Held", "Points back": "–", "Voucher code": code, "Times": expect.stringMatching(/^Held [^,]+, [\d:]+ Sydney$/), "Settled": "–" });
      await member.complete();
      for (const row of await states()) expect(row).toMatchObject({ State: "Used", "Points back": "–" });
      expect((await states())[0]!.Times).toMatch(/^Held .* Sydney Used .* Sydney$/);
      await member.check({ status: "CANCELLED" });
      nuitee.isDown = true;
      await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 100, "staff-1");
      const back = (await member.redemptions()).at(-1)!.points_back;
      for (const row of await states()) expect(row).toMatchObject({ "State": "Returning", "Points back": String(back), "Times": expect.stringMatching(/Return started .* Sydney$/) });
      nuitee.isDown = false;
      await sweepRedemptions(member.app.services);
      for (const row of await states()) expect(row).toMatchObject({ "State": "Returned", "Points back": String(back), "Times": expect.stringMatching(/ Returned .* Sydney$/) });
      const [booking, memberPage] = await pages() as [string, string];
      expect([fact(booking, "Points used"), fact(booking, "Price")]).toEqual(["2,000 (−AUD 20.00)", expect.stringMatching(/^AUD /)]);
      expect(rows(memberPage, pointsUsed)[0]!.Booking).not.toBe("–");
      expect(memberPage).toContain(`<a href="/staff/bookings/${member.checkout.id}">`);
    });

    it("are named in the ledger, with their booking and its page for those who may open it", async () => {
      const member = await cancelByHotel(await open());
      await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 100, "staff-1");
      await sweepRedemptions(member.app.services);
      const entries = rows((await site(manager).get(memberPath(member))).html, '<h2 id="entries">');
      expect(entries.map(({ Kind, Details }) => [Kind, Details])).toEqual([["Returned", "Points at checkout, AUD 2.80"], ["Redeemed", "Points at checkout, AUD 20.00"], ["Reserved", "Points at checkout, AUD 20.00"], ["Adjusted", "Given"]]);
      for (const { Booking } of entries.slice(0, 3)) expect(Booking).toMatch(/[a-z]{3}/i);
      expect((await site(manager).get(memberPath(member))).html).not.toContain("/staff/bookings/");
      expect((await site(both).get(memberPath(member))).html).toContain(`<a href="/staff/bookings/${member.checkout.id}">`);
    });

    it("are beside what was paid by card, under the paid bookings", async () => {
      const member = await open();
      await member.complete();
      await database.db.run(`insert into rewards.awards (component_booking_id, customer_id, outcome, price, taxes, fees, coupon, points_value, paid, counted, points, created_at)
        values ($1, $2, 'NoRule', 734.81, 0, 0, 0, 20, 714.81, null, 0, now())`, [member.checkout.componentId, member.customerId]);
      const [row] = rows((await site().get(memberPath(member))).html, "<h2>Paid bookings</h2>");
      expect(row).toMatchObject({ "Price": "AUD 734.81", "Coupon": "AUD 0.00", "Paid with points": "AUD 20.00", "Paid": "AUD 714.81" });
      expect(fact((await site(both, { member }).get(`/staff/bookings/${member.checkout.id}`)).html, "Points used")).toBe("2,000 (−AUD 20.00)");
    });

    it("are not on the pages of what used none", async () => {
      const member = await open();
      await database.db.run("truncate rewards.redemptions cascade");
      expect((await site(both, { member }).get(`/staff/bookings/${member.checkout.id}`)).html).not.toContain("Points used</h2>");
      const { html } = await site().get(memberPath(member));
      expect(html).toContain("<p>No points used.</p>");
    });

    it("are counted on the dashboard while they are held or on their way back", async () => {
      const counted = async () => rows((await site().get(area)).html, "<h2>Points for bookings</h2>");
      expect(await counted()).toEqual([{ State: "Held", Bookings: "0", Points: "0", AUD: "AUD 0.00" }, { State: "Returning", Bookings: "0", Points: "0", AUD: "AUD 0.00" }]);
      await open();
      const member = await cancelByHotel(await open());
      nuitee.isDown = true;
      const settled = await settleBy(member, "500.5");
      expect(settled.status).toBe(303);
      expect(await counted()).toEqual([{ State: "Held", Bookings: "1", Points: "2,000", AUD: "AUD 20.00" }, { State: "Returning", Bookings: "1", Points: "500.5", AUD: "AUD 5.01" }]);
    });
  });

  const settleBy = async (member: OpenMember, points: string, { by = "staff-1", reason = "Hotel <b>" } = {}) => {
    const staff = site(manager, { subject: by, member });
    const form = hidden((await staff.get(settlePath(member))).html);
    const preview = await staff.post(`${settlePath(member)}/preview`, { ...form, points, reason });
    return { ...await staff.post(settlePath(member), hidden(preview.html)), preview: preview.html, form: { ...form, points, reason } };
  };

  describe("settling", () => {
    it("goes from the member's page to a preview, and is done once", async () => {
      const member = await unknown();
      const code = await codeUsed(member);
      const staff = site(manager, { member });
      expect((await staff.get(memberPath(member))).html).toContain(`<a class="button" href="${settlePath(member)}">Settle</a>`);
      expect((await site(both, { member }).get(`/staff/bookings/${member.checkout.id}`)).html).toContain(`href="${settlePath(member)}"`);
      expect((await site(["support-agent"], { member }).get(`/staff/bookings/${member.checkout.id}`)).html).not.toContain("/settle");
      const first = await staff.get(settlePath(member));
      const sent = { ...hidden(first.html), points: "750.5", reason: "Hotel <b>" };
      const { html } = await staff.post(`${settlePath(member)}/preview`, sent);
      const facts = {
        "Customer ID": member.customerId, "Booking ID": member.checkout.componentId, "Voucher code": code, "State": "Held", "Points used": "2,000 (AUD 20.00)", "Points back": "750.5 (AUD 7.51)",
        "Points kept": "1,249.5 (AUD 12.49)", "Available before": "3,000", "Available after": "3,750.5", "Voucher": "Switched off", "Reason": "Hotel <b>",
      };
      for (const [name, value] of Object.entries(facts)) expect(fact(html, name), name).toBe(value);
      expect(html).not.toContain("<b>");
      expect(await member.moved()).toHaveLength(1);
      const answers = await Promise.all([1, 2, 3].map(() => staff.post(settlePath(member), hidden(html))));
      for (const { status, location } of answers) expect([status, location]).toEqual([303, `${memberPath(member)}?done=settled`]);
      expect(await member.moved()).toEqual([["Reserved", -2000, 2000], ["Redeemed", 0, -2000], ["Returned", 750.5, 0]]);
      const after = (await staff.get(`${memberPath(member)}?done=settled`)).html;
      expect(after).toContain('role="status">The points are settled.');
      expect(rows(after, pointsUsed)[0]).toMatchObject({ "State": "Returned", "Points back": "750.5", "Settled": expect.stringMatching(/^staff-1, .* Sydney Hotel <b>$/) });
      expect(after).not.toContain("/settle");
      expect((await member.balance()).available).toBe(3750.5);
      expect(nuitee.vouchers).toMatchObject([{ status: "inactive" }]);
    });

    it("of none keeps the voucher, and shows that it was decided", async () => {
      const member = await cancelByHotel(await open());
      const { status, preview } = await settleBy(member, "0");
      expect([status, fact(preview, "Voucher"), fact(preview, "Points back")]).toEqual([303, "Unchanged", "0 (AUD 0.00)"]);
      expect(rows((await site().get(memberPath(member))).html, pointsUsed)[0]).toMatchObject({ "State": "Used", "Points back": "0", "Settled": expect.stringContaining("staff-1") });
    });

    it("refuses what was typed wrong, and keeps it", async () => {
      const member = await unknown();
      const staff = site(manager, { member });
      const form = hidden((await staff.get(settlePath(member))).html);
      for (const points of ["", "-1", "2001", "1.0001", "1e2", "abc", "1,000"]) {
        for (const path of [`${settlePath(member)}/preview`, settlePath(member)]) {
          const { status, html } = await staff.post(path, { ...form, points, reason: "Test" });
          expect([status, alert(html), html.includes(`value="${points}"`)], `${path} ${points}`).toEqual([400, "Enter the points that go back, from 0 to those used.", true]);
        }
      }
      expect(alert((await staff.post(`${settlePath(member)}/preview`, { ...form, points: "1", reason: " " })).html)).toBe("Enter the reason.");
      expect(await member.moved()).toHaveLength(1);
    });

    it("goes back to the member's page when there is nothing to settle, or it has changed", async () => {
      const standing = await open();
      const paying = await site(manager, { member: standing }).get(settlePath(standing));
      expect([paying.status, alert(paying.html)]).toEqual([409, "The payment or booking is still under way."]);
      const waiting = await loseAnswer(await open());
      expect(alert((await site(manager, { member: waiting }).get(settlePath(waiting))).html)).toBe("Close the booking's problem case first.");
      const member = await cancelByHotel(await open());
      const staff = site(manager, { member });
      const stale = hidden((await staff.post(`${settlePath(member)}/preview`, { ...hidden((await staff.get(settlePath(member))).html), points: "5", reason: "Test" })).html);
      await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 100, "staff-1");
      for (const path of [settlePath(member), `${settlePath(member)}/preview`]) {
        const { status, html } = await staff.post(path, stale);
        expect([status, alert(html)]).toEqual([409, "Nothing is left to settle here."]);
        expect(html).toContain(pointsUsed);
      }
      const other = await unknown();
      const changed = await site(manager, { member: other }).post(`${settlePath(other)}/preview`, { ...hidden((await site(manager, { member: other }).get(settlePath(other))).html), mark: "x", points: "5", reason: "Test" });
      expect([changed.status, alert(changed.html)]).toEqual([409, "The booking has changed. Check it before you go on."]);
      expect((await settleBy(other, "1")).status).toBe(303);
      const second = await site(manager, { subject: "staff-2", member: other }).get(settlePath(other));
      expect([second.status, alert(second.html)]).toEqual([409, "These points were already settled."]);
    });

    it("answers a form that was used, sent again with other values", async () => {
      const member = await unknown();
      const { form } = await settleBy(member, "5");
      for (const path of [settlePath(member), `${settlePath(member)}/preview`]) {
        const again = await site(manager, { member }).post(path, { ...form, points: "6" });
        expect([again.status, alert(again.html)], path).toEqual([409, "This form was already saved. Open a new one for another change."]);
      }
      expect(await member.moved()).toHaveLength(3);
    });

    it("is not for one's own points, for other roles, or under another member", async () => {
      const member = await unknown();
      const own = await site(manager, { subject: member.app.subject, member }).get(settlePath(member));
      expect([own.status, alert(own.html)]).toEqual([409, "You cannot adjust your own points."]);
      for (const roles of [["support-agent"], ["payout-officer"], ["legal-hold-officer"], []]) {
        expect((await site(roles, { member }).get(settlePath(member))).status).toBe(403);
        for (const step of ["", "/preview", "/form"]) expect((await site(roles, { member }).post(settlePath(member) + step, { formId: randomUUID(), points: "1", reason: "x" })).status).toBe(403);
      }
      const other = await open();
      for (const path of [`${memberPath(other)}/redemptions/${member.redemptionId}/settle`, `${memberPath(member)}/redemptions/${randomUUID()}/settle`, `${memberPath(member)}/redemptions/x/settle`]) {
        expect((await site().get(path)).status, path).toBe(404);
        expect((await site().post(path, { formId: randomUUID(), points: "1", reason: "x" })).status, path).toBe(404);
      }
      expect(await member.moved()).toHaveLength(1);
    });
  });

  interface Copy { heldAt: string; status?: string; refund?: number | null; currency?: string; amount?: number; reference?: string }
  /** More bookings like this one, straight into the tables, whose triggers would want a journey for each. */
  const copy = (member: OpenMember, copies: Copy[]) => database.db.transaction(async (tx: Db) => {
    await tx.run("set local session_replication_role = replica");
    for (const [index, { heldAt, status = "Confirmed", refund, currency = "AUD", amount = 20, reference = `ref-${index}` }] of copies.entries()) {
      const [checkoutId, componentId] = [randomUUID(), randomUUID()];
      const again = (table: string, where: string, change: object) => tx.run(
        `insert into ${table} select (jsonb_populate_record(t, $2::jsonb)).* from ${table} t where t.${where} = $1`,
        [where === "id" ? table.includes("component") ? member.checkout.componentId : table.includes("redemptions") ? member.redemptionId : member.checkout.id : member.checkout.id, JSON.stringify(change)]);
      await again("booking.checkout_sessions", "id", { id: checkoutId });
      await again("booking.checkout_revisions", "checkout_session_id", { id: randomUUID(), checkout_session_id: checkoutId, number: 1, total: 100 });
      await again("booking.component_bookings", "id", { id: componentId, checkout_session_id: checkoutId, status, provider_booking_reference: reference });
      await again("rewards.redemptions", "id", {
        id: randomUUID(), checkout_session_id: checkoutId, component_booking_id: componentId, revision: 1, status: "Taken", points: amount * 100, amount, voucher_code: `copy-${index}-${randomUUID().slice(0, 8)}`, created_at: heldAt,
        // Known much later, which changes no month.
        taken_at: new Date(Date.parse(heldAt) + 40 * 24 * 60 * 60_000),
      });
      if (refund !== undefined) {
        await tx.run("insert into booking.refunds (id, checkout_session_id, component_booking_id, amount, currency, is_estimate, created_at) values (gen_random_uuid(), $1, $2, $3, $4, false, now())",
          [checkoutId, componentId, refund, currency]);
      }
    }
  });
  /** One whose only revision can be copied, and which is in no report itself. */
  const pattern = async () => {
    const member = await open();
    await database.db.run("delete from booking.checkout_revisions where checkout_session_id = $1 and number > 1", [member.checkout.id]);
    return member;
  };
  const report = `${area}/report`;
  /** The lines of a CSV file, without the mark at its start. */
  const csv = (body: string) => {
    expect(body.startsWith("\ufeff")).toBe(true);
    expect(body.endsWith("\r\n")).toBe(true);
    return body.slice(1, -2).split("\r\n");
  };
  const noEsims = { "Points for eSIMs": "0", "AUD for eSIMs": "AUD 0.00", "eSIM points returned": "0", "AUD of eSIM points returned": "AUD 0.00" };
  const zero = { Bookings: "0", Points: "0", AUD: "AUD 0.00", "Cancelled in full": "0", "AUD cancelled in full": "AUD 0.00", ...noEsims };

  describe("the monthly report", () => {
    it("is empty before any voucher was used", async () => {
      await open();
      const { status, html } = await site().get(report);
      expect([status, html.includes("No points were used yet."), html.includes("<table>")]).toEqual([200, true, false]);
      expect(csv((await site().get(`${report}/download`)).html)).toEqual(["Month (Sydney),Bookings,Points,AUD,Cancelled in full,AUD cancelled in full,Points for eSIMs,AUD for eSIMs,eSIM points returned,AUD of eSIM points returned"]);
    });

    it("counts the vouchers by month in Sydney, with daylight saving, and shows empty months", async () => {
      now = new Date("2027-10-15T00:00:00Z");
      await copy(await pattern(), [
        // Summer time, 11 hours ahead, until 4 April.
        { heldAt: "2027-03-31T12:59:59Z" }, { heldAt: "2027-03-31T13:00:00Z", amount: 30 },
        // Standard time, 10 hours ahead, until 3 October.
        { heldAt: "2027-04-30T13:59:59Z", amount: 40 }, { heldAt: "2027-04-30T14:00:00Z" },
        { heldAt: "2027-09-30T13:59:59Z" }, { heldAt: "2027-09-30T14:00:00Z", amount: 50 },
      ]);
      const { html } = await site().get(report);
      const of = (Month: string, Bookings: string, Points: string, AUD: string) => ({ ...zero, "Month (Sydney)": Month, Bookings, Points, AUD });
      expect(rows(html, "<table>")).toEqual([
        of("October 2027", "1", "5,000", "AUD 50.00"), of("September 2027", "1", "2,000", "AUD 20.00"), of("August 2027", "0", "0", "AUD 0.00"), of("July 2027", "0", "0", "AUD 0.00"),
        of("June 2027", "0", "0", "AUD 0.00"), of("May 2027", "1", "2,000", "AUD 20.00"), of("April 2027", "2", "7,000", "AUD 70.00"), of("March 2027", "1", "2,000", "AUD 20.00"),
      ]);
      const dates = async (month: string) => rows((await site().get(`${report}/${month}`)).html, "<table>").map((row) => row["Date (Sydney)"]);
      expect([await dates("2027-03"), await dates("2027-04"), await dates("2027-05"), await dates("2027-09"), await dates("2027-10")])
        .toEqual([["31 Mar 2027"], ["30 Apr 2027", "1 Apr 2027"], ["1 May 2027"], ["30 Sep 2027"], ["1 Oct 2027"]]);
      const empty = await site().get(`${report}/2027-07`);
      expect([empty.status, empty.html.includes("No points were used in this month."), empty.html.includes("<table>")]).toEqual([200, true, false]);
      expect(csv((await site().get(`${report}/download`)).html).slice(0, 4)).toEqual(["Month (Sydney),Bookings,Points,AUD,Cancelled in full,AUD cancelled in full,Points for eSIMs,AUD for eSIMs,eSIM points returned,AUD of eSIM points returned", "2027-10,1,5000,50.00,0,0.00,0,0.00,0,0.00", "2027-09,1,2000,20.00,0,0.00,0,0.00,0,0.00", "2027-08,0,0,0.00,0,0.00,0,0.00,0,0.00"]);
    });

    it("says what became of each booking, and counts those that were refunded in full", async () => {
      now = new Date("2027-05-20T00:00:00Z");
      const at = (minute: number) => `2027-05-02T00:${String(minute).padStart(2, "0")}:00Z`;
      await copy(await pattern(), [
        { heldAt: at(9), reference: "nuitee-1" }, { heldAt: at(8), status: "Cancelled", refund: 100, amount: 30 }, { heldAt: at(7), status: "Cancelled", refund: 99.99 }, { heldAt: at(6), status: "Cancelled", refund: 0 },
        { heldAt: at(5), status: "Cancelled", refund: null }, { heldAt: at(4), status: "Cancelled", refund: 100, currency: "USD" }, { heldAt: at(3), status: "RequiresSupport" },
        { heldAt: at(2), status: "Failed", refund: 100, amount: 40 },
      ]);
      const { html } = await site().get(`${report}/2027-05`);
      const found = rows(html, "<table>");
      expect(found.map(({ State }) => State)).toEqual(["Booked", "Cancelled in full", "Cancelled in part", "Cancelled without refund", "Refund undecided", "Refund undecided", "Outcome unknown", "Cancelled in full"]);
      expect(found[0]).toEqual({
        "Date (Sydney)": "2 May 2027", "Booking ID": expect.stringMatching(/^[0-9a-f-]{36}$/), "Nuitée booking ID": "nuitee-1", "Voucher code": expect.stringMatching(/^copy-0-/), "Points": "2,000", "AUD": "AUD 20.00", "State": "Booked",
      });
      expect(["Bookings", "Points", "AUD", "Cancelled in full", "AUD cancelled in full"].map((name) => fact(html, name))).toEqual(["8", "19,000", "AUD 190.00", "2", "AUD 70.00"]);
      expect(rows((await site().get(report)).html, "<table>")[0]).toEqual({ "Month (Sydney)": "May 2027", "Bookings": "8", "Points": "19,000", "AUD": "AUD 190.00", "Cancelled in full": "2", "AUD cancelled in full": "AUD 70.00", ...noEsims });
      const file = await site().get(`${report}/2027-05/download`);
      const lines = csv(file.html);
      expect(lines[0]).toBe("Date (Sydney),Booking ID,Nuitée booking ID,Voucher code,Points,AUD,State");
      expect(lines[1]).toBe(`2027-05-02,${found[0]!["Booking ID"]},nuitee-1,${found[0]!["Voucher code"]},2000,20.00,Booked`);
      expect(lines).toHaveLength(9);
      expect(["content-type", "content-disposition", "cache-control", "x-content-type-options", "content-security-policy"].map((name) => file.headers.get(name))).toEqual([
        "text/csv; charset=utf-8", 'attachment; filename="points-at-checkout-2027-05.csv"', "private, no-store", "nosniff", "default-src 'none'; sandbox"]);
    });

    it("counts what was settled in the month in which the points were held, and says so", async () => {
      const lines = async (month: string) => rows((await site().get(`${report}/${month}`)).html, "<table>").map((row) => [row["Date (Sydney)"], row.State]);
      const member = await loseAnswer(await open());
      member.app.advance(40 * 24 * 60);
      await member.closeCases();
      const cancelled = await cancelByHotel(await open());
      cancelled.app.advance(40 * 24 * 60);
      now = member.app.services.now();
      const heldOn = (await member.redemptions())[0]!.created_at.toISOString().slice(0, 7);
      for (const [settled, points] of [[member, "0"], [cancelled, "5"]] as const) expect((await settleBy(settled, points)).status).toBe(303);
      expect((await lines(heldOn)).map(([, state]) => state).toSorted()).toEqual(["Cancelled, points settled", "Outcome unknown, points settled"]);
      expect((await site().get(`${report}/${now.toISOString().slice(0, 7)}`)).html).toContain("No points were used in this month.");
      // Once the refund is known, that says more.
      await payRefund(cancelled.app.services, cancelled.checkout.id, cancelled.checkout.componentId, 714.81, "staff-1");
      expect((await lines(heldOn)).map(([, state]) => state).toSorted()).toEqual(["Cancelled in full", "Outcome unknown, points settled"]);
    });

    it("has a booking that stands although its points went back, also when it is cancelled later", async () => {
      const member = await open();
      member.app.supplier.answer("POST /v3.0/rates/book", async () => {
        const { data } = await nuitee.book(member.app.supplier).json() as { data: { bookingId: string } };
        member.app.supplier.fail(`GET /v3.0/bookings/${data.bookingId}`);
        return Response.json({ data: { ...data, status: "PENDING" } });
      });
      await member.complete();
      member.app.advance((Date.parse("2027-02-20") - member.app.services.now().getTime()) / 60_000);
      for (let look = 0; look < 8; look++) {
        member.app.advance(24 * 60);
        await checkBookings(member.app.services);
      }
      await member.closeCases();
      now = member.app.services.now();
      expect((await settleBy(member, "2000")).status).toBe(303);
      const all = async () => csv((await site().get(`${report}/download`)).html).slice(1).filter((line) => !line.includes(",0,0,"));
      expect(await all()).toEqual([]);
      const month = (await member.redemptions())[0]!.created_at.toISOString().slice(0, 7);
      const state = async () => rows((await site().get(`${report}/${month}`)).html, "<table>").map(({ State }) => State);
      await member.check({ status: "CONFIRMED" });
      expect(await all()).toEqual([`${month},1,2000,20.00,0,0.00,0,0.00,0,0.00`]);
      expect(await state()).toEqual(["Booked, points returned"]);
      // The voucher of an earlier payment, which was switched off, is not in it.
      await database.db.transaction(async (tx) => {
        await tx.run("set local session_replication_role = replica");
        await tx.run(`insert into rewards.redemptions select (jsonb_populate_record(d, jsonb_build_object('id', gen_random_uuid(), 'voucher_code', 'earlier', 'supplier_voucher_id', 1, 'created_at', d.created_at - interval '1 minute'))).*
          from rewards.redemptions d`);
      });
      expect(await state()).toEqual(["Booked, points returned"]);
      await member.check({ status: "CANCELLED" });
      expect(await state()).toEqual(["Cancelled, points settled"]);
      await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 714.81, "staff-1");
      expect([await state(), await all()]).toEqual([["Cancelled in full"], [`${month},1,2000,20.00,1,20.00,0,0.00,0,0.00`]]);
    });

    it("says so when a booking stands again after its points went back", async () => {
      const member = await cancelByHotel(await open());
      await payRefund(member.app.services, member.checkout.id, member.checkout.componentId, 714.81, "staff-1");
      await sweepRedemptions(member.app.services);
      now = member.app.services.now();
      const again = (await loadCheckout(database.db, member.checkout.id))!;
      again.components[0]!.status = "Confirmed";
      await saveCheckout(database.db, again);
      const month = (await member.redemptions())[0]!.created_at.toISOString().slice(0, 7);
      const [row] = rows((await site().get(`${report}/${month}`)).html, "<table>");
      expect(row!.State).toBe("Booked, points returned");
    });

    it("keeps to our own records, and asks Nuitée nothing", async () => {
      const member = await open();
      await member.complete();
      const [{ taken_at: takenAt }] = await member.redemptions() as [{ taken_at: Date }];
      now = takenAt;
      const asked = member.app.supplier.calls.length;
      const [month] = csv((await site(manager, { member }).get(`${report}/download`)).html).slice(1);
      const detail = csv((await site(manager, { member }).get(`${report}/${month!.slice(0, 7)}/download`)).html);
      expect([month!.slice(7), detail.length]).toEqual([",1,2000,20.00,0,0.00,0,0.00,0,0.00", 2]);
      expect(detail[1]).toContain(`,${member.checkout.componentId},hotel-booking-1,${await codeUsed(member)},2000,20.00,Booked`);
      expect(member.app.supplier.calls.length).toBe(asked);
    });

    it("has pages of 50, and files with everything", async () => {
      now = new Date("2031-06-15T00:00:00Z");
      await copy(await pattern(), Array.from({ length: 53 }, (_, index) => ({ heldAt: `2027-01-10T00:${String(index).padStart(2, "0")}:00Z`, reference: `ref-${index}` })));
      const references = async (page: string) => rows((await site().get(`${report}/2027-01${page}`)).html, "<table>").map((row) => row["Nuitée booking ID"]);
      const [first, second] = [await references(""), await references("?page=2")];
      expect([first.length, first[0], second]).toEqual([50, "ref-52", ["ref-2", "ref-1", "ref-0"]]);
      const page = (await site().get(`${report}/2027-01`)).html;
      expect([page.includes(`href="${report}/2027-01?page=2"`), fact(page, "Bookings")]).toEqual([true, "53"]);
      expect(csv((await site().get(`${report}/2027-01/download`)).html)).toHaveLength(54);
      const months = rows((await site().get(report)).html, "<table>");
      const earliest = rows((await site().get(`${report}?page=2`)).html, "<table>");
      expect([months.length, months[0]!["Month (Sydney)"], earliest.at(-1)!["Month (Sydney)"], earliest.length]).toEqual([50, "June 2031", "January 2027", 4]);
      expect(csv((await site().get(`${report}/download`)).html)).toHaveLength(55);
    });

    it("quotes what would break its file, and lets nothing run as a formula", async () => {
      now = new Date("2027-05-20T00:00:00Z");
      const odd = ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx", 'a"b', "a,b", "a\nb", '=HYPERLINK("x","y")', "a=1", "é"];
      await copy(await pattern(), odd.map((reference, index) => ({ heldAt: `2027-05-02T00:${59 - index}:00Z`, reference })));
      const { html } = await site().get(`${report}/2027-05/download`);
      const cells = [...html.matchAll(/^2027-05-02,[0-9a-f-]{36},(.*?),copy-/gms)].map(([, cell]) => cell);
      expect(cells).toEqual(["'=1+1", "'+1", "'-1", "'@SUM(A1)", "'\tx", "\"'\rx\"", '"a""b"', '"a,b"', '"a\nb"', `"'=HYPERLINK(""x"",""y"")"`, "a=1", "é"]);
    });

    it("names no customer", async () => {
      const member = await open();
      await database.db.run(`insert into auth."user" (id, name, email, "emailVerified", roles) values ($1, 'Ada Secret', 'ada@secret.example', true, '')`, [member.app.subject]);
      await member.complete();
      now = (await member.redemptions()).at(-1)!.taken_at;
      const month = csv((await site().get(`${report}/download`)).html)[1]!.slice(0, 7);
      for (const path of ["", "/download", `/${month}`, `/${month}/download`]) {
        const { html } = await site(both).get(report + path);
        for (const secret of ["Ada", "ada@", member.customerId, ...(await database.db.query<{ name: string }>("select family_name as name from booking.traveller_snapshots")).map(({ name }) => name)]) expect(html, path).not.toContain(secret);
      }
      expect((await site(both).get(`${report}/${month}`)).html).toContain(`<a href="/staff/bookings/${member.checkout.id}">`);
      expect((await site().get(`${report}/${month}`)).html).not.toContain("/staff/bookings/");
    });

    it("is for rewards managers, and only for real months", async () => {
      const paths = ["", "/download", "/2027-01", "/2027-01/download"].map((path) => report + path);
      for (const path of paths) {
        for (const roles of [["support-agent"], ["payout-officer"], ["legal-hold-officer"], []]) expect((await site(roles).get(path)).status, path).toBe(403);
        expect((await site().get(path)).status, path).toBe(200);
      }
      for (const month of ["2027-13", "2027-00", "2027-1", "1999-01", "x"]) for (const end of ["", "/download"]) expect((await site().get(`${report}/${month}${end}`)).status, month).toBe(404);
      expect((await site().get(`${report}?page=0`)).status).toBe(404);
      expect((await site().get(area)).html).toContain(`<a href="${report}">Report</a>`);
      expect((await site().get(report)).html).toContain(`<a href="${report}" aria-current="page">Report</a>`);
    });
  });
});
