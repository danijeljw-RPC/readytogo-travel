import { beforeEach, describe, expect, it, vi } from "vitest";
import { listProblemCases, type ProblemCase } from "../src/booking/cases.ts";
import { checkBookings, resolveCase } from "../src/booking/checks.ts";
import { openRecoveryCase } from "../src/booking/checkout.ts";
import { deliverCustomerMessages } from "../src/booking/customer-messages.ts";
import { findLostOrders } from "../src/booking/lost-orders.ts";
import { settleOutcome } from "../src/booking/outcomes.ts";
import { findPrebookByBooking, readDetails } from "../src/booking/prebooks.ts";
import { payRefund } from "../src/booking/refunds.ts";
import { enqueueCheck, loadCheckout, saveCheckout } from "../src/booking/store.ts";
import { sweepCheckouts } from "../src/booking/sweep.ts";
import { getBooking } from "../src/booking/views.ts";
import type { StaffSignIn } from "../src/admin/account.ts";
import { createAdminApp } from "../src/admin/app.ts";
import { testServices, useDatabase } from "./harness.ts";
import { type JourneyCheckout, startJourney } from "./journey.ts";
import { recording } from "./supplier-stub.ts";

const [bookHotel, findHotel, config] = ["POST /v3.0/rates/book", "GET /v3.0/bookings", "POST /config"];
type App = ReturnType<typeof startJourney>;

describe("bookings that were not made", () => {
  const database = useDatabase();
  beforeEach(async () => {
    await database.db.run("truncate booking.checkout_sessions, booking.supplier_prebooks, booking.supplier_offers, booking.operational_cases, booking.problem_case_events, booking.notification_outbox, booking.booking_versions cascade");
    for (const level of ["info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  const casesOf = (checkout: JourneyCheckout) => database.db.query<{ reason: string; open: boolean }>(
    "select reason, resolved_at is null as open from booking.booking_recovery_cases where checkout_session_id = $1 order by created_at, id", [checkout.id]);
  const opened = async (options?: Parameters<typeof startJourney>[1]) => {
    const app = startJourney(database.db, options);
    app.supplier.paymentStatus = "requires_capture";
    const checkout = await app.acceptOffer(true);
    return { app, checkout, page: await app.openPayment(checkout) };
  };
  const referenceOf = ({ componentId }: JourneyCheckout) => `rtgt-${componentId.replaceAll("-", "")}`;
  /** What the supplier shows for the hotel, with our own reference. */
  const showHotel = ({ app, checkout }: { app: App; checkout: JourneyCheckout }, change: object = {}) => {
    const { data } = JSON.parse(recording("hotel-booking"));
    app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", { data: { ...data, clientReference: referenceOf(checkout), ...change } });
  };
  /** The newest case of a booking on the staff site. */
  const staffSite = async (app: App, checkout: JourneyCheckout, isResolved = false) => {
    const staff = createAdminApp({ ...testServices(database.db), suppliers: app.services.suppliers, now: app.services.now, payments: app.services.payments, authenticate: async () => ({ subject: "staff-1", email: "staff@example.com", roles: ["support-agent"] }) }, {} as StaffSignIn);
    const origin = "https://admin.example.test";
    const [{ id }] = await listProblemCases(database.db, { checkoutId: checkout.id, isResolved }) as [ProblemCase];
    const path = `/staff/problem-cases/${id}`;
    return { staff, origin, path, page: async () => (await staff.request(origin + path)).text() };
  };
  const formOf = async (app: App, checkout: JourneyCheckout) => (await staffSite(app, checkout)).page();
  const answerConfig = (app: App) => app.supplier.reply(config, { provider: { origin: "stripe" }, publicKey: "pk_test_example" });

  describe("what became of the payment", () => {
    /** Refused, with this payment afterwards. "down" cannot be asked. */
    const refused = async (after: string) => {
      const opening = await opened();
      const { app, page } = opening;
      app.supplier.answer(bookHotel, async () => {
        if (after === "down") app.supplier.fail(config);
        else app.supplier.paymentStatus = after;
        return Response.json({ error: { code: 2001, description: "sold out" } }, { status: 400 });
      });
      return { ...opening, outcome: (await app.ok("POST", `${page}/complete`)).status };
    };

    it.each(["canceled", "requires_payment_method"])("is not taken when it is %s, so nothing is owed", async (after) => {
      const { app, checkout, outcome } = await refused(after);
      expect(outcome).toBe("failed");
      expect(await app.get(checkout)).toMatchObject({ status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", failureCode: "supplier_declined_booking", refund: null }] });
      expect(await casesOf(checkout)).toEqual([]);
      expect(await payRefund(app.services, checkout.id, checkout.componentId, 734.81, "staff-1")).toBe("refund_not_owed");
      expect(await database.db.query("select template from booking.notification_outbox")).toContainEqual({ template: "booking-failed-v1" });
      expect(await database.db.query("select protected_details from booking.supplier_prebooks")).toEqual([{ protected_details: null }]);
    });

    it("is owed when it was taken", async () => {
      const { app, checkout } = await refused("succeeded");
      expect(await app.get(checkout)).toMatchObject({ payments: [{ status: "RefundRequired" }], components: [{ status: "RefundRequired", refund: { amount: 734.81 } }] });
      expect(await casesOf(checkout)).toEqual([{ reason: "refund_required", open: true }]);
    });

    it("is owed when it was seen to be taken before, and cannot be asked now", async () => {
      const { app, checkout, page } = await opened();
      app.supplier.paymentStatus = "succeeded";
      app.supplier.answer(bookHotel, async () => {
        app.supplier.fail(config);
        return Response.json({ error: { code: 2001, description: "sold out" } }, { status: 400 });
      });
      await app.ok("POST", `${page}/complete`);
      expect(await app.get(checkout)).toMatchObject({ payments: [{ status: "RefundRequired" }], components: [{ refund: { amount: 734.81 } }] });
    });

    it.each([[40033, "Failed"], [40036, "Failed"], [2001, "RequiresSupport"]])("is known to be cancelled from refusal %s alone: %s", async (code, status) => {
      const { app, checkout, page } = await opened();
      app.supplier.answer(bookHotel, async () => {
        app.supplier.fail(config);
        return Response.json({ error: { code, description: "no" } }, { status: 400 });
      });
      await app.ok("POST", `${page}/complete`);
      expect((await app.get(checkout)).status).toBe(status);
    });

    it.each(["requires_capture", "processing", "down"])("is not known while it is %s, and never shown as an amount", async (after) => {
      const { app, checkout, outcome } = await refused(after);
      expect(outcome).toBe("support");
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }], components: [{ status: "RefundRequired", refund: { amount: null } }] });
      expect(await casesOf(checkout)).toEqual([{ reason: "payment_outcome_unknown", open: true }]);
      await app.send("POST", `/checkouts/${checkout.id}/recover`, {});
      expect(await casesOf(checkout)).toHaveLength(1);
    });

    it.each([
      ["canceled", { status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", refund: null }] }, [{ reason: "payment_outcome_unknown", open: false }]],
      ["succeeded", { status: "RequiresSupport", payments: [{ status: "RefundRequired" }], components: [{ status: "RefundRequired", refund: { amount: 734.81 } }] },
        [{ reason: "payment_outcome_unknown", open: false }, { reason: "refund_required", open: true }]],
    ])("is looked at again until it is %s", async (later, expected, cases) => {
      const { app, checkout } = await refused("requires_capture");
      app.advance(16);
      await sweepCheckouts(app.services);
      expect(await app.get(checkout)).toMatchObject({ payments: [{ status: "OutcomeUnknown" }] });
      const asked = app.supplier.count(config);
      app.advance(14);
      await sweepCheckouts(app.services);
      expect(app.supplier.count(config)).toBe(asked);
      app.supplier.paymentStatus = later;
      app.advance(16);
      await Promise.all([1, 2, 3].map(() => sweepCheckouts(app.services)));
      expect(await app.get(checkout)).toMatchObject(expected);
      expect(await casesOf(checkout)).toEqual(cases);
      expect(app.supplier.count(bookHotel)).toBe(1);
    });

    it("is not changed by a later look once staff have recorded a refund", async () => {
      const { app, checkout } = await refused("requires_capture");
      expect(await payRefund(app.services, checkout.id, checkout.componentId, 0, "staff-1")).toBeNull();
      app.supplier.paymentStatus = "succeeded";
      app.advance(16);
      await sweepCheckouts(app.services);
      expect((await loadCheckout(database.db, checkout.id))!.refunds).toMatchObject([{ amount: null, paidAmount: 0 }]);
      // The customer sees no refund, and staff what was recorded.
      expect((await app.get(checkout)).components[0].refund).toBeNull();
      expect((await getBooking(database.db, checkout.id))!.components[0]!.refund).toMatchObject({ amount: null, paidAmount: 0 });
    });
  });

  describe("an answer that was lost", () => {
    const lost = async (isMade = true, options?: Parameters<typeof startJourney>[1]) => {
      const opening = await opened(options);
      const { app, page } = opening;
      app.supplier.fail(bookHotel);
      app.supplier.fail(findHotel);
      await app.ok("POST", `${page}/complete`);
      expect(await app.get(opening.checkout)).toMatchObject({ status: "RequiresSupport", components: [{ status: "RequiresSupport", failureCode: "booking_outcome_unknown" }] });
      app.supplier.reply(findHotel, { data: isMade ? [{ bookingId: "hotel-booking-1" }] : [] });
      showHotel(opening);
      return opening;
    };
    const settle = ({ app, checkout }: { app: App; checkout: JourneyCheckout }, reference: string | null, note = "Asked the hotel", staff = "staff-1") =>
      settleOutcome(app.services, staff, checkout.id, checkout.componentId, { reference, note });

    it("is looked for again, by our own reference", async () => {
      const { app, checkout } = await lost();
      app.advance(1);
      await findLostOrders(app.services);
      expect(app.supplier.last(findHotel).url).toContain(`clientReference=rtgt-${checkout.componentId.replaceAll("-", "")}`);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed" }], payments: [{ status: "Captured" }] });
      expect(await casesOf(checkout)).toEqual([{ reason: "booking_outcome_unknown", open: false }]);
    });

    it.each([
      ["the one with our reference", (ours: string) => [{ bookingId: "someone-elses", clientReference: "rtgt-another" }, { bookingId: "unnamed" }, { bookingId: "hotel-booking-1", clientReference: ours }], (ours: string) => ours, "Completed"],
      ["one that only shows our reference itself", () => [{ bookingId: "hotel-booking-1" }], (ours: string) => ours, "Completed"],
      ["none when all have another", () => [{ bookingId: "hotel-booking-1", clientReference: "rtgt-another" }], (ours: string) => ours, "RequiresSupport"],
      ["none when the booking itself has another", () => [{ bookingId: "hotel-booking-1" }], () => "rtgt-another", "RequiresSupport"],
      ["none when the booking itself shows none", (ours: string) => [{ bookingId: "hotel-booking-1", clientReference: ours }], () => undefined, "RequiresSupport"],
    ] as const)("takes from the supplier's list %s", async (_, list, shown, status) => {
      const { app, checkout } = await lost();
      app.supplier.reply(findHotel, { data: list(referenceOf(checkout)) });
      showHotel({ app, checkout }, { clientReference: shown(referenceOf(checkout)) });
      app.advance(1);
      await findLostOrders(app.services);
      expect((await app.get(checkout)).status).toBe(status);
    });

    it.each(["the search", "staff"])("was made when it was cancelled with charges since, as %s finds", async (by) => {
      const booking = await lost();
      const { app, checkout } = booking;
      showHotel(booking, { status: "CANCELLED_WITH_CHARGES" });
      app.advance(1);
      if (by === "the search") await findLostOrders(app.services);
      else {
        expect(await settle(booking, null)).toBe("booking_found");
        expect(await settle(booking, "hotel-booking-1")).toBeNull();
      }
      await checkBookings(app.services);
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "Captured" }], components: [{ status: "Cancelled", refund: { amount: null, paidAmount: null } }] });
    });

    describe("a flight, which the supplier shows without our reference,", () => {
      const [bookFlight, getFlight] = ["POST /v3.0/flights/bookings/", "GET /v3.0/flights/bookings/flight-booking-1"];
      const lostFlight = async () => {
        const app = startJourney(database.db);
        app.supplier.paymentStatus = "requires_capture";
        const checkout = await app.acceptOffer(false);
        app.supplier.fail(bookFlight);
        await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
        expect((await app.get(checkout)).status).toBe("RequiresSupport");
        return { app, checkout };
      };
      const { data: [{ booking: recorded }] } = JSON.parse(recording("flight-booking"));
      const [segment] = recorded.journey.segments;
      const [traveller, other] = [{ firstName: "MARLOWE", lastName: "Pemberton " }, { firstName: "Robin", lastName: "Pemberton" }];
      const show = (app: App, change: object) => app.supplier.reply(getFlight, { data: [{ booking: { ...recorded, status: "CONFIRMED", passengers: [traveller], ...change } }] });
      const flights = (...segments: object[]) => ({ journey: { segments: segments.map((change) => ({ ...segment, ...change })) } });

      it.each([
        ["another traveller", { passengers: [{ firstName: "Robin", lastName: "Fairweather" }] }], ["one traveller more", { passengers: [traveller, other] }], ["a namesake of another family", { passengers: [{ ...traveller, lastName: "Fairweather" }] }],
        ["another flight number", flights({ flight: { marketingNumber: "615" } })], ["another airline", flights({ carrier: { marketingCode: "QF" } })],
        ["another day", flights({ departureTime: "2027-02-12T21:45:00", arrivalTime: "2027-02-12T23:15:00" })], ["another way", flights({ originCode: "AVV", destinationCode: "SYD" })],
        ["one flight more", flights({}, { departureTime: "2027-02-13T21:45:00", arrivalTime: "2027-02-13T23:15:00" })],
        ["another total", { pricing: { totalAmount: 119.37, currency: "AUD" } }], ["another currency", { pricing: { totalAmount: 119.36, currency: "NZD" } }],
      ])("is not taken for ours with %s", async (_, change) => {
        const booking = await lostFlight();
        show(booking.app, change);
        expect(await settle(booking, "flight-booking-1")).toBe("booking_reference_of_another");
        expect((await booking.app.get(booking.checkout)).status).toBe("RequiresSupport");
      });

      it.each([
        ["no travellers", { passengers: undefined }], ["a traveller without a name", { passengers: [{ lastName: "Pemberton" }] }], ["no flights", { journey: { segments: [] } }],
        ["a flight without a number", flights({ flight: {} })], ["another first name of the family", { passengers: [other] }], ["a short piece of the first name", { passengers: [{ ...traveller, firstName: "Mar" }] }],
      ])("is not taken for ours with %s", async (_, change) => {
        const booking = await lostFlight();
        show(booking.app, change);
        expect(await settle(booking, "flight-booking-1")).toBe("booking_reference_unclear");
      });

      it.each([["", {}], [" without a total", { pricing: undefined }], [" with its time moved", flights({ departureTime: "2027-02-11T22:05:00" })],
        [" with a title", { passengers: [{ firstName: "MARLOWEMR", lastName: "PEMBERTON" }] }]])("is ours with the same travellers and flights%s", async (_, change) => {
        const booking = await lostFlight();
        show(booking.app, change);
        expect(await settle(booking, "flight-booking-1")).toBeNull();
        expect(await booking.app.get(booking.checkout)).toMatchObject({ status: "Completed", payments: [{ status: "Captured" }] });
      });

      it("can be recorded as not booked, which its form says cannot be checked", async () => {
        const { app, checkout } = await lostFlight();
        expect(await formOf(app, checkout)).toContain("Not booked (cannot be checked)");
        expect(await settle({ app, checkout }, null)).toBeNull();
      });
    });

    it("can be settled by staff as booked, once, with a reference that the supplier has", async () => {
      const booking = await lost(false);
      const { app, checkout } = booking;
      expect(await settle(booking, "nobody-knows")).toBe("booking_reference_not_found");
      expect(await settle(booking, " ")).toBe("booking_reference_not_found");
      expect(await settle(booking, "hotel-booking-1", " ")).toBe("booking_note_required");
      app.supplier.fail("GET /v3.0/bookings/hotel-booking-1");
      expect(await settle(booking, "hotel-booking-1")).toBe("supplier_unavailable");
      showHotel(booking, { clientReference: "rtgt-another" });
      expect(await settle(booking, "hotel-booking-1")).toBe("booking_reference_of_another");
      showHotel(booking, { clientReference: undefined });
      expect(await settle(booking, "hotel-booking-1")).toBe("booking_reference_unclear");
      showHotel(booking, { status: "CANCELLED" });
      expect(await settle(booking, "hotel-booking-1")).toBe("booking_not_active");
      showHotel(booking);
      expect((await Promise.all([settle(booking, "hotel-booking-1"), settle(booking, "hotel-booking-1")])).filter((code) => code === null)).toHaveLength(1);
      expect(await app.get(checkout)).toMatchObject({ status: "Completed", components: [{ status: "Confirmed" }], payments: [{ status: "Captured" }] });
      expect(await casesOf(checkout)).toEqual([{ reason: "booking_outcome_unknown", open: false }]);
      expect(await database.db.query("select actor_subject, note from booking.problem_case_events")).toEqual([{ actor_subject: "staff-1", note: "Asked the hotel" }]);
      // Every payment in these tests has the same number at the supplier.
      await database.db.run("update booking.payment_attempts set provider_return_reference = 'another'");
      const other = await lost(false);
      expect(await settle(other, "hotel-booking-1")).toBe("booking_reference_used");
      expect(await settle(booking, null)).toBe("booking_not_in_doubt");
    });

    it("can be settled by staff as not booked, but not while the supplier has it", async () => {
      const booking = await lost(true);
      const { app, checkout } = booking;
      expect(await settle(booking, null)).toBe("booking_found");
      app.supplier.fail(findHotel);
      expect(await settle(booking, null)).toBe("supplier_unavailable");
      app.supplier.reply(findHotel, { data: [] });
      expect(await settle(booking, null, "Asked the hotel", app.subject)).toBe("booking_is_your_own");
      app.supplier.paymentStatus = "canceled";
      expect(await settle(booking, null)).toBeNull();
      expect(await app.get(checkout)).toMatchObject({ status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", failureCode: "booking_not_made", refund: null }] });
      expect((await casesOf(checkout)).every(({ open }) => !open)).toBe(true);
    });

    it("can be settled after staff closed its case, and the refund is not known when the payment cannot be asked any more", async () => {
      const booking = await lost(false);
      const { app, checkout } = booking;
      await database.db.run("update booking.booking_recovery_cases set resolved_at = now()");
      app.advance(26 * 60);
      await sweepCheckouts(app.services);
      expect(await settle(booking, null)).toBeNull();
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }], components: [{ status: "RefundRequired", refund: { amount: null } }] });
    });

    it("has a form with its case on the staff site, for as long as it is in doubt", async () => {
      const { app, checkout } = await lost(false);
      const { page, staff, origin, path } = await staffSite(app, checkout);
      const post = async (form: Record<string, string>) => {
        const reply = await staff.request(`${origin}${path}/outcome`, { method: "POST", headers: { origin }, body: new URLSearchParams({ component: checkout.componentId, note: "By <b>phone</b>", ...form }) });
        return { status: reply.status, location: reply.headers.get("location"), html: await reply.text() };
      };
      expect(await page()).toContain("Record outcome");
      expect(await page()).not.toContain("cannot be checked");
      for (const form of [{ outcome: "" }, { outcome: "booked" }, { outcome: "not-booked", reference: "hotel-booking-1" }, { outcome: "not-booked", note: "" }] as Record<string, string>[]) expect((await post(form)).status, JSON.stringify(form)).toBe(400);
      expect((await post({ outcome: "not-booked", component: checkout.id })).status).toBe(404);
      const refused = await post({ outcome: "booked", reference: "nobody-knows" });
      expect(refused.status).toBe(409);
      expect(refused.html).toContain("The supplier has no booking with this reference.");
      expect(refused.html).toContain("By &lt;b&gt;phone&lt;/b&gt;");
      expect(refused.html).toContain('value="nobody-knows"');
      showHotel({ app, checkout });
      expect((await post({ outcome: "booked", reference: "hotel-booking-1" })).location).toBe(`${path}?done=booked`);
      expect((await app.get(checkout)).status).toBe("Completed");
      expect(await page()).not.toContain("Record outcome");
      expect((await post({ outcome: "not-booked" })).status).toBe(409);
    });
  });

  describe("a booking that its supplier has, but did not confirm at once,", () => {
    const products = {
      Hotel: { book: bookHotel, get: "GET /v3.0/bookings/hotel-booking-1", total: 734.81, says: (status: string) => {
        const { data } = JSON.parse(recording("hotel-booking"));
        return { data: { ...data, status } };
      } },
      Flight: { book: "POST /v3.0/flights/bookings/", get: "GET /v3.0/flights/bookings/flight-booking-1", total: 119.36, says: (status: string) => {
        const { data: [{ booking }] } = JSON.parse(recording("flight-booking"));
        return { data: [{ booking: { ...booking, status } }] };
      } },
    };
    const pending = async (product: keyof typeof products, answered = "PENDING") => {
      const app = startJourney(database.db);
      app.supplier.paymentStatus = "requires_capture";
      const { book, get, says, total } = products[product];
      for (const route of [book, get]) app.supplier.reply(route, says(answered));
      const checkout = await app.acceptOffer(product === "Hotel");
      await app.ok("POST", `${await app.openPayment(checkout)}/complete`);
      expect(await app.get(checkout)).toMatchObject({ status: "BookingPending", payments: [{ status: "Authorised" }] });
      return { app, checkout, total, ends: async (status: string, payment: string) => {
        app.supplier.reply(get, says(status));
        app.supplier.paymentStatus = payment;
        app.advance(6);
        await checkBookings(app.services);
      } };
    };
    const kept = async () => (await database.db.one<{ details: string | null }>("select protected_details as details from booking.supplier_prebooks"))!.details;
    const templates = async () => (await database.db.query<{ template: string }>("select template from booking.notification_outbox where template <> 'booking-pending-v1' order by created_at, id")).map(({ template }) => template);

    it.each([["Hotel", "FAILED"], ["Hotel", "CANCELLED"], ["Flight", "FAILED"], ["Flight", "CANCELLED"]] as const)("owes nothing when the payment of a %s that is %s was not taken", async (product, status) => {
      const { app, checkout, ends } = await pending(product);
      await ends(status, "canceled");
      expect(await app.get(checkout)).toMatchObject({ status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", failureCode: "supplier_booking_not_active", refund: null }] });
      expect(await listProblemCases(database.db, { checkoutId: checkout.id })).toEqual([]);
      expect([await templates(), await kept()]).toEqual([["booking-failed-v1"], null]);
    });

    it.each([["Hotel", "CANCELLED"], ["Flight", "CANCELLED"], ["Hotel", "CANCELED"]] as const)("owes the full amount when the payment of a %s was taken, and it is %s", async (product, status) => {
      const { app, checkout, ends, total } = await pending(product);
      await ends(status, "succeeded");
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "RefundRequired" }], components: [{ status: "RefundRequired", refund: { amount: total } }] });
      expect((await listProblemCases(database.db, { checkoutId: checkout.id })).map(({ reason }) => reason)).toEqual(["refund_required"]);
      expect(await kept()).toBeNull();
    });

    it.each([["Hotel", "check"], ["Flight", "check"], ["Hotel", "customer"], ["Hotel", "answer"], ["Flight", "answer"]] as const)("was made when a %s is cancelled with charges, as the %s finds", async (product, by) => {
      const { app, checkout, ends } = await pending(product, by === "answer" ? "CANCELLED_WITH_CHARGES" : "PENDING");
      app.supplier.reply(products[product].get, products[product].says("CANCELLED_WITH_CHARGES"));
      if (by === "customer") await app.ok("POST", `/checkouts/${checkout.id}/recover`, {});
      await ends("CANCELLED_WITH_CHARGES", "succeeded");
      expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "Captured" }], components: [{ status: "Cancelled", refund: { amount: null, paidAmount: null } }] });
      expect((await listProblemCases(database.db, { checkoutId: checkout.id })).map(({ reason }) => reason)).toEqual(["customer_action_required"]);
      // It says that the booking was cancelled, not that there never was one.
      expect([await templates(), await kept()]).toEqual([["booking-change-v1"], null]);
      expect(await payRefund(app.services, checkout.id, checkout.componentId, 50, "staff-1")).toBeNull();
    });

    it("is dealt with in the same way when it was with staff meanwhile", async () => {
      const { app, checkout, ends } = await pending("Hotel");
      const held = (await loadCheckout(database.db, checkout.id))!;
      openRecoveryCase(held, checkout.componentId, "booking_reference_mismatch", app.services.now());
      await saveCheckout(database.db, held);
      await ends("CANCELLED", "canceled");
      expect(await app.get(checkout)).toMatchObject({ status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed" }] });
    });

    it.each([["Hotel", "check"], ["Flight", "check"], ["Hotel", "customer"]] as const)("goes on asking about the payment of a %s that nobody knows about, after a look by the %s", async (product, by) => {
      const { app, checkout, ends, total } = await pending(product);
      if (by === "check") await ends("FAILED", "requires_capture");
      else {
        app.supplier.reply(products[product].get, products[product].says("FAILED"));
        await app.ok("POST", `/checkouts/${checkout.id}/recover`, {});
        await checkBookings(app.services);
      }
      const unknown = { status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }], components: [{ status: "RefundRequired", refund: { amount: null } }] };
      expect(await app.get(checkout)).toMatchObject(unknown);
      expect(await casesOf(checkout)).toEqual([{ reason: "payment_outcome_unknown", open: true }]);
      // The supplier says the same again, and that changes nothing.
      await enqueueCheck(database.db, { id: checkout.componentId, product }, "Webhook", "test", app.services.now());
      await checkBookings(app.services);
      expect(await app.get(checkout)).toMatchObject(unknown);
      app.supplier.paymentStatus = "succeeded";
      app.advance(16);
      await sweepCheckouts(app.services);
      expect(await app.get(checkout)).toMatchObject({ payments: [{ status: "RefundRequired" }], components: [{ status: "RefundRequired", refund: { amount: total } }] });
      expect(await kept()).toBeNull();
      expect(await database.db.query("select 1 from booking.supplier_prebooks where ordered_at is null")).toEqual([]);
    });

    it("keeps no travellers for that, and nothing once it is confirmed", async () => {
      const { app, checkout, ends } = await pending("Flight");
      const details = readDetails(app.services.payments.dataKeys, { ...(await findPrebookByBooking(database.db, "flight-booking-1"))! });
      expect(details).toEqual({ browserToken: expect.any(String), paymentSecret: expect.any(String), party: null });
      await ends("CONFIRMED", "succeeded");
      expect((await app.get(checkout)).status).toBe("Completed");
      expect(await kept()).toBeNull();
    });

    describe("and never confirms", () => {
      const until = async (app: App, moment: string) => {
        app.advance((Date.parse(moment) - app.services.now().getTime()) / 60_000);
        await checkBookings(app.services);
      };
      /** Its checks have given up: a week after check-out, or once the flight has left. */
      const abandoned = async (product: keyof typeof products) => {
        const booking = await pending(product);
        await until(booking.app, product === "Hotel" ? "2027-02-20T00:00:00Z" : "2027-02-12T00:00:00Z");
        return booking;
      };
      const cases = async (checkout: JourneyCheckout, isResolved = false) => (await listProblemCases(database.db, { checkoutId: checkout.id, isResolved })).map(({ reason }) => reason);
      const settle = ({ app, checkout }: { app: App; checkout: JourneyCheckout }, reference: string | null, staff = "staff-1") =>
        settleOutcome(app.services, staff, checkout.id, checkout.componentId, { reference, note: "By phone" });
      const answer = (app: App, product: keyof typeof products, status: string) => app.supplier.reply(products[product].get, products[product].says(status));

      it.each(["Hotel", "Flight"] as const)("goes to staff once, for a %s", async (product) => {
        const { app, checkout } = await pending(product);
        await until(app, product === "Hotel" ? "2027-02-19T23:00:00Z" : "2027-02-11T10:00:00Z");
        expect(await cases(checkout)).toEqual([]);
        expect(await settle({ app, checkout }, null)).toBe("booking_not_in_doubt");
        await until(app, product === "Hotel" ? "2027-02-20T06:00:00Z" : "2027-02-11T12:00:00Z");
        expect(await cases(checkout)).toEqual(["booking_never_confirmed"]);
        await enqueueCheck(database.db, { id: checkout.componentId, product }, "Webhook", "test", app.services.now());
        expect(await settle({ app, checkout }, null)).toBe("booking_not_in_doubt");
        await checkBookings(app.services);
        await database.db.run("update booking.operational_cases set resolved_at = now()");
        await app.ok("POST", `/checkouts/${checkout.id}/recover`, {});
        await checkBookings(app.services);
        expect(await cases(checkout)).toEqual([]);
      });

      it.each(["Hotel", "Flight"] as const)("can be recorded by staff as not booked, for a %s", async (product) => {
        const { app, checkout } = await abandoned(product);
        expect(await settle({ app, checkout }, null, app.subject)).toBe("booking_is_your_own");
        answer(app, product, "CONFIRMED");
        expect(await settle({ app, checkout }, null)).toBe("booking_found");
        answer(app, product, "PENDING");
        expect((await Promise.all([1, 2].map(() => settle({ app, checkout }, null)))).filter((code) => code === null)).toHaveLength(1);
        expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }], components: [{ status: "RefundRequired", failureCode: "booking_not_made", refund: { amount: null } }] });
        expect([await cases(checkout), await cases(checkout, true)]).toEqual([["payment_outcome_unknown"], ["booking_never_confirmed"]]);
        expect(await payRefund(app.services, checkout.id, checkout.componentId, 50, "staff-1")).toBeNull();
      });

      it.each(["Hotel", "Flight"] as const)("can be recorded by staff as booked, for a %s", async (product) => {
        const { app, checkout } = await abandoned(product);
        answer(app, product, "FAILED");
        expect(await settle({ app, checkout }, "any")).toBe("booking_not_active");
        answer(app, product, "PENDING");
        expect(await settle({ app, checkout }, "any")).toBeNull();
        const booked = { status: "Completed", payments: [{ status: "Captured" }], components: [{ status: "Confirmed" }] };
        expect(await app.get(checkout)).toMatchObject(booked);
        await checkBookings(app.services);
        expect(await app.get(checkout)).toMatchObject(booked);
        expect((await loadCheckout(database.db, checkout.id))!.components[0]!.providerBookingReference).toBe(`${product.toLowerCase()}-booking-1`);
        expect(await cases(checkout)).toEqual([]);
      });

      it("counts what staff say when the supplier does not answer, or knows nothing of it", async () => {
        const { app, checkout } = await pending("Hotel");
        app.supplier.fail(products.Hotel.get);
        for (let look = 0; look < 8; look++) {
          app.advance(60);
          await checkBookings(app.services);
        }
        expect(await cases(checkout)).toEqual(["supplier_retrieval_retry_exhausted"]);
        expect(await settle({ app, checkout }, null)).toBeNull();
        expect((await app.get(checkout)).components[0].status).toBe("RefundRequired");
      });

      /** Its checks gave up because the supplier did not answer, weeks before the trip. */
      const unanswered = async (product: keyof typeof products) => {
        const booking = await pending(product);
        await booking.ends("PENDING", "requires_capture");
        booking.app.supplier.fail(products[product].get);
        for (let look = 0; look < 8; look++) {
          booking.app.advance(60);
          await checkBookings(booking.app.services);
        }
        expect(await cases(booking.checkout)).toEqual(["supplier_retrieval_retry_exhausted"]);
        return booking;
      };
      const daily = async (app: App, days: number) => {
        for (let day = 0; day < days; day++) {
          app.advance(24 * 60);
          await checkBookings(app.services);
        }
      };

      it.each(["Hotel", "Flight"] as const)("cannot be recorded as not booked while the supplier calls a %s pending before the trip is over", async (product) => {
        const { app, checkout } = await unanswered(product);
        answer(app, product, "PENDING");
        expect(await settle({ app, checkout }, null)).toBe("booking_still_pending");
        expect((await app.get(checkout)).status).toBe("BookingPending");
        answer(app, product, "CANCELLED_WITH_CHARGES");
        expect(await settle({ app, checkout }, null)).toBe("booking_found");
        // Closing the case has it checked again.
        const [{ id }] = await listProblemCases(database.db, { checkoutId: checkout.id }) as [ProblemCase];
        await resolveCase(database.db, app.services.now(), id, "staff-1", "Asked");
        answer(app, product, "CONFIRMED");
        await checkBookings(app.services);
        expect((await app.get(checkout)).status).toBe("Completed");
      });

      it.each([["Hotel", "CONFIRMED"], ["Flight", "CONFIRMED"], ["Hotel", "CANCELLED_WITH_CHARGES"]] as const)("goes on being checked after staff recorded a %s as not booked, and tells them when it is %s after all", async (product, status) => {
        const { app, checkout } = await unanswered(product);
        app.supplier.paymentStatus = "canceled";
        expect(await settle({ app, checkout }, null)).toBeNull();
        const failed = { status: "Failed", components: [{ status: "Failed", failureCode: "booking_not_made", refund: null }] };
        await daily(app, 3);
        answer(app, product, "PENDING");
        await daily(app, 3);
        expect(await app.get(checkout)).toMatchObject(failed);
        expect(await cases(checkout)).toEqual([]);
        answer(app, product, status);
        await daily(app, 2);
        expect(await app.get(checkout)).toMatchObject(failed);
        expect(await cases(checkout)).toEqual(["booking_confirmed_after_it_ended"]);
        const [{ id }] = await listProblemCases(database.db, { checkoutId: checkout.id }) as [ProblemCase];
        await resolveCase(database.db, app.services.now(), id, "staff-1", "Cancelled at the supplier");
        await daily(app, 2);
        expect(await cases(checkout)).toEqual([]);
      });

      it.each([["Hotel", "FAILED"], ["Flight", "CANCELLED"], ["Hotel", "PENDING"], ["Hotel", "down"]] as const)("is no longer checked after staff recorded a %s as not booked, once it is %s or the trip is over", async (product, status) => {
        const { app, checkout } = await unanswered(product);
        expect(await settle({ app, checkout }, null)).toBeNull();
        if (status !== "down") answer(app, product, status);
        if (status === "PENDING" || status === "down") {
          await until(app, "2027-02-14T00:00:00Z");
          for (let look = 0; look < 8; look++) await until(app, new Date(app.services.now().getTime() + 60 * 60_000).toISOString());
        } else await daily(app, 1);
        const asked = app.supplier.count(products[product].get);
        await daily(app, 2);
        expect(app.supplier.count(products[product].get)).toBe(asked);
        expect(await cases(checkout)).toEqual(["payment_outcome_unknown"]);
      });

      it("is asked about once a day after staff recorded it as not booked, also while the supplier does not answer", async () => {
        const { app, checkout } = await unanswered("Hotel");
        expect(await settle({ app, checkout }, null)).toBeNull();
        const asked = app.supplier.count(products.Hotel.get);
        for (let hour = 0; hour < 48; hour++) {
          await checkBookings(app.services);
          app.advance(60);
        }
        expect(app.supplier.count(products.Hotel.get) - asked).toBe(2);
      });

      it("is checked again after staff recorded it as booked while the supplier did not answer", async () => {
        const { app, checkout } = await unanswered("Hotel");
        expect(await settle({ app, checkout }, "any")).toBeNull();
        expect((await app.get(checkout)).status).toBe("Completed");
        answer(app, "Hotel", "FAILED");
        await daily(app, 1);
        expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", components: [{ status: "Failed", refund: { amount: null } }] });
        expect(await cases(checkout)).toEqual(["customer_action_required"]);
      });

      it("has a form on the staff site that asks for no reference, also with its case closed", async () => {
        const { app, checkout } = await abandoned("Flight");
        const { page, staff, origin, path } = await staffSite(app, checkout);
        const post = async (action: string, form: Record<string, string>) =>
          (await staff.request(`${origin}${path}/${action}`, { method: "POST", headers: { origin }, body: new URLSearchParams({ note: "By phone", ...form }) })).headers.get("location");
        await post("resolve", {});
        await checkBookings(app.services);
        const html = await page();
        expect(html).toContain("Record outcome");
        expect(html).not.toContain("Supplier reference, if booked");
        expect(html).not.toContain("cannot be checked");
        expect(await post("outcome", { component: checkout.componentId, outcome: "booked" })).toBe(`${path}?done=booked`);
        expect(await page()).not.toContain("Record outcome");
        expect(await page()).toContain("By phone");
        expect(await database.db.query("select action from booking.problem_case_events order by action")).toEqual([{ action: "Commented" }, { action: "Resolved" }]);
      });

      it.each([["Hotel", "2027-02-19T12:00:00Z", 1], ["Hotel", "2027-02-20T00:00:00Z", 0], ["Flight", "2027-02-11T12:00:00Z", 1], ["Flight", "2027-02-13T00:00:00Z", 0]] as const)(
        "is asked about again when staff close the case early, for a %s at %s: %s", async (product, moment, again) => {
          const { app, checkout } = await pending(product);
          await database.db.run("update booking.reconciliation_work set consecutive_failures = 7");
          app.supplier.fail(products[product].get);
          await until(app, moment);
          const [{ id }] = await listProblemCases(database.db, { checkoutId: checkout.id }) as [ProblemCase];
          const asked = app.supplier.count(products[product].get);
          answer(app, product, "CONFIRMED");
          expect(await resolveCase(database.db, app.services.now(), id, "staff-1", "Asked")).toBe(true);
          expect(await resolveCase(database.db, app.services.now(), id, "staff-1", "Asked")).toBe(false);
          await checkBookings(app.services);
          expect(app.supplier.count(products[product].get) - asked).toBe(again);
          expect((await app.get(checkout)).status).toBe(again ? "Completed" : "BookingPending");
        });
    });

    it.each([["canceled", "Failed", []], ["succeeded", "RequiresSupport", ["refund_required"]]] as const)("tells staff once when the supplier confirms it after all, with its payment %s", async (payment, status, before) => {
      const { app, checkout, ends } = await pending("Hotel");
      await ends("FAILED", payment);
      await enqueueCheck(database.db, { id: checkout.componentId, product: "Hotel" }, "Webhook", "test", app.services.now());
      await ends("CONFIRMED", payment);
      expect((await app.get(checkout)).status).toBe(status);
      const open = () => listProblemCases(database.db, { checkoutId: checkout.id });
      expect((await open()).map(({ reason }) => reason)).toEqual(["booking_confirmed_after_it_ended", ...before]);
      await resolveCase(database.db, app.services.now(), (await open())[0]!.id, "staff-1", "Cancelled at the supplier");
      await checkBookings(app.services);
      expect((await open()).map(({ reason }) => reason)).toEqual(before);
    });
  });

  describe("a payment that finishes late, or never", () => {
    const emailsOf = async (checkout: JourneyCheckout) => (await database.db.query<{ template: string }>(
      "select template from booking.notification_outbox where checkout_id = $1 order by created_at, id", [checkout.id])).map(({ template }) => template);
    const notCompleted = { error: { code: 2014, description: "payment not completed" } };
    const sweepFor = async (app: App, minutes: number, step = 1) => {
      for (let minute = 0; minute < minutes; minute += step) {
        app.advance(step);
        await sweepCheckouts(app.services);
      }
    };
    const taken = { status: "RequiresSupport", payments: [{ status: "RefundRequired" }], components: [{ status: "RefundRequired", refund: { amount: 734.81 } }] };

    describe("authorised, while the supplier goes on saying that it is not completed,", () => {
      const held = async () => {
        const opening = await opened();
        opening.app.supplier.reply(bookHotel, notCompleted, 400);
        await sweepFor(opening.app, 40, 5);
        expect(await opening.app.get(opening.checkout)).toMatchObject({ status: "PaymentPending", recoveryCaseCount: 0 });
        await sweepFor(opening.app, 10, 5);
        return opening;
      };

      it("goes to staff once its price is no longer held, and is not sent again", async () => {
        const { app, checkout } = await held();
        expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }], components: [{ status: "RefundRequired", refund: { amount: null } }] });
        expect(await casesOf(checkout)).toEqual([{ reason: "payment_outcome_unknown", open: true }]);
        expect(await emailsOf(checkout)).toContain("booking-failed-v1");
        const sent = app.supplier.count(bookHotel);
        await sweepFor(app, 60, 5);
        expect(app.supplier.count(bookHotel)).toBe(sent);
      });

      it.each([["succeeded", taken, "refund_required"], ["canceled", { status: "Failed", payments: [{ status: "Failed" }], components: [{ status: "Failed", refund: null }] }, null]] as const)(
        "is noticed when it is %s later", async (later, expected, open) => {
          const { app, checkout } = await held();
          app.supplier.paymentStatus = later;
          await sweepFor(app, 20, 5);
          expect(await app.get(checkout)).toMatchObject(expected);
          expect((await casesOf(checkout)).filter((item) => item.open).map(({ reason }) => reason)).toEqual(open ? [open] : []);
        });

      it("is simply unpaid when it was cancelled by then", async () => {
        const { app, checkout } = await opened();
        app.supplier.reply(bookHotel, notCompleted, 400);
        await sweepFor(app, 20, 5);
        app.supplier.paymentStatus = "canceled";
        await sweepFor(app, 40, 5);
        expect(["Expired", "Failed"]).toContain((await app.get(checkout)).status);
        expect(await casesOf(checkout)).toEqual([]);
      });
    });

    describe("on a checkout that has expired", () => {
      const intent = "GET /v1/payment_intents/pi_test1";
      const expired = async () => {
        const opening = await opened();
        opening.app.supplier.paymentStatus = "requires_payment_method";
        opening.app.advance(50);
        await sweepCheckouts(opening.app.services);
        expect((await opening.app.get(opening.checkout)).status).toBe("Expired");
        return opening;
      };

      it.each([["booked when the supplier still makes it", null, { status: "Completed", components: [{ status: "Confirmed" }] }],
        ["owed when the supplier does not", { error: { code: 2001, description: "prebook expired" } }, taken]] as const)("is noticed without the customer's page, and %s", async (_, refusal, expected) => {
        const { app, checkout } = await expired();
        app.supplier.paymentStatus = "succeeded";
        if (refusal) app.supplier.reply(bookHotel, refusal, 400);
        await sweepFor(app, 20, 5);
        expect(await app.get(checkout)).toMatchObject(expected);
        expect(app.supplier.count(bookHotel)).toBe(1);
      });

      it("is asked about every 15 minutes, once by jobs that run together, until its details are erased", async () => {
        const { app, checkout } = await expired();
        const asked = app.supplier.count(intent);
        await sweepFor(app, 14);
        expect(app.supplier.count(intent)).toBe(asked);
        app.advance(2);
        await Promise.all([1, 2, 3].map(() => sweepCheckouts(app.services)));
        expect(app.supplier.count(intent)).toBe(asked + 1);
        app.advance(25 * 60);
        await sweepCheckouts(app.services);
        const last = app.supplier.count(intent);
        await sweepFor(app, 60, 20);
        expect(app.supplier.count(intent)).toBe(last);
        expect(await app.get(checkout)).toMatchObject({ status: "Expired", recoveryCaseCount: 0 });
      });
    });

    describe("seen as authorised, then cancelled", () => {
      /** Seen while the customer waits, and no jobs until this many minutes later. */
      const seen = async (minutes: number) => {
        const opening = await opened();
        await opening.app.send("POST", `/checkouts/${opening.checkout.id}/recover`, {});
        expect(await opening.app.get(opening.checkout)).toMatchObject({ status: "PaymentPending", payments: [{ status: "Authorised" }] });
        opening.app.advance(minutes);
        opening.app.supplier.paymentStatus = "canceled";
        opening.app.supplier.reply(bookHotel, notCompleted, 400);
        return opening;
      };
      const tell = (sent: string[]) => ({ now: () => new Date(), sendCustomerMessage: async ({ template }: { template: string }) => { sent.push(template); return { sent: true } as never; } });

      it.each([true, false])("owes nothing certain after an outage of more than a day (details kept: %s)", async (isKept) => {
        const { app, checkout } = await seen(26 * 60);
        if (!isKept) await database.db.run("update booking.supplier_prebooks set protected_details = null");
        await sweepFor(app, 2);
        const found = await app.get(checkout);
        expect(found).toMatchObject(isKept ? { status: "Failed", components: [{ refund: null }] } : { payments: [{ status: "OutcomeUnknown" }], components: [{ refund: { amount: null } }] });
        expect((await casesOf(checkout)).map(({ reason }) => reason)).toEqual(isKept ? [] : ["payment_outcome_unknown"]);
      });

      it.each([true, false])("tells the customer that it was not made, when they were told that it is pending: %s", async (isTold) => {
        const { app, checkout } = await seen(isTold ? 11 : 5);
        const sent: string[] = [];
        await deliverCustomerMessages({ ...tell(sent), db: database.db, now: app.services.now });
        expect(sent).toEqual(isTold ? ["booking-pending-v1"] : []);
        await sweepFor(app, 50, 5);
        expect(await app.get(checkout)).toMatchObject({ components: [{ refund: null }] });
        for (const _ of [1, 2]) await deliverCustomerMessages({ ...tell(sent), db: database.db, now: app.services.now });
        expect(sent).toEqual(isTold ? ["booking-pending-v1", "booking-failed-v1"] : []);
      });

      it.each([["booked", null, ["booking-pending-v1"]], ["refused", { error: { code: 2001, description: "sold out" } }, ["booking-pending-v1", "booking-failed-v1"]]] as const)(
        "is not told of an unpaid booking that was paid and %s before that could be sent", async (_, refusal, expected) => {
          const { app, checkout } = await seen(11);
          const sent: string[] = [];
          const deliver = () => deliverCustomerMessages({ ...tell(sent), db: database.db, now: app.services.now });
          await deliver();
          app.supplier.paymentStatus = "requires_payment_method";
          await sweepFor(app, 50, 5);
          expect((await app.get(checkout)).status).toBe("Expired");
          expect(await emailsOf(checkout)).toContain("booking-failed-v1");
          app.supplier.paymentStatus = "succeeded";
          if (refusal) app.supplier.reply(bookHotel, refusal, 400);
          else app.supplier.reply(bookHotel, recording("hotel-booking"));
          await sweepFor(app, 20, 5);
          expect((await app.get(checkout)).status).toBe(refusal ? "RequiresSupport" : "Completed");
          await deliver();
          expect(sent.filter((template) => template !== "booking-confirmed-v1")).toEqual(expected);
        });
    });
  });

  it("owes nothing certain when a pending booking fails and its payment can no longer be asked about", async () => {
    const { app, checkout, page } = await opened();
    const { data } = JSON.parse(recording("hotel-booking"));
    app.supplier.reply(bookHotel, { data: { ...data, status: "SOMETHING" } });
    await app.ok("POST", `${page}/complete`);
    expect((await app.get(checkout)).status).toBe("BookingPending");
    app.supplier.reply("GET /v3.0/bookings/hotel-booking-1", { data: { ...data, status: "FAILED" } });
    await app.ok("POST", `/checkouts/${checkout.id}/recover`, {});
    expect(await app.get(checkout)).toMatchObject({ payments: [{ status: "OutcomeUnknown" }], components: [{ status: "RefundRequired", refund: { amount: null } }] });
  });

  it("ends as unknown when its payment could not be checked before its details were erased", async () => {
    const { app, checkout } = await opened();
    app.supplier.fail(config);
    for (let hour = 0; hour < 27; hour++) {
      app.advance(60);
      await sweepCheckouts(app.services);
    }
    answerConfig(app);
    expect(await app.get(checkout)).toMatchObject({ status: "RequiresSupport", payments: [{ status: "OutcomeUnknown" }], components: [{ status: "PaymentPending" }] });
    expect(await casesOf(checkout)).toEqual([{ reason: "payment_outcome_unknown", open: true }]);
    expect(await settleOutcome(app.services, "staff-1", checkout.id, checkout.componentId, { reference: "hotel-booking-1", note: "x" })).toBe("booking_never_sent");
    expect(await settleOutcome(app.services, "staff-1", checkout.id, checkout.componentId, { reference: null, note: "Never paid" })).toBeNull();
    expect(await app.get(checkout)).toMatchObject({ components: [{ status: "RefundRequired", refund: { amount: null } }] });
    expect(await payRefund(app.services, checkout.id, checkout.componentId, 0, "staff-1")).toBeNull();
  });
});
