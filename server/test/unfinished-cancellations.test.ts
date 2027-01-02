import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { customerMessageSender } from "../src/email/bookings.ts";
import { renderText } from "../src/email/layout.ts";
import { time } from "../src/lib/dates.ts";
import type { Db } from "../src/lib/db.ts";
import { runJobs } from "../src/jobs.ts";
import { SupplierError } from "../src/suppliers/http.ts";
import { createLiteApiClient } from "../src/suppliers/liteapi.ts";
import type { StaffAlert } from "../src/support/alerts.ts";
import { acceptCancellation, type AcceptedCancellation, askCancellation as askAbout, readCancellation } from "../src/booking/cancellations.ts";
import { openCase } from "../src/booking/cases.ts";
import { checkBookings } from "../src/booking/checks.ts";
import { recordCancellation } from "../src/booking/checkout.ts";
import { liteApiCheckout } from "../src/booking/liteapi.ts";
import { loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { declineCancellation, followUpCancellations, markOf } from "../src/booking/unfinished-cancellations.ts";
import { createAccount, mailbox } from "./accounts.ts";
import { lockWaits } from "./database.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

/** As the customer asks for it, about the booking that we have now. */
const askCancellation = async (db: Db, componentId: string, asked: Parameters<typeof askAbout>[3]) => {
  const { reference } = (await db.one<{ reference: string | null }>("select provider_booking_reference as reference from booking.component_bookings where id = $1", [componentId]))!;
  return (await askAbout(db, componentId, reference, asked))!;
};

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
  const booked = async (product: "Flight" | "Hotel" = "Flight", position?: { latitude: number; longitude: number }) => {
    const isHotel = product === "Hotel";
    const app = startJourney(database.db, { subject: await createAccount(database, `traveller${++accounts}@b.co`, "a long enough password") });
    if (position) {
      const rates = JSON.parse(recording("hotel-rates"));
      Object.assign(rates.hotels[0], position);
      app.supplier.reply("POST /v3.0/hotels/rates", rates);
    }
    const { data: [{ booking }] } = JSON.parse(recording("flight-booking"));
    const { data: stay } = JSON.parse(recording("hotel-booking"));
    const answer = (status: string, change: object = {}) => {
      if (isHotel) app.supplier.reply(`GET ${hotelRoute}`, { data: { ...stay, status, ...change } });
      else app.supplier.reply(`GET ${flightRoute}`, { data: [{ booking: { ...booking, status, ...change } }] });
    };
    app.supplier.reply("POST /v3.0/flights/bookings/", { data: [{ booking: { ...booking, status: "CONFIRMED" } }] });
    const offer = (refund: number) => app.supplier.reply(`GET ${flightRoute}/cancellations`, {
      data: [{ confidence: "confirmed", refund: { display: { amount: refund, currency: "AUD" } }, penalty: { display: { amount: Math.round(11_936 - refund * 100) / 100, currency: "AUD" } } }],
    });
    offer(90.8);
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
        ...testServices(database.db), ...app.services, sendCustomerMessage: customerMessageSender(mail.sendEmail, database.db, "https://app.example.test/esims/mine"),
        sendAlert: async (alert) => { alerts.push(alert); return { sent: true, reference: "m" }; },
      });
    };
    await jobs();
    expect(mail.emails.map(({ subject }) => subject)).toEqual(["Your booking is confirmed"]);
    mail.emails.length = 0;
    const path = `/checkouts/${checkout.id}/components/${checkout.componentId}/cancellation`;
    return {
      app, checkout, mail, alerts, jobs, answer,
      /** Asks to cancel, for the refund that the supplier offers now. */
      ask: (refund = isHotel ? 0 : 90.8) => {
        if (!isHotel) offer(refund);
        return app.send("POST", path, { acceptedRefundAmount: refund });
      },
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
    expect(await lockWaits(tx)).toHaveLength(count);
  });
  const requestOf = async ({ componentId }: JourneyCheckout) => (await database.db.one<{ request: Record<string, unknown> | null }>(
    "select cancellation_request as request from booking.component_bookings where id = $1", [componentId]))!.request;

  /** Staff record that the supplier turned it down. */
  const declineFor = async ({ app, checkout }: Booking) => expect(await declineCancellation(
    { db: database.db, now: app.services.now }, checkout.id, checkout.componentId, markOf((await readCancellation(database.db, checkout.componentId)) as AcceptedCancellation), "They called", "staff-1")).toBeNull();

  const no = (status = 400) => Response.json({ error: { code: status, description: "no" } }, { status });
  const yes = () => Response.json({ data: [{}] });
  /** Requests that wait for the supplier until the test answers each of them. */
  const waitingRequests = (booking: Booking) => {
    const waiting: { answer: (response: Response) => void; reply: ReturnType<Booking["ask"]> }[] = [];
    booking.app.supplier.answer(`POST ${flightRoute}/cancellations`, () => new Promise<Response>((resolve) => { waiting.at(-1)!.answer = resolve; }));
    return {
      ask: async (refund?: number) => {
        const known = booking.app.supplier.count(`POST ${flightRoute}/cancellations`);
        booking.app.advance(1);
        waiting.push({ answer: () => {}, reply: booking.ask(refund) });
        await vi.waitFor(() => expect(booking.app.supplier.count(`POST ${flightRoute}/cancellations`)).toBe(known + 1), { timeout: 10_000 });
      },
      answer: async (which: number, response: Response) => {
        booking.app.advance(1);
        waiting[which]!.answer(response);
        return (await waiting[which]!.reply).status;
      },
      /** Answers without waiting for what becomes of it. */
      send: (which: number, response: Response) => waiting[which]!.answer(response),
      reply: (which: number) => waiting[which]!.reply,
    };
  };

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

    it("does not count when our own code fails after it", async () => {
      const own = new TypeError("our own fault");
      const client = createLiteApiClient(async () => yes(), "sand_test");
      const cancel = (error: Error) => liteApiCheckout({ ...client, getData: async () => { throw error; } }, new Map()).cancel("Flight", "flight-booking-1");
      await expect(cancel(own)).rejects.toBe(own);
      expect(await cancel(new SupplierError("LiteAPI", "flight retrieval", "Unavailable", null))).toEqual({ isFinished: false, destination: null });
    });

    it("is checked in the next minute", async () => {
      const booking = await booked();
      await booking.ask();
      booking.answer("CANCELLED");
      await booking.jobs();
      expect((await booking.component()).status).toBe("Cancelled");
    });

    it.each(["fails", "is refused", "is in conflict"])("does not count when sending it %s", async (how) => {
      const booking = await booked();
      if (how === "fails") booking.app.supplier.fail(`POST ${flightRoute}/cancellations`);
      else booking.app.supplier.answer(`POST ${flightRoute}/cancellations`, async () => no(how === "is refused" ? 400 : 409));
      expect((await booking.ask()).status).toBe(502);
      const request = await requestOf(booking.checkout);
      if (how === "fails") expect(request).toMatchObject({ acceptedAt: null });
      else expect(request).toBeNull();
      await booking.jobs();
      expect(booking.subjects()).toEqual([]);
    });
  });

  const cases = () => database.db.query<{ id: string; componentId: string; category: string; reason: string; createdAt: Date; resolvedAt: Date | null }>(
    `select id, component_booking_id as "componentId", category, reason, created_at as "createdAt", resolved_at as "resolvedAt" from booking.operational_cases order by category, created_at, id`);
  const events = () => database.db.query<{ action: string; actor: string; note: string }>("select action, actor_subject as actor, note from booking.problem_case_events order by created_at, id");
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
      expect(booking.alerts).toEqual([{ requests: [], problems: [{ reason: "cancellation_not_finished", count: 1 }], payouts: 0, waitingPayouts: 0, isEsimBalanceLow: false }]);
      expect((await booking.component()).status).toBe("Confirmed");
      const { html } = await site(undefined, booking).get("/staff/problem-cases");
      expect(html).toMatch(/Cancellation not finished<\/a>[\s\S]*Cancellation</);

      await booking.jobs();
      await site(undefined, booking).post(`/staff/problem-cases/${(await cases())[0]!.id}/resolve`, { note: "Asked them" });
      for (const minutes of [minute, 49 * hour]) await booking.jobs(minutes);
      expect(await cases()).toMatchObject([{ resolvedAt: expect.any(Date) }]);
    });

    it.each([
      ["Flight", "", flightLeaves, undefined], ["Hotel", "in Melbourne", "2027-02-11T09:00:00+11:00", { latitude: -37.8245, longitude: 144.9529 }],
      ["Hotel", "in Honolulu", "2027-02-11T09:00:00-10:00", { latitude: 21.3069, longitude: -157.8583 }], ["Hotel", "nobody knows where", "2027-02-11T09:00:00+14:00", undefined],
    ] as const)("opens a day before the trip when that comes first: %s %s", async (product, _, starts, position) => {
      const booking = await booked(product, position);
      // Where the customer is does not matter.
      await database.db.run("update booking.checkout_sessions set notification_time_zone_id = 'America/New_York'");
      await booking.goTo(dayBefore(starts, -30 * hour));
      expect((await booking.ask()).status).toBe(202);
      await booking.goTo(dayBefore(starts, -1));
      expect(await cases()).toEqual([]);
      await booking.goTo(dayBefore(starts));
      expect(await cases()).toHaveLength(1);
    });

    it("opens early for a hotel in a time zone that we cannot read", async () => {
      const booking = await booked("Hotel");
      await database.db.run("update booking.checkout_revision_components set facts = jsonb_set(facts::jsonb, '{timeZone}', '\"Nowhere/Known\"')");
      await booking.goTo(dayBefore("2027-02-11T09:00:00+14:00"));
      await booking.ask();
      await booking.jobs();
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

    it.each(["a check finds it", "the customer asks again"])("closes by itself when the supplier has cancelled and %s", async (how) => {
      const booking = await accepted();
      const { componentId } = booking.checkout;
      await booking.jobs(49 * hour);
      await openCase(database.db, booking.app.services.now(), { scope: "test", key: ["1"], componentId, category: "Test", reason: "test" });
      booking.answer("CANCELLED");
      if (how === "a check finds it") await booking.jobs(25 * hour);
      else {
        booking.app.advance(minute);
        expect((await booking.ask()).status).toBe(200);
      }
      expect((await booking.component()).status).toBe("Cancelled");
      expect((await cases()).map(({ category, resolvedAt }) => [category, resolvedAt])).toEqual([["Cancellation", booking.app.services.now()], ["Test", null]]);
      expect(await events()).toEqual([{ action: "Resolved", actor: "supplier-check", note: "The supplier has cancelled the booking." }]);
    });

    it("stays open when the cancellation could not be saved", async () => {
      const booking = await accepted();
      await booking.jobs(49 * hour);
      booking.answer("CANCELLED");
      booking.app.advance(minute);
      // Fails as the transaction ends, after everything in it was done.
      await database.db.run("create function fail_save() returns trigger language plpgsql as $$ begin raise exception 'not saved'; end; $$");
      await database.db.run("create constraint trigger broken after update of status on booking.component_bookings deferrable initially deferred for each row when (new.status = 'Cancelled') execute function fail_save()");
      try {
        expect((await booking.ask()).status).toBe(500);
      } finally {
        await database.db.run("drop trigger broken on booking.component_bookings");
        await database.db.run("drop function fail_save()");
      }
      expect((await booking.component()).status).toBe("Confirmed");
      expect(await cases()).toMatchObject([{ resolvedAt: null }]);
      expect(await events()).toEqual([]);
    });

    it("opens once when runs overlap", async () => {
      const booking = await accepted();
      const { componentId } = booking.checkout;
      booking.app.advance(48 * hour);
      // Each takes the booking before either goes on. At the very same moment, only one of them would take it.
      const taken = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let runs = 0;
      const { db } = database;
      const transaction: Db["transaction"] = async (work) => {
        taken[runs++]!.resolve();
        await taken[1]!.promise;
        return db.transaction(work);
      };
      const run = () => followUpCancellations({ now: booking.app.services.now, db: { ...db, transaction } });
      const first = run();
      await taken[0]!.promise;
      await Promise.all([first, run()]);
      expect(runs).toBe(2);
      expect(await cases()).toMatchObject([{ componentId }]);
      expect(errors).not.toHaveBeenCalled();
    });

    it("opens for a flight that is recorded as flown", async () => {
      const booking = await accepted();
      await database.db.run("update booking.component_bookings set status = 'Completed'");
      booking.app.supplier.fail(`GET ${flightRoute}`);
      await booking.jobs(48 * hour);
      expect(await cases()).toHaveLength(1);
    });

    /** Copies of one booking, each with its own ID. */
    const copy = ({ componentId }: JourneyCheckout, count: number) => database.db.run(`insert into booking.component_bookings
        (id, product, offer_id, provider_binding, status, created_at, updated_at, checkout_session_id, cancellation_request, cancellation_looked_at)
      select gen_random_uuid(), product, offer_id || n, provider_binding, status, created_at, updated_at, checkout_session_id, cancellation_request, created_at + n * interval '1 second'
        from booking.component_bookings, generate_series(1, $2::int) n where id = $1`, [componentId, count]);

    it("opens for 50 at a time, the longest waiting first", async () => {
      const booking = await accepted();
      await copy(booking.checkout, 59);
      await database.db.run("update booking.component_bookings set cancellation_looked_at = null where id = $1", [booking.checkout.componentId]);
      const order = (await database.db.query<{ id: string }>("select id from booking.component_bookings order by cancellation_looked_at nulls first")).map(({ id }) => id);
      booking.app.advance(48 * hour);
      await followUpCancellations(booking.app.services);
      expect((await cases()).map(({ componentId }) => componentId).toSorted()).toEqual(order.slice(0, 50).toSorted());
      await followUpCancellations(booking.app.services);
      expect(await cases()).toHaveLength(60);
    });

    it("opens for the others when 50 bookings always fail", async () => {
      const booking = await accepted();
      const { id, componentId } = booking.checkout;
      await copy(booking.checkout, 50);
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
      for (const text of [reason, `Requested: ${askedAt}`, `Accepted: ${askedAt}`, "Estimated refund: AUD 90.80", "Estimated cancellation fee: AUD 28.56"]) expect(event!.note).toContain(text);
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

    it("is about the request that the supplier accepted last", async () => {
      const booking = await accepted();
      const old = await openForm(booking);
      const first = await requestOf(booking.checkout);
      booking.app.advance(hour);
      expect((await booking.ask()).status).toBe(202);
      const at = booking.app.services.now();
      const second = await requestOf(booking.checkout);
      expect(second).toMatchObject({ requestedAt: at.toISOString(), acceptedAt: first!["acceptedAt"], lastAcceptedAt: at.toISOString() });

      for (const to of ["", "/preview"]) expect((await site(undefined, booking).post(pathOf(booking.checkout) + to, old)).status).toBe(409);
      expect(await requestOf(booking.checkout)).toEqual(second);
      expect(await events()).toEqual([]);

      const { html } = await site(undefined, booking).get(pathOf(booking.checkout));
      expect(html.split(time(at))).toHaveLength(3);
      await decline(booking);
      expect(await requestOf(booking.checkout)).toBeNull();
      expect((await events())[0]!.note).toContain(`Requested: ${time(at)}\nAccepted: ${time(at)}`);
    });

    it("works for a request that was saved before the last acceptance was kept", async () => {
      const booking = await accepted();
      const { acceptedAt } = (await requestOf(booking.checkout))!;
      const makeOld = () => database.db.run(
        "update booking.component_bookings set cancellation_request = cancellation_request - array['id', 'earlier', 'lastAcceptedAt', 'refundAcceptedAt']");
      await makeOld();
      // Its email had another key then.
      await database.db.run("update booking.notification_outbox set dedupe_key = 'old' where template = 'cancellation-requested-v1'");
      const { html } = await site(undefined, booking).get(pathOf(booking.checkout));
      expect(html).toContain(time(acceptedAt as string));
      booking.app.advance(hour);
      expect((await booking.ask()).status).toBe(202);
      await booking.jobs();
      expect(booking.subjects()).toEqual([]);
      expect(await requestOf(booking.checkout)).toMatchObject({ acceptedAt });
      await makeOld();
      await database.db.run("update booking.component_bookings set cancellation_request = jsonb_set(cancellation_request, '{requestedAt}', cancellation_request -> 'acceptedAt')");
      await decline(booking);
      expect(await requestOf(booking.checkout)).toBeNull();
      await booking.jobs();
      expect(booking.subjects()).toEqual([declined]);
    });

    it("closes no case about something else", async () => {
      const booking = await accepted();
      await booking.jobs(49 * hour);
      const { componentId } = booking.checkout;
      await openCase(database.db, booking.app.services.now(), { scope: "test", key: ["1"], componentId, category: "Test", reason: "test" });
      await decline(booking);
      expect((await cases()).map(({ category, resolvedAt }) => [category, resolvedAt !== null])).toEqual([["Cancellation", true], ["Test", false]]);
    });

    it("can be recorded for a flight that is recorded as flown", async () => {
      const booking = await accepted();
      await database.db.run("update booking.component_bookings set status = 'Completed'");
      await decline(booking);
      booking.app.supplier.fail(`GET ${flightRoute}`);
      await booking.jobs();
      expect(booking.subjects()).toEqual([declined]);
    });

    it("is shown and recorded for the right one of two bookings", async () => {
      const booking = await accepted();
      const { id, componentId } = booking.checkout;
      const otherId = "00000000-0000-7000-8000-000000000001";
      await database.db.run(`insert into booking.component_bookings
          (id, product, offer_id, provider_binding, status, created_at, updated_at, checkout_session_id, cancellation_request)
        select $2, 'Hotel', 'other', provider_binding, status, created_at, updated_at, checkout_session_id, jsonb_set(cancellation_request, '{refundAmount}', '12.34')
          from booking.component_bookings where id = $1`, [componentId, otherId]);
      await database.db.run(`insert into booking.checkout_revision_components
          select (json_populate_record(x, '{"id": "00000000-0000-7000-8000-000000000002", "product": "Hotel", "offer_id": "other", "product_detail": "The other booking"}')).*
            from booking.checkout_revision_components x`);
      const other = { ...booking, checkout: { ...booking.checkout, componentId: otherId } };
      const { html } = await site(undefined, booking).get(`/staff/bookings/${id}`);
      for (const { checkout } of [booking, other]) expect(html).toContain(`href="${pathOf(checkout)}"`);
      const [mine, others] = [await site(undefined, booking).get(pathOf(booking.checkout)), await site(undefined, booking).get(pathOf(other.checkout))];
      expect(mine.html).toContain("AUD 90.80");
      expect(mine.html).not.toContain("The other booking");
      expect(others.html).toContain("AUD 12.34");
      expect(others.html).toContain("The other booking");
      const kept = await requestOf(booking.checkout);
      await decline(other);
      expect(await requestOf(other.checkout)).toBeNull();
      expect(await requestOf(booking.checkout)).toEqual(kept);
      expect(await cases()).toMatchObject([{ componentId: otherId }]);
    });

    it("shows a reason as it was typed", async () => {
      const booking = await accepted();
      const typed = `<b>"No" & 'never'</b>`;
      const path = pathOf(booking.checkout);
      for (const to of ["preview", "form"]) {
        const { status, html } = await site(undefined, booking).post(`${path}/${to}`, { ...await openForm(booking), reason: typed });
        expect(status).toBe(200);
        expect(html).not.toContain("<b>");
        expect(html.match(/&lt;b&gt;&quot;No&quot; &amp; &#39;never&#39;&lt;\/b&gt;/g)).toHaveLength(to === "preview" ? 2 : 1);
      }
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
      // The new request has no answer yet, so what the supplier can have declined is still the first.
      expect(html).toContain("AUD 90.80");
      expect(html).toContain("Asked again");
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

  it("is shown to the customer with the refund they agreed to, until it ends", async () => {
    const booking = await booked();
    expect((await booking.component()).cancellation).toBeNull();
    const reply = await booking.ask();
    const shown = { requestedAt: expect.any(String), refundAmount: 90.8, cancellationFee: 28.56, currency: "AUD", isEstimate: true, pointsReturned: null };
    expect(reply.body.components[0].cancellation).toEqual(shown);
    expect((await booking.component()).cancellation).toEqual(shown);
    await declineFor(booking);
    expect((await booking.component()).cancellation).toBeNull();
  });

  it("is not shown while the supplier has not answered", async () => {
    const booking = await booked();
    booking.app.supplier.fail(`POST ${flightRoute}/cancellations`);
    expect((await booking.ask()).status).toBe(502);
    expect(await booking.component()).toMatchObject({ status: "Confirmed", cancellation: null });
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

  describe("asked for twice at the same time", () => {
    it.each([
      ["the first is refused first", [0, 1], false], ["the second is refused first", [1, 0], false],
      ["the first is refused first, after one that was accepted", [0, 1], true], ["the second is refused first, after one that was accepted", [1, 0], true],
    ] as const)("leaves nothing behind when both are refused: %s", async (_, order, isAccepted) => {
      const booking = await (isAccepted ? accepted() : booked());
      const before = await requestOf(booking.checkout);
      const requests = waitingRequests(booking);
      for (const refund of [60, 50]) await requests.ask(refund);
      for (const which of order) expect(await requests.answer(which, no())).toBe(502);
      expect(await requestOf(booking.checkout)).toEqual(before);
    });

    it.each([[[0, 1], 0], [[1, 0], 0], [[0, 1], 1], [[1, 0], 1]] as const)("keeps the accepted one, answered in the order %j: %i", async (order, good) => {
      const booking = await booked();
      const requests = waitingRequests(booking);
      const refunds = [60, 50];
      for (const refund of refunds) await requests.ask(refund);
      for (const which of order) expect(await requests.answer(which, which === good ? yes() : no())).toBe(which === good ? 202 : 502);
      expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: refunds[good], acceptedAt: expect.any(String) });
    });

    it.each([["is lost", 503], ["is refused", 400]])("keeps the newer one when the older one is accepted first and the answer to the newer one %s", async (_, status) => {
      const booking = await booked();
      const requests = waitingRequests(booking);
      for (const refund of [60, 50]) await requests.ask(refund);
      expect(await requests.answer(0, yes())).toBe(202);
      const both = (await requestOf(booking.checkout))!;
      expect(both).toMatchObject({ refundAmount: 50, acceptedAt: expect.any(String), earlier: { refundAmount: 60, acceptedAt: both["acceptedAt"] } });
      // The customer hears about, and sees, the one that was accepted.
      await booking.jobs();
      expect(booking.subjects()).toEqual([requested]);
      expect(booking.text()).toContain("AUD 60.00");
      expect((await booking.component()).cancellation).toMatchObject({ refundAmount: 60 });
      const page = site(undefined, booking);
      const path = `/staff/bookings/${booking.checkout.id}/cancellations/${booking.checkout.componentId}`;
      expect((await page.get(path)).html).toContain("Asked again");
      expect(await requests.answer(1, no(status))).toBe(502);
      if (status === 400) {
        expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: 60, acceptedAt: both["acceptedAt"] });
        return;
      }
      expect(await requestOf(booking.checkout)).toEqual(both);
      // Staff record that the accepted one was turned down, and the supplier still finishes the other one.
      await declineFor(booking);
      expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: 50, acceptedAt: null });
      booking.answer("CANCELLED");
      await booking.jobs(20);
      expect(await booking.component()).toMatchObject({ status: "Cancelled", refund: { amount: 50 }, cancellation: null });
    });

    it("keeps one whose answer was lost when the other is refused", async () => {
      const booking = await booked();
      booking.app.supplier.fail(`POST ${flightRoute}/cancellations`);
      expect((await booking.ask()).status).toBe(502);
      const lost = await requestOf(booking.checkout);
      const requests = waitingRequests(booking);
      for (const refund of [60, 50]) await requests.ask(refund);
      for (const which of [0, 1]) await requests.answer(which, no());
      expect(await requestOf(booking.checkout)).toEqual(lost);
    });

    const other = (at: Date) => ({ requestedAt: at.toISOString(), refundAmount: 70, cancellationFee: 49.36, currency: "AUD", isEstimate: false });

    it("waits for an acceptance that is being saved before it is kept", async () => {
      const booking = await booked();
      const at = booking.app.services.now();
      booking.app.supplier.answer(`POST ${flightRoute}/cancellations`, async () => no());
      let reply: ReturnType<Booking["ask"]>;
      await database.db.transaction(async (tx) => {
        const request = await askCancellation(tx, booking.checkout.componentId, other(at));
        await acceptCancellation(tx, booking.checkout.componentId, request, at);
        reply = booking.ask();
        await waitingOnLocks(tx, 1);
      });
      expect((await reply!).status).toBe(502);
      expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: 70, acceptedAt: at.toISOString() });
    });

    it("counts as asked again when an acceptance was saved just before it was kept", async () => {
      const booking = await accepted();
      const requests = waitingRequests(booking);
      let asked: Promise<void>;
      await database.db.transaction(async (tx) => {
        await tx.run("select 1 from booking.component_bookings where id = $1 for update", [booking.checkout.componentId]);
        asked = requests.ask(60);
        await waitingOnLocks(tx, 1);
        const { componentId } = booking.checkout;
        await acceptCancellation(tx, componentId, await askCancellation(tx, componentId, other(booking.app.services.now())), new Date(booking.app.services.now().getTime() + 500));
      });
      await asked!;
      const { html } = await site(undefined, booking).get(`/staff/bookings/${booking.checkout.id}/cancellations/${booking.checkout.componentId}`);
      expect(html).toContain("AUD 70.00");
      expect(html).toContain("Asked again");
      expect(await requests.answer(0, yes())).toBe(202);
      const request = (await requestOf(booking.checkout))!;
      expect(request).toMatchObject({ refundAmount: 60, lastAcceptedAt: booking.app.services.now().toISOString() });
      expect(request["earlier"]).toBeUndefined();
    });

    it("waits for an acceptance that is being saved before it is accepted", async () => {
      const booking = await booked();
      const requests = waitingRequests(booking);
      const at = booking.app.services.now();
      await requests.ask(90.8);
      await database.db.transaction(async (tx) => {
        const request = await askCancellation(tx, booking.checkout.componentId, other(at));
        await acceptCancellation(tx, booking.checkout.componentId, request, at);
        requests.send(0, yes());
        await waitingOnLocks(tx, 1);
      });
      expect((await requests.reply(0)).status).toBe(202);
      expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: 90.8, acceptedAt: at.toISOString(), lastAcceptedAt: booking.app.services.now().toISOString() });
    });

    it("waits for an acceptance that is being saved before it is taken back", async () => {
      const booking = await booked();
      const requests = waitingRequests(booking);
      const at = booking.app.services.now();
      await requests.ask(90.8);
      await database.db.transaction(async (tx) => {
        const request = await askCancellation(tx, booking.checkout.componentId, other(at));
        await acceptCancellation(tx, booking.checkout.componentId, request, at);
        requests.send(0, no());
        await waitingOnLocks(tx, 1);
      });
      expect((await requests.reply(0)).status).toBe(502);
      expect(await requestOf(booking.checkout)).toMatchObject({ refundAmount: 70, acceptedAt: at.toISOString() });
    });
  });

  describe("accepted again", () => {
    it("tells the customer about another refund, and only then", async () => {
      const booking = await accepted();
      for (const [refund, subjects] of [[50, [requested]], [50, []], [90.8, [requested]]] as const) {
        booking.mail.emails.length = 0;
        booking.app.advance(minute);
        expect((await booking.ask(refund)).status).toBe(202);
        await booking.jobs();
        expect(booking.subjects()).toEqual(subjects);
        if (subjects.length > 0) expect(booking.text()).toContain(`AUD ${refund.toFixed(2)}`);
      }
    });

    it.each([[[90.8, 50]], [[90.8, 50, 90.8]], [[50, 90.8, 90.8]]])("sends one email when none was sent yet: %j", async (refunds) => {
      const booking = await booked();
      for (const refund of refunds) {
        booking.app.advance(minute);
        expect((await booking.ask(refund)).status).toBe(202);
      }
      await booking.jobs();
      expect(booking.subjects()).toEqual([requested]);
      expect(booking.text()).toContain(`AUD ${refunds.at(-1)!.toFixed(2)}`);
    });

    it("still tells the customer about the first when the next has no answer", async () => {
      const booking = await booked();
      await booking.ask();
      booking.app.supplier.fail(`POST ${flightRoute}/cancellations`);
      booking.app.advance(minute);
      expect((await booking.ask(50)).status).toBe(502);
      await booking.jobs();
      expect(booking.subjects()).toEqual([requested]);
      expect(booking.text()).toContain("AUD 90.80");
    });
  });
});
