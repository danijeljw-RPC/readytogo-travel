import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { time } from "../src/admin/layout.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { renderText } from "../src/email/layout.ts";
import type { Db } from "../src/lib/db.ts";
import { runJobs } from "../src/jobs.ts";
import type { StaffAlert } from "../src/support/alerts.ts";
import { askCancellation } from "../src/booking/cancellations.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { recordCancellation } from "../src/booking/checkout.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { followUpCancellations } from "../src/booking/unfinished-cancellations.ts";
import { createAccount, mailbox } from "./accounts.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

vi.spyOn(console, "warn").mockImplementation(() => {});
const logged = vi.spyOn(console, "info").mockImplementation(() => {});

const flightRoute = "/v3.0/flights/bookings/flight-booking-1";
const hotelRoute = "/v3.0/bookings/hotel-booking-1";
const origin = "https://admin.example.test";
const [minute, hour] = [1, 60];
const requested = "We are cancelling your booking";

describe("a cancellation the supplier has not finished", () => {
  const database = useDatabase();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let accounts = 0;
  beforeEach(async () => {
    errors.mockClear();
    logged.mockClear();
    await database.db.run(`truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.operational_cases, booking.problem_case_events,
      booking.booking_versions, booking.notification_outbox, booking.idempotency_records cascade`);
  });

  /** A flight or a stay that is paid and confirmed, for a customer with a real address, and the jobs that run each minute. */
  const booked = async (product: "Flight" | "Hotel" = "Flight") => {
    const isHotel = product === "Hotel";
    const app = startJourney(database.db, { subject: await createAccount(database, `traveller${++accounts}@b.co`, "a long enough password") });
    const { data: [{ booking }] } = JSON.parse(recording("flight-booking"));
    const { data: stay } = JSON.parse(recording("hotel-booking"));
    const answer = (status: string, change: object = {}) => {
      if (isHotel) app.supplier.reply(`GET ${hotelRoute}`, { data: { ...stay, status, ...change } });
      else app.supplier.reply(`GET ${flightRoute}`, { data: [{ booking: { ...booking, status, ...change } }] });
    };
    app.supplier.reply("POST /v3.0/flights/bookings/", { data: [{ booking: { ...booking, status: "CONFIRMED" } }] });
    app.supplier.reply(`GET ${flightRoute}/cancellations`, {
      data: [{ confidence: "confirmed", refund: { display: { amount: 90.8, currency: "AUD" } }, penalty: { display: { amount: 28.56, currency: "AUD" } } }],
    });
    app.supplier.reply(`POST ${flightRoute}/cancellations`, { data: [{}] });
    app.supplier.reply(`PUT ${hotelRoute}`, { data: { bookingId: "hotel-booking-1", status: "PENDING" } });
    answer("CONFIRMED");
    const checkout = await app.acceptOffer(isHotel);
    await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
    const mail = mailbox();
    const alerts: StaffAlert[] = [];
    const jobs = async (minutes = minute) => {
      app.advance(minutes);
      await runJobs({
        ...testServices(database.db), ...app.services, sendCustomerMessage: customerMessageSender(mail.sendEmail, database.db),
        sendAlert: async (alert) => { alerts.push(alert); return { sent: true, reference: "m" }; },
      });
    };
    await jobs();
    expect(mail.emails.map(({ subject }) => subject)).toEqual(["Your booking is confirmed"]);
    mail.emails.length = 0;
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`;
    return {
      app, checkout, mail, alerts, jobs, answer,
      ask: () => app.send("POST", path, { acceptedRefundAmount: isHotel ? 0 : 90.8 }),
      /** Everything about time in these tests counts from when the supplier accepted. */
      goTo: (at: string) => jobs((Date.parse(at) - app.services.now().getTime()) / 60_000),
      subjects: () => mail.emails.map(({ subject }) => subject),
      text: () => renderText(mail.emails.at(-1)!),
      component: async () => (await app.get(checkout)).components[0],
    };
  };
  type Booking = Awaited<ReturnType<typeof booked>>;
  const accepted = async (product: "Flight" | "Hotel" = "Flight") => {
    const booking = await booked(product);
    expect((await booking.ask()).status).toBe(202);
    await booking.jobs();
    expect(booking.subjects()).toEqual([requested]);
    booking.mail.emails.length = 0;
    return booking;
  };
  /** Asked on the connection that holds the lock, because the others may all be in use. */
  const waitingOnLocks = (tx: Db, count: number) => vi.waitFor(async () => {
    await tx.run("select pg_stat_clear_snapshot()");
    expect(await tx.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).toHaveLength(count);
  });
  const requestOf = async ({ componentId }: JourneyCheckout) => (await database.db.one<{ request: Record<string, unknown> | null }>(
    "select cancellation_request as request from booking.component_bookings where id = $1", [componentId]))!.request;

  describe("accepted by the airline", () => {
    it.each(["times out", "is refused"])("counts when the booking's read afterwards %s", async (how) => {
      const booking = await booked();
      if (how === "times out") booking.app.supplier.fail(`GET ${flightRoute}`);
      else booking.app.supplier.reply(`GET ${flightRoute}`, { error: { code: 400, description: "no" } }, 400);
      expect(await booking.ask()).toMatchObject({ status: 202, body: { components: [{ status: "Confirmed" }] } });
      expect(await requestOf(booking.checkout)).toMatchObject({ acceptedAt: booking.app.services.now().toISOString(), refundAmount: 90.8 });
      booking.answer("CONFIRMED");
      await booking.jobs();
      expect(booking.subjects()).toEqual([requested]);
      booking.answer("CANCELLED");
      await booking.jobs(25 * hour);
      expect(booking.subjects()).toEqual([requested, "Your booking is cancelled"]);
    });

    it.each(["fails", "is refused"])("does not count when sending it %s", async (how) => {
      const booking = await booked();
      if (how === "fails") booking.app.supplier.fail(`POST ${flightRoute}/cancellations`);
      else booking.app.supplier.reply(`POST ${flightRoute}/cancellations`, { error: { code: 400, description: "no" } }, 400);
      expect((await booking.ask()).status).toBe(502);
      const request = await requestOf(booking.checkout);
      if (how === "fails") expect(request).toMatchObject({ acceptedAt: null });
      else expect(request).toBeNull();
      await booking.jobs();
      expect(booking.subjects()).toEqual([]);
    });
  });

  const cases = () => database.db.query<{ id: string; componentId: string; category: string; reason: string; createdAt: Date; resolvedAt: Date | null }>(
    `select id, component_booking_id as "componentId", category, reason, created_at as "createdAt", resolved_at as "resolvedAt" from booking.operational_cases order by created_at, id`);
  const site = (roles = ["support-agent"], { app: { services } }: Pick<Booking, "app">) => {
    const app = createAdminApp({ ...testServices(database.db), ...services, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles }) }, {} as StaffSignIn);
    const read = async (response: Response) => ({ status: response.status, location: response.headers.get("location"), html: await response.text() });
    return {
      get: async (path: string) => read(await app.request(origin + path)),
      post: async (path: string, form: Record<string, string> = {}) => read(await app.request(origin + path, { method: "POST", body: new URLSearchParams(form), headers: { origin } })),
    };
  };

  describe("a problem case", () => {
    const flightLeaves = "2027-02-11T21:45:00+11:00";
    const dayBefore = (at: string, minutes = 0) => new Date(Date.parse(at) - 24 * 3_600_000 + minutes * 60_000).toISOString();

    it("opens once, 48 hours after the airline accepted, and names itself in plain words", async () => {
      const booking = await accepted();
      const { componentId } = booking.checkout;
      await booking.jobs(48 * hour - 2);
      expect(await cases()).toEqual([]);
      booking.alerts.length = 0;
      await booking.jobs();
      expect(await cases()).toEqual([
        { id: expect.any(String), componentId, category: "Cancellation", reason: "cancellation_not_finished", createdAt: booking.app.services.now(), resolvedAt: null }]);
      expect(booking.alerts).toEqual([{ requests: [], problems: [{ reason: "cancellation_not_finished", count: 1 }] }]);
      expect((await booking.component()).status).toBe("Confirmed");
      const { html } = await site(undefined, booking).get("/staff/problem-cases");
      expect(html).toMatch(/Cancellation not finished<\/a>[\s\S]*Cancellation</);

      await booking.jobs();
      await site(undefined, booking).post(`/staff/problem-cases/${(await cases())[0]!.id}/resolve`, { note: "Asked them" });
      for (const minutes of [minute, 49 * hour]) await booking.jobs(minutes);
      expect(await cases()).toMatchObject([{ resolvedAt: expect.any(Date) }]);
    });

    it.each([["Flight", flightLeaves], ["Hotel", "2027-02-11T09:00:00+11:00"]] as const)("opens a day before the trip when that comes first: %s", async (product, starts) => {
      const booking = await booked(product);
      await booking.goTo(dayBefore(starts, -30 * hour));
      expect((await booking.ask()).status).toBe(202);
      await booking.goTo(dayBefore(starts, -1));
      expect(await cases()).toEqual([]);
      await booking.goTo(dayBefore(starts));
      expect(await cases()).toHaveLength(1);
    });

    it("opens in the next run when the trip is less than a day away", async () => {
      const booking = await booked();
      await booking.goTo(dayBefore(flightLeaves, 5 * hour));
      await booking.ask();
      await booking.jobs();
      expect(await cases()).toHaveLength(1);
    });

    it("follows a flight that was moved", async () => {
      const booking = await accepted();
      booking.answer("CONFIRMED", { journey: { segments: [{ originCode: "SYD", destinationCode: "AVV", departureTime: "2026-12-30T10:00:00", arrivalTime: "2026-12-30T11:30:00",
        carrier: { marketingCode: "JQ", marketingName: "Jetstar Airways", operatingCode: "JQ" }, flight: { marketingNumber: "613" } }] } });
      await booking.jobs(25 * hour);
      expect(await cases()).toHaveLength(1);
    });

    it.each([["as it was booked", true, 1], ["not known", false, 0]])("goes by a trip that no check has described: %s", async (_, isKept, count) => {
      const booking = await booked();
      await booking.goTo(dayBefore(flightLeaves, -1));
      await booking.ask();
      await database.db.run("truncate booking.booking_versions cascade");
      if (!isKept) await database.db.run("update booking.checkout_revision_components set facts = null");
      booking.app.supplier.fail(`GET ${flightRoute}`);
      await booking.jobs();
      expect(await cases()).toHaveLength(count);
      await booking.jobs(48 * hour);
      expect(await cases()).toHaveLength(1);
    });

    it("does not open for one that was finished, or never accepted", async () => {
      const finished = await accepted();
      finished.answer("CANCELLED");
      await finished.jobs(49 * hour);
      expect((await finished.component()).status).toBe("Cancelled");
      expect(await cases()).toEqual([]);
      await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.booking_versions cascade");
      const lost = await booked();
      lost.app.supplier.fail(`POST ${flightRoute}/cancellations`);
      await lost.ask();
      await lost.jobs(49 * hour);
      expect(await cases()).toEqual([]);
    });

    it("opens once when runs overlap", async () => {
      const booking = await accepted();
      const { componentId } = booking.checkout;
      booking.app.advance(48 * hour);
      // Neither goes on before both have taken the booking.
      let isTaken = () => {};
      let runs = 0;
      const both = new Promise<void>((resolve) => { isTaken = resolve; });
      const { db } = database;
      const transaction: Db["transaction"] = async (work) => {
        if (++runs === 2) isTaken();
        await both;
        return db.transaction(work);
      };
      await Promise.all([1, 2].map(() => followUpCancellations({ now: booking.app.services.now, db: { ...db, transaction } })));
      expect(runs).toBe(2);
      expect(await cases()).toMatchObject([{ componentId }]);
      expect(errors).not.toHaveBeenCalled();
    });

    it("opens for the others when 50 bookings always fail", async () => {
      const booking = await accepted();
      const { id, componentId } = booking.checkout;
      // Copies of one booking, each with its own ID.
      await database.db.run(`insert into booking.component_bookings
          (id, product, offer_id, provider_binding, status, created_at, updated_at, checkout_session_id, cancellation_request)
        select gen_random_uuid(), product, offer_id || n, provider_binding, status, created_at, updated_at, checkout_session_id, cancellation_request
          from booking.component_bookings, generate_series(1, 50) n where id = $1`, [componentId]);
      await database.db.run("create function fail_case() returns trigger language plpgsql as $$ begin raise exception 'customer %', new.component_booking_id; end; $$");
      await database.db.run(`create trigger broken before insert on booking.operational_cases for each row when (new.component_booking_id <> '${componentId}') execute function fail_case()`);
      try {
        for (const minutes of [48 * hour, minute]) await booking.jobs(minutes);
      } finally {
        await database.db.run("drop trigger broken on booking.operational_cases");
        await database.db.run("drop function fail_case()");
      }
      expect(await cases()).toMatchObject([{ componentId }]);
      const failures = errors.mock.calls.map(([line]) => JSON.parse(line as string));
      expect(failures.length).toBeGreaterThanOrEqual(50);
      expect(failures[0]).toEqual({ message: "unfinished cancellation could not be followed up", componentId: expect.any(String), error: "error", code: "P0001" });
      expect((await booking.app.ok("GET", `/checkouts/${id}`)).status).toBe("Completed");
    });
  });

  describe("declined by the supplier", () => {
    const reason = "They called: no seats can be given back";
    const declined = "Your booking was not cancelled";
    const pathOf = ({ id, componentId }: JourneyCheckout) => `/staff/bookings/${id}/cancellations/${componentId}`;
    /** The form as a browser sends it, with what it was opened with. */
    const openForm = async (booking: Booking) => {
      const { status, html } = await site(undefined, booking).get(pathOf(booking.checkout));
      expect(status).toBe(200);
      return { request: /name="request" value="(\w+)"/.exec(html)![1]!, reason };
    };
    const confirm = (booking: Booking, form: Record<string, string>) => site(undefined, booking).post(pathOf(booking.checkout), form);
    const decline = async (booking: Booking) => expect((await confirm(booking, await openForm(booking))).location).toBe(`/staff/bookings/${booking.checkout.id}?done=cancellation-declined`);
    const events = () => database.db.query<{ action: string; actor: string; note: string }>("select action, actor_subject as actor, note from booking.problem_case_events order by created_at, id");
    /** Changes the booking while the supplier is still answering the customer. */
    const whileAsking = (booking: Booking, then: () => Promise<unknown>, answer: () => Response) => booking.app.supplier.answer(`POST ${flightRoute}/cancellations`, async () => {
      await then();
      return answer();
    });

    it("is recorded with who, when, why and what was asked, and the booking is as it was before", async () => {
      const booking = await booked();
      const before = await booking.component();
      const askedAt = time(booking.app.services.now());
      await booking.ask();
      await booking.jobs(49 * hour);
      booking.mail.emails.length = 0;
      const page = `/staff/bookings/${booking.checkout.id}`;
      const staff = site(undefined, booking);
      const path = pathOf(booking.checkout);
      expect((await staff.get(page)).html).toContain(`href="${path}"`);

      const form = await openForm(booking);
      for (const wrong of ["", "x".repeat(1001)]) {
        for (const to of [path, `${path}/preview`]) expect((await staff.post(to, { ...form, reason: wrong })).status).toBe(400);
      }
      const preview = await staff.post(`${path}/preview`, form);
      expect(preview.status).toBe(200);
      for (const text of [reason, "AUD 90.80", "AUD 28.56", askedAt]) expect(preview.html).toContain(text);
      expect((await staff.post(`${path}/form`, form)).html).toContain(reason);
      expect(await requestOf(booking.checkout)).not.toBeNull();
      expect(await events()).toEqual([]);

      logged.mockClear();
      const done = await confirm(booking, form);
      expect([done.status, done.location]).toEqual([303, `${page}?done=cancellation-declined`]);
      expect(JSON.stringify(logged.mock.calls)).not.toContain(reason);
      const after = await staff.get(done.location!);
      expect(after.html).toContain("The cancellation is recorded as declined.");
      expect(after.html).not.toContain(`href="${path}"`);
      expect(await requestOf(booking.checkout)).toBeNull();
      expect(await cases()).toMatchObject([{ reason: "cancellation_not_finished", resolvedAt: booking.app.services.now() }]);
      const [event, ...others] = await events();
      expect(others).toEqual([]);
      expect(event).toMatchObject({ action: "Resolved", actor: "staff-1" });
      for (const text of [reason, `Requested: ${askedAt}`, `Accepted: ${askedAt}`, "Refund: AUD 90.80", "Cancellation fee: AUD 28.56"]) expect(event!.note).toContain(text);
      expect((await staff.get(`/staff/problem-cases/${(await cases())[0]!.id}`)).html).toContain(reason);

      for (const _ of [1, 2]) await booking.jobs();
      expect(booking.subjects()).toEqual([declined]);
      expect(booking.text()).toContain("The airline did not accept your request to cancel.");
      expect(booking.text()).not.toContain(reason);
      expect(await booking.component()).toEqual(before);
    });

    it("lets the customer ask again, and is followed up and told as the first time", async () => {
      const booking = await accepted();
      for (const _ of [1, 2]) {
        await booking.jobs(49 * hour);
        await decline(booking);
        await booking.jobs();
        await booking.ask();
        await booking.jobs();
      }
      expect(booking.subjects()).toEqual([declined, requested, declined, requested]);
      expect((await cases()).map(({ resolvedAt }) => resolvedAt !== null)).toEqual([true, true]);
      booking.answer("CANCELLED");
      await booking.jobs(25 * hour);
      expect(booking.subjects().slice(4)).toEqual(["Your booking is cancelled"]);
    });

    it("ends every request that the supplier had accepted", async () => {
      const booking = await accepted();
      booking.app.advance(hour);
      expect((await booking.ask()).status).toBe(202);
      await decline(booking);
      expect(await requestOf(booking.checkout)).toBeNull();
    });

    it("has a case of its own when none is open, which alerts nobody", async () => {
      const booking = await accepted("Hotel");
      await decline(booking);
      booking.alerts.length = 0;
      await booking.jobs();
      expect(await cases()).toMatchObject([{ componentId: booking.checkout.componentId, category: "Cancellation", resolvedAt: expect.any(Date) }]);
      expect(await events()).toMatchObject([{ action: "Resolved", actor: "staff-1", note: expect.stringContaining(reason) }]);
      expect(booking.alerts).toEqual([]);
      expect(booking.text()).toContain("The hotel did not accept your request to cancel.");
    });

    it("does not send word of the request any more when that is still waiting", async () => {
      const booking = await booked();
      await booking.ask();
      await decline(booking);
      await booking.jobs();
      expect(booking.subjects()).toEqual([declined]);
    });

    it("is only for support agents, and for a booking's own cancellation", async () => {
      const booking = await accepted();
      const form = await openForm(booking);
      const path = pathOf(booking.checkout);
      for (const to of [path, `${path}/preview`, `${path}/form`]) expect((await site(["legal-hold-officer"], booking).post(to, form)).status).toBe(403);
      expect((await site(["legal-hold-officer"], booking).get(path)).status).toBe(403);
      const other = path.replace(booking.checkout.componentId, booking.checkout.id);
      expect((await site(undefined, booking).get(other)).status).toBe(404);
      expect((await site(undefined, booking).post(other, form)).status).toBe(404);
      expect(await requestOf(booking.checkout)).not.toBeNull();
    });

    it("is refused once the supplier has cancelled, and when nothing was accepted", async () => {
      const booking = await accepted();
      const form = await openForm(booking);
      booking.answer("CANCELLED");
      await booking.jobs(25 * hour);
      const refused = await confirm(booking, form);
      expect(refused.location).toBe(`/staff/bookings/${booking.checkout.id}?done=cancellation-finished`);
      expect((await site(undefined, booking).get(refused.location!)).html).toContain("The booking is already cancelled.");
      expect((await site(undefined, booking).get(pathOf(booking.checkout))).location).toBe(refused.location);
      expect(await events()).toEqual([]);
      await booking.jobs();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);

      await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.booking_versions cascade");
      const quiet = await booked();
      expect((await confirm(quiet, form)).location).toBe(`/staff/bookings/${quiet.checkout.id}?done=cancellation-not-waiting`);
      expect((await site(undefined, quiet).get(`/staff/bookings/${quiet.checkout.id}`)).html).not.toContain(pathOf(quiet.checkout));
    });

    it("leaves a later request alone when an old form is sent", async () => {
      const booking = await accepted();
      const old = await openForm(booking);
      await decline(booking);
      await booking.jobs();
      await booking.ask();
      const request = await requestOf(booking.checkout);
      for (const to of ["", "/preview"]) {
        const refused = await site(undefined, booking).post(pathOf(booking.checkout) + to, old);
        expect(refused.status).toBe(409);
        expect(refused.html).toContain(reason);
        expect(refused.html).not.toContain(old.request);
      }
      expect(await requestOf(booking.checkout)).toEqual(request);
      expect(await events()).toHaveLength(1);
    });

    it("gives way to a new request that is being saved", async () => {
      const booking = await accepted();
      const form = await openForm(booking);
      const { componentId } = booking.checkout;
      let answer: ReturnType<typeof confirm> | undefined;
      await database.db.transaction(async (tx) => {
        await askCancellation(tx, componentId, { requestedAt: booking.app.services.now().toISOString(), refundAmount: 50, cancellationFee: 69.36, currency: "AUD", isEstimate: false });
        answer = confirm(booking, form);
        await waitingOnLocks(tx, 1);
      });
      const { status, html } = await answer!;
      expect(status).toBe(409);
      expect(html).toContain("AUD 50.00");
      expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: 50, acceptedAt: expect.any(String) });
      expect(await events()).toEqual([]);
    });

    it("is made once when it is confirmed twice at once", async () => {
      const booking = await accepted();
      const form = await openForm(booking);
      let both: ReturnType<typeof confirm>[] = [];
      await database.db.transaction(async (tx) => {
        await tx.run("select 1 from booking.checkout_sessions where id = $1 for update", [booking.checkout.id]);
        both = [confirm(booking, form), confirm(booking, form)];
        await waitingOnLocks(tx, 2);
      });
      expect((await Promise.all(both)).map(({ location }) => /done=(.*)/.exec(location!)![1]).toSorted()).toEqual(["cancellation-declined", "cancellation-not-waiting"]);
      expect(await events()).toHaveLength(1);
      await booking.jobs();
      expect(booking.subjects()).toEqual([declined]);
    });

    it("gives way when the supplier's cancellation is being saved", async () => {
      const booking = await accepted();
      const form = await openForm(booking);
      let answer: ReturnType<typeof confirm> | undefined;
      await database.db.transaction(async (tx) => {
        const checkout = (await loadCheckout(tx, booking.checkout.id))!;
        recordCancellation(checkout, checkout.components[0]!, booking.app.services.now());
        await saveCheckout(tx, checkout);
        answer = confirm(booking, form);
        await waitingOnLocks(tx, 1);
      });
      expect((await answer!).location).toContain("cancellation-finished");
      expect(await requestOf(booking.checkout)).not.toBeNull();
      expect(await cases()).toEqual([]);
      await booking.jobs();
      expect(booking.subjects()).toEqual(["Your booking is cancelled"]);
      expect((await booking.component()).refund).toMatchObject({ amount: 90.8 });
    });

    it("is seen by a check that finds the cancellation while it is being saved", async () => {
      const booking = await accepted();
      const form = await openForm(booking);
      booking.answer("CANCELLED");
      await database.db.run("update booking.reconciliation_work set due_at = $1, status = 'Pending'", [booking.app.services.now()]);
      let all: Promise<unknown>[] = [];
      await database.db.transaction(async (tx) => {
        // The decline has saved the booking and stops at its case.
        await tx.run("lock table booking.operational_cases in share mode");
        all = [confirm(booking, form)];
        await waitingOnLocks(tx, 1);
        all.push(checkBookings(booking.app.services));
        await waitingOnLocks(tx, 2);
      });
      expect(await all[0]).toMatchObject({ location: expect.stringContaining("cancellation-declined") });
      await all[1];
      expect((await booking.component()).status).toBe("Confirmed");
      // The check is made again once its claim has run out.
      await booking.jobs(3);
      expect((await booking.component()).status).toBe("Cancelled");
      expect(booking.subjects()).toEqual(["The airline has cancelled your booking"]);
      expect((await cases()).map(({ reason: found }) => found).toSorted()).toEqual(["cancellation_not_finished", "customer_action_required"]);
    });

    describe("while the customer asks again", () => {
      const answers: Record<string, () => Response> = {
        finishes: () => Response.json({ data: [{}] }), accepts: () => Response.json({ data: [{}] }), refuses: () => Response.json({ error: { code: 400, description: "no" } }, { status: 400 }),
        "does not answer": () => { throw new TypeError("connection reset"); },
      };
      const askedMeanwhile = async (how: string) => {
        const booking = await accepted();
        booking.app.advance(1);
        whileAsking(booking, () => decline(booking), () => {
          if (how !== "accepts" && how !== "refuses") booking.answer("CANCELLED");
          return answers[how]!();
        });
        return { booking, status: (await booking.ask()).status };
      };

      it.each([["finishes", 200], ["does not answer", 502]])("stays the customer's own cancellation when the supplier %s", async (how, status) => {
        const asked = await askedMeanwhile(how);
        expect(asked.status).toBe(status);
        await asked.booking.jobs();
        expect(asked.booking.subjects()).toEqual(["Your booking is cancelled"]);
        expect(await asked.booking.component()).toMatchObject({ status: "Cancelled", refund: { amount: 90.8 } });
      });

      it("does not bring the old request back when the supplier refuses", async () => {
        const { booking, status } = await askedMeanwhile("refuses");
        expect(status).toBe(502);
        expect(await requestOf(booking.checkout)).toBeNull();
        await booking.jobs();
        expect(booking.subjects()).toEqual([declined]);
      });

      it("is a new request when the supplier accepts", async () => {
        const { booking, status } = await askedMeanwhile("accepts");
        expect(status).toBe(202);
        expect(await requestOf(booking.checkout)).toMatchObject({ acceptedAt: booking.app.services.now().toISOString() });
        await booking.jobs();
        expect(booking.subjects()).toEqual([requested]);
      });
    });
  });

  it("is asked for once however often the customer asks, and keeps its first time", async () => {
    const booking = await accepted();
    const first = await requestOf(booking.checkout);
    booking.app.advance(47 * hour);
    expect((await booking.ask()).status).toBe(202);
    expect(await requestOf(booking.checkout)).toMatchObject({ acceptedAt: first!["acceptedAt"] });
    await booking.jobs();
    expect(booking.subjects()).toEqual([]);
    booking.app.supplier.reply(`POST ${flightRoute}/cancellations`, { error: { code: 400, description: "no" } }, 400);
    const second = await requestOf(booking.checkout);
    expect((await booking.ask()).status).toBe(502);
    expect(await requestOf(booking.checkout)).toEqual(second);
  });

  it("stays accepted when another request made at the same time is refused", async () => {
    const booking = await booked();
    let isFirst = true;
    booking.app.supplier.answer(`POST ${flightRoute}/cancellations`, async () => {
      if (!isFirst) return Response.json({ data: [{}] });
      isFirst = false;
      booking.app.advance(1);
      expect((await booking.ask()).status).toBe(202);
      return Response.json({ error: { code: 400, description: "no" } }, { status: 400 });
    });
    expect((await booking.ask()).status).toBe(502);
    expect(await requestOf(booking.checkout)).toMatchObject({ acceptedAt: expect.any(String) });
  });
});
